/**
 * Route Admin Dashboard — termasuk Billing System
 */
const express = require('express');
const crypto = require('crypto');
const moneyPolicy = require('../utils/moneyRolePolicy');
const moneyStatus42 = require('../utils/moneyStatus');
const { safeRedirectTarget, safeBackRedirect } = require('../utils/safeRedirect');
const { resolveWaAuthFolder } = require('../utils/waSessionPath');
const router = express.Router();
const { getSetting, getSettings, getSettingsWithCache, saveSettings, normalizeBroadcastDelaySeconds, getBroadcastDelaySeconds, saveBroadcastDelaySeconds, getNowLocal, getCurrentDateInTimezone, getCurrentTimeInfo, getNowLocalISO, formatDateLocal, formatDateWib, formatTimeLocal, parseDateInTimezone } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const db = require('../config/database');
const customerDevice = require('../services/customerDeviceService');
const customerSvc = require('../services/customerService');
const customerPermanentDelete = require('../services/customerPermanentDeleteService');
const ticketChatSvc = require('../services/ticketChatService');
const billingSvc = require('../services/billingService');
const receivablePeriod = require('../utils/receivablePeriod');
const voucherReportFinance = require('../utils/voucherReportFinance');
const cashInReport = require('../utils/cashInReport');
const cashierReportMatch = require('../utils/invoiceDisplay');
const ewalletLog = require('../utils/ewalletLog');
const { clearRoleKeys, logoutRoles, stampSessionCredential,
  revokeStaleSessionRoles } = require('../utils/roleSession');
const anomalyHealthSvc = require('../services/anomalyHealthService');
const pdfSvc = require('../services/pdfInvoiceService');
const mikrotikService = require('../services/mikrotikService');
const adminSvc = require('../services/adminService');
const agentSvc = require('../services/agentService');
const oltSvc = require('../services/oltService');
const odpSvc = require('../services/odpService');
const topologySvc = require('../services/topologyService');
const uniqueCodeService = require('../services/uniqueCodeService');
const fs = require('fs');
const path = require('path');
const os = require('os');
const XLSX = require('xlsx');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
// Arsip backup Telegram terenkripsi satu berkas maks 45 MB (bagian
// Telegram); batas unggah restore backup 50 MB, khusus admin.
const backupUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const qrisUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

// Promo slides upload storage
const promoSlidesStorage = multer.diskStorage({
  destination: function(req, file, cb) {
    const uploadDir = path.resolve(__dirname, '..', 'public', 'uploads', 'promo_slides');
    // Ensure directory exists
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function(req, file, cb) {
    // Generate unique filename
    const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
    const ext = extMap[file.mimetype] || '.jpg';
    const name = 'slide-' + Date.now() + '-' + crypto.randomBytes(16).toString('hex') + ext;
    cb(null, name);
  }
});

const promoUpload = multer({
  storage: promoSlidesStorage,
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB max
  fileFilter: function(req, file, cb) {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Hanya berkas gambar (JPEG, PNG, GIF, WebP) yang diperbolehkan'), false);
    }
  }
});

// ── Sel CSV aman bersama semua ekspor CSV (audit17) ────────────
// Formula injection: sel teks yang (sesudah spasi/tab/CR awal)
// diawali = + - @ dinetralkan awalan apostrof agar spreadsheet
// tidak menjalankannya sebagai rumus. Angka murni (termasuk
// negatif) tetap angka. Kutip ganda di-escape, sel selalu
// dikutip agar koma/newline di isi tidak memecah baris.
function csvCell(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return '"' + String(v) + '"';
  let t = String(v ?? '');
  const stripped = t.replace(/^[\s\t\r\n]+/, '');
  const isPlainNumber = /^-?\d+(\.\d+)?$/.test(stripped);
  if (!isPlainNumber && /^[=+\-@\t\r]/.test(stripped)) t = "'" + t;
  else if (/^[\t\r]/.test(t)) t = "'" + t;
  return '"' + t.replace(/"/g, '""') + '"';
}

const odpPhotoStorage = multer.diskStorage({
  destination: function(req, file, cb) {
    const dir = path.resolve(__dirname, '..', 'public', 'uploads', 'odp');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: function(req, file, cb) {
    const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
    cb(null, 'odp-' + Date.now() + '-' + crypto.randomBytes(16).toString('hex') + (extMap[file.mimetype] || '.jpg'));
  }
});
const apPhotoStorage = multer.diskStorage({
  destination: function(req, file, cb) {
    const dir = path.resolve(__dirname, '..', 'public', 'uploads', 'ap');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: function(req, file, cb) {
    const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
    cb(null, 'ap-' + Date.now() + '-' + crypto.randomBytes(16).toString('hex') + (extMap[file.mimetype] || '.jpg'));
  }
});
const apUpload = multer({ storage: apPhotoStorage, limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: function(req, file, cb) {
    cb(['image/jpeg','image/png','image/webp'].includes(file.mimetype) ? null : new Error('Foto lokasi AP harus JPEG, PNG, atau WebP.'), ['image/jpeg','image/png','image/webp'].includes(file.mimetype));
  } });
const odpUpload = multer({ storage: odpPhotoStorage, limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: function(req, file, cb) {
    cb(['image/jpeg','image/png','image/webp'].includes(file.mimetype) ? null : new Error('Foto ODP harus JPEG, PNG, atau WebP.'), ['image/jpeg','image/png','image/webp'].includes(file.mimetype));
  } });
// Verified image: mimetype klien tidak dipercaya. Isi file dibaca
// (magic bytes), ekstensi mengikuti isi terdeteksi, file bukan
// gambar dihapus dan ditolak. Pola sama upload gambar lain.
function detectAdminImageExt(head) {
  if (!head || head.length < 12) return null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg';
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return '.png';
  if (head.toString('ascii', 0, 6) === 'GIF87a' || head.toString('ascii', 0, 6) === 'GIF89a') return '.gif';
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return null;
}
function verifiedAdminImage(uploadMw, allowedExts, redirectTo, label) {
  return (req, res, next) => {
    uploadMw(req, res, (err) => {
      const fail = (message) => {
        if (req.file && req.file.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
        req.session._msg = { type: 'error', text: 'Gagal: ' + message };
        return res.redirect(redirectTo(req));
      };
      if (err) return fail(err.code === 'LIMIT_FILE_SIZE'
          ? label + ' terlalu besar; perkecil berkas lalu unggah ulang.'
          : (err.code ? 'Unggahan gagal; periksa berkas lalu coba lagi.' : (err.message || 'Unggahan gagal')));
      if (!req.file) return next();
      let head;
      try {
        const fd = fs.openSync(req.file.path, 'r');
        head = Buffer.alloc(16);
        fs.readSync(fd, head, 0, 16, 0);
        fs.closeSync(fd);
      } catch (_) { return fail(label + ' tidak terbaca.'); }
      const ext = detectAdminImageExt(head);
      if (!ext || !allowedExts.includes(ext)) {
        return fail(label + ' harus gambar asli (' + allowedExts.join(', ') + '); isi berkas tidak cocok.');
      }
      const currentExt = path.extname(req.file.filename).toLowerCase();
      if (currentExt !== ext) {
        const newName = req.file.filename.slice(0, -currentExt.length) + ext;
        const newPath = path.join(path.dirname(req.file.path), newName);
        try { fs.renameSync(req.file.path, newPath); } catch (_) { return fail(label + ' gagal disimpan.'); }
        req.file.filename = newName;
        req.file.path = newPath;
      }
      return next();
    });
  };
}
function removeUploadedFile(req) {
  if (req.file && req.file.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
}
const backupSvc = require('../services/backupService');
const monitoringSvc = require('../services/monitoringService');
const inventorySvc = require('../services/inventoryService');
const techStockReports = require('../services/techStockReportService');
const gudangV194 = require('../services/gudangV194Service');
const techStockHoldings = require('../services/techStockHoldingService');
const techStockTransfers = require('../services/techStockTransferService');
const techLocations = require('../services/techLocationService');
const techRouteHistory = require('../services/techRouteHistoryService');
const ticketChatArchives = require('../services/ticketChatArchiveService');
const auditSvc = require('../services/auditTrailService');
// Log Aktivitas untuk kejadian penting admin (login, update). Pemanggil
// hanya menyerahkan field aman (status/versi/pesan); password, token, dan
// secret lain tidak pernah dicatat. Kegagalan mencatat tidak menggagalkan aksi.
function logAdminActivity(req, action, entityType, actorName, details) {
  try {
    auditSvc.logAuditTrail({
      action,
      entity_type: entityType,
      entity_id: details && details.entity_id !== undefined ? details.entity_id : null,
      actor_type: 'admin',
      actor_id: String(actorName || 'admin').slice(0, 80),
      actor_name: String(actorName || 'Admin').slice(0, 80),
      details: details || null,
      ip_address: req.ip || req.connection?.remoteAddress || null,
      user_agent: String(req.get?.('user-agent') || '').slice(0, 300) || null
    });
  } catch (_) {}
}

/* Audit42: pagar bersama hapus/edit orang + paket web. */
function confirmMoney42(req) {
  return moneyStatus42.parseMoneyBoolean(req.body?.confirm_money_settings) === true;
}
function strictId42(value, label) {
  const id = customerSvc.strictPositiveId(value);
  if (id === null) {
    const e = new Error(label + ' wajib angka bulat positif. Data tidak diubah.');
    e.statusCode = 400; throw e;
  }
  return id;
}
function guardMoneyChange42(req, label, changes) {
  if (!changes || !Object.keys(changes).length) return false;
  require('../services/moneyAudit34Service').assertNotMaintenance(db, label);
  if (!confirmMoney42(req)) {
    const e = new Error('Perubahan ' + label + ' (' +
      Object.keys(changes).join(', ') + ') wajib konfirmasi pengaturan ' +
      'pembayaran (confirm_money_settings). Data lama tidak diubah.');
    e.statusCode = 409; e.confirmRequired = true; throw e;
  }
  return true;
}
function auditMoney42(req, action, entityType, entityId, details) {
  const ok = auditSvc.logAuditTrail({
    action, entity_type: entityType, entity_id: String(entityId),
    actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
    details, ip_address: req.ip || null,
    user_agent: String(req.get?.('user-agent') || '').slice(0, 300) || null });
  if (ok === false) throw new Error('Audit perubahan gagal dicatat; perubahan dibatalkan.');
}
function tx42(fn) {
  return typeof db.transaction === 'function' ? db.transaction(fn)() : fn();
}

/* Audit aktor dari sesi server (bukan kiriman form/klien) untuk
   impor pelanggan + CRUD secret/profil MikroTik langsung. Detail
   pemanggil wajib field aman saja: password/token tidak pernah
   masuk audit. Mengembalikan false bila pencatatan gagal agar
   pemanggil bisa melaporkannya jujur, bukan mengklaim tercatat. */
function auditActorAction(req, action, entityType, entityId, details) {
  const actor = invoiceAdminActor(req);
  let ok = false;
  try {
    ok = auditSvc.logAuditTrail({
      action, entity_type: entityType,
      entity_id: entityId === null || entityId === undefined || entityId === ''
        ? null : String(entityId),
      actor_type: actor.type, actor_id: actor.id, actor_name: actor.name,
      details: details || null,
      ip_address: actor.ip, user_agent: actor.userAgent }) !== false;
  } catch (_) { ok = false; }
  if (!ok) logger.warn('[Audit] Gagal mencatat ' + action + ' ' + entityType);
  return ok;
}

/* Daftar secret PPPoE untuk dropdown Tambah/Ubah Pelanggan
   (patokan AliJaya): onlyUnused=1 hanya secret yang belum dipakai
   pelanggan lain; secret tersimpan pelanggan yang sedang diubah
   tetap lolos lewat excludeCustomerId. Pelanggan legacy
   router_id NULL/0 milik router PPPoE, jadi username mereka ikut
   terpakai juga saat router PPPoE dipilih eksplisit numerik —
   tanpa ini secret yang sama bisa dipilih untuk dua pelanggan.
   Password hanya untuk admin login, peran lain disaring. */
async function handleMikrotikPppoeUsers(req, res, rawRouterId) {
  try {
    // Kosong = router PPPoE nyata (termasuk settings_json), bukan
    // router DB pertama yang bisa MikroTik Voucher. Pilihan
    // eksplisit dihormati apa adanya.
    const routerId = roleRouterIdOrDefault(rawRouterId, 'pppoe');
    const onlyUnused = String(req.query.onlyUnused || '') === '1';
    const excludeRaw = String(req.query.excludeCustomerId ?? '').trim();
    const excludeCustomerId = /^\d+$/.test(excludeRaw) &&
      Number(excludeRaw) > 0 ? Number(excludeRaw) : null;
    const users = (await mikrotikService.getPppoeUsers(routerId) || [])
      .map(u => {
        const safe = { ...u };
        if (!req.session?.isAdmin) delete safe.password;
        return safe;
      });
    res.set('Cache-Control', 'no-store, private');
    if (!onlyUnused) return res.json(users);

    const routerIdText = String(routerId ?? '').trim();
    const numericRouterId = /^\d+$/.test(routerIdText) &&
      Number(routerIdText) > 0 ? Number(routerIdText) : null;
    // Router ini router PPPoE? settings_json/null = PPPoE nyata
    // dari settings/default. Numerik: cocok router PPPoE hasil
    // resolusi peran (default/label/daftar PPPoE). Router yang
    // terbukti khusus Voucher tidak menarik pelanggan legacy;
    // peran belum teridentifikasi tetap menariknya (sisi aman
    // anti-dobel: menyembunyikan, tidak pernah menawarkan dobel).
    let isPppoeRouter = routerId === 'settings_json' || routerId === null ||
      routerId === undefined;
    if (!isPppoeRouter && numericRouterId !== null) {
      const pppoeIds = new Set();
      const voucherIds = new Set();
      const defId = defaultRoleRouterId('pppoe');
      if (defId !== null && defId !== undefined) pppoeIds.add(String(defId));
      const labels = roleRouterLabels();
      if (labels.pppoeRouter) pppoeIds.add(String(labels.pppoeRouter.id));
      if (labels.voucherRouter) voucherIds.add(String(labels.voucherRouter.id));
      try {
        const info = mikrotikService.voucherRouterInfo();
        for (const r of (info.pppoeRouters || [])) pppoeIds.add(String(r.id));
        for (const r of (info.voucherRouters || [])) voucherIds.add(String(r.id));
      } catch (_) {}
      isPppoeRouter = pppoeIds.has(String(numericRouterId)) ||
        !voucherIds.has(String(numericRouterId));
    }
    const routerConds = [];
    const params = [];
    if (numericRouterId !== null) {
      routerConds.push('router_id IS ?');
      params.push(numericRouterId);
    }
    if (isPppoeRouter) routerConds.push('(router_id IS NULL OR router_id = 0)');
    let sql = "SELECT pppoe_username FROM customers WHERE " +
      "pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''";
    // Tanpa kondisi router yang dikenal (mis. ID asing bukan
    // numerik/settings_json): semua username pelanggan dianggap
    // terpakai, jangan tawarkan secret yang mungkin dobel.
    if (routerConds.length) sql += ' AND (' + routerConds.join(' OR ') + ')';
    if (excludeCustomerId) { sql += ' AND id != ?'; params.push(excludeCustomerId); }
    const rows = db.prepare(sql).all(...params);
    const used = new Set();
    for (const r of rows) {
      const name = String(r.pppoe_username).trim();
      if (!name) continue;
      // Unik username pelanggan tidak peka huruf besar/kecil
      // (customerService), saringan dropdown mengikuti itu.
      used.add(name);
      used.add(name.toLowerCase());
    }
    const filtered = (Array.isArray(users) ? users : []).filter(u => u && u.name &&
      !used.has(String(u.name).trim()) &&
      !used.has(String(u.name).trim().toLowerCase()));
    return res.json(filtered);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

/* Sinkron satu pelanggan hasil impor ke MikroTik, meniru jalur
   Tambah/Ubah Pelanggan: secret PPPoE di-upsert (ada = profil +
   password diperbarui, belum ada = dibuat; secret tidak pernah
   dihapus), user Hotspot pelanggan di-upsert, Static IP tidak
   punya secret. Hasil jujur per pelanggan: synced/skipped/
   failed + alasan; pemanggil tidak menggagalkan impor lain. */
async function syncImportedCustomerToMikrotik(customer) {
  const cust = customer || {};
  const connectionType = String(cust.connection_type || 'pppoe')
    .trim().toLowerCase() || 'pppoe';
  const status = String(cust.status || 'active').trim().toLowerCase();
  const radiusEnabled = getSetting('radius_enabled', '0') === '1';
  if (radiusEnabled && Number(cust.is_radius) === 1) {
    return { status: 'skipped', reason: 'mode RADIUS, secret tidak ke MikroTik' };
  }
  const packageProfile = () => {
    if (!cust.package_id) return '';
    const pkg = customerSvc.getPackageById(cust.package_id);
    return pkg ? String(pkg.name || '').trim() : '';
  };
  try {
    if (connectionType === 'pppoe') {
      const username = String(cust.pppoe_username || '').trim();
      if (!username) {
        return { status: 'skipped', reason: 'tanpa nama pengguna PPPoE' };
      }
      const targetProfile = status === 'suspended'
        ? String(cust.isolir_profile || 'isolir').trim() || 'isolir'
        : packageProfile();
      if (!targetProfile) {
        return { status: 'failed',
          reason: 'paket/profil tujuan kosong, secret belum disinkronkan' };
      }
      const routerId = cust.router_id
        ? Number(cust.router_id)
        : (defaultRoleRouterId('pppoe') ??
          customerSvc.getEffectiveRouterId(null));
      if (routerId === null || routerId === undefined || routerId === '') {
        return { status: 'failed',
          reason: 'router PPPoE belum teridentifikasi, secret belum disinkronkan' };
      }
      const payload = {
        username, profile: targetProfile,
        remoteAddress: String(cust.pppoe_remote_address || '').trim()
      };
      payload.password = String(cust.pppoe_password || '');
      // Nonaktif/ditangguhkan: secret dimatikan. Suspended tetap
      // hidup di profil isolir (portal isolir), aktif tidak
      // menyentuh saklar disabled secret lama.
      if (status === 'inactive' || status === 'ditangguhkan') {
        payload.disabled = true;
      }
      await mikrotikService.upsertPppoeSecret(routerId, payload);
      return { status: 'synced', routerId, profile: targetProfile };
    }
    if (connectionType === 'hotspot') {
      const username = String(cust.hotspot_username || '').trim();
      if (!username) {
        return { status: 'skipped', reason: 'tanpa nama pengguna Hotspot' };
      }
      const profile = String(cust.hotspot_profile || '').trim() ||
        packageProfile();
      if (!profile) {
        return { status: 'failed',
          reason: 'profil Hotspot tujuan kosong, user belum disinkronkan' };
      }
      await mikrotikService.upsertHotspotUser({
        username,
        password: String(cust.hotspot_password || '').trim() || username,
        profile,
        macAddress: String(cust.mac_address || '').trim(),
        disabled: status !== 'active'
      }, cust.router_id ? Number(cust.router_id) : null);
      return { status: 'synced', routerId: cust.router_id || null, profile };
    }
    return { status: 'skipped',
      reason: 'tipe koneksi ' + connectionType + ' tidak punya secret MikroTik' };
  } catch (e) {
    return { status: 'failed',
      reason: String((e && e.message) || e || 'gagal sinkron MikroTik')
        .slice(0, 200) };
  }
}

function personMoneyChanges42(req, table, id, fields) {
  const cols = ['id', 'username', 'name', ...fields].join(', ');
  const prev = db.prepare(`SELECT ${cols} FROM ${table} WHERE id=?`).get(id);
  if (!prev) {
    const e = new Error('Data orang tidak ditemukan.');
    e.statusCode = 404; throw e;
  }
  const changes = {};
  for (const field of fields) {
    const oldVal = moneyStatus42.moneyBooleanInt(prev[field], 0);
    const newVal = moneyStatus42.strictMoneyBooleanInt(
      req.body?.[field], field, prev[field]);
    if (oldVal !== newVal) changes[field] = { from: oldVal, to: newVal };
  }
  return { prev, changes };
}
function softDeletePerson42(req, { table, id, label, entityType, deactivate }) {
  const pid = strictId42(id, 'ID ' + label);
  guardMoneyChange42(req, 'nonaktifkan ' + label, { is_active: true });
  let out;
  tx42(() => {
    out = deactivate(pid);
    auditMoney42(req, 'PERSON_DEACTIVATE', entityType, pid, {
      name: out.row?.name || '', username: out.row?.username || '',
      status: out.row?.status || null,
      isActiveBefore: out.row?.is_active ?? null,
      alreadyInactive: Boolean(out.alreadyInactive),
      historyPreserved: true, table });
  });
  return out;
}

/**
 * Router default nyata untuk satu peran ('pppoe' | 'voucher').
 * Tanpa ini halaman Monitoring/Voucher jatuh ke "-- Default --" yang
 * diteruskan sebagai routerId kosong ke MikroTik pertama/settings lama:
 * profile hotspot kosong dan sesi hotspot error berulang karena yang
 * ditanya router PPPoE, bukan router Voucher.
 */
function defaultRoleRouterId(role) {
  try {
    const nocService = require('../services/nocService');
    const id = nocService.getRoleRouterId(role);
    // 'settings_json' adalah router PPPoE nyata dari settings.json dan
    // WAJIB diteruskan apa adanya: mengubahnya jadi null membuat
    // getConnection(null) memilih router aktif pertama di DB, yang bisa
    // MikroTik Voucher, sehingga data PPPoE tercampur sumbernya.
    return (id === null || id === undefined) ? null : id;
  } catch (_) {
    return null;
  }
}
/** routerId query kosong -> router peran terkait; eksplisit dihormati. */
function roleRouterIdOrDefault(rawRouterId, role) {
  const raw = String(rawRouterId ?? '').trim();
  if (raw && raw !== 'null' && raw !== 'undefined' && raw !== 'all') return rawRouterId;
  return defaultRoleRouterId(role);
}
/**
 * Tujuan voucher (Imam): bisa MikroTik Voucher mana pun, default
 * aman Voucher utama, MikroTik PPPoE/belum teridentifikasi hanya
 * dengan konfirmasi jelas sesudah peringatan.
 */
function voucherDestinationRouterId(req, rawRouterId) {
  // Kontrak sama API APK (audit 14): flag boolean saja TIDAK
  // cukup, konfirmasi wajib terikat router tujuan persis lewat
  // confirmPppoeRouterForRouterId == routerId yang dipilih, agar
  // konfirmasi satu router tidak dipakai ulang untuk router lain.
  const pick = (key) => String(
    (req && req.query && req.query[key])
    ?? (req && req.body && req.body[key]) ?? ''
  ).trim();
  const confirm = pick('confirmPppoeRouter');
  const confirmFor = pick('confirmPppoeRouterForRouterId') ||
    pick('confirmForRouterId');
  const requested = String(rawRouterId ?? '').trim();
  const flag = confirm === '1' || confirm.toLowerCase() === 'true';
  return mikrotikService.lockedVoucherRouterId(rawRouterId, {
    confirmPppoeRouter: Boolean(flag && confirmFor && requested &&
      confirmFor === requested)
  });
}
function annotateVoucherRouters(routers) {
  const info = mikrotikService.voucherRouterInfo();
  const roleOf = (id) => {
    if (info.voucherRouters.some(r => String(r.id) === String(id))) return 'voucher';
    if (info.pppoeRouters.some(r => String(r.id) === String(id))) return 'pppoe';
    return 'unknown';
  };
  return {
    info,
    routers: (routers || []).map(r => ({ ...r, voucher_role: roleOf(r.id) }))
  };
}
/**
 * Pilihan router eksplisit PER HALAMAN (bukan sesi global halaman lain):
 * ?router_id=all  -> semua router (selectedRouterId null, explicitAll)
 * ?router_id=<id> -> router itu bila ada di daftar
 * tanpa parameter -> router peran halaman ini (PPPoE/Voucher nyata)
 * Dulu 'all' dibaca Number('all')=NaN lalu jatuh ke default peran,
 * sehingga pilihan "Semua Router" tidak pernah benar-benar semua.
 */
function pageRouterSelection(req, routers, role) {
  const list = Array.isArray(routers) ? routers : [];
  const raw = req && req.query ? req.query.router_id : undefined;
  if (raw !== undefined && String(raw).trim() !== '') {
    if (String(raw).trim() === 'all' || String(raw).trim() === '0') {
      return { selectedRouterId: null, explicitAll: true };
    }
    const explicit = Number(raw);
    if (explicit > 0 && list.some(r => String(r.id) === String(explicit))) {
      return { selectedRouterId: explicit, explicitAll: false };
    }
    // Router PPPoE dari settings.json adalah pilihan eksplisit yang sah
    // walau tidak ada barisnya di tabel routers.
    if (String(raw).trim() === 'settings_json' && role === 'pppoe') {
      return { selectedRouterId: 'settings_json', explicitAll: false };
    }
  }
  const def = defaultRoleRouterId(role);
  // Default peran settings_json tetap dipilih (halaman Monitoring
  // menyisipkan entri itu ke dropdown); jangan jatuh ke router DB
  // pertama yang bisa jadi MikroTik Voucher.
  const selectedRouterId = (def && (list.some(r => String(r.id) === String(def)) ||
      (def === 'settings_json' && role === 'pppoe')))
    ? def : null;
  return { selectedRouterId, explicitAll: false };
}
/**
 * Pilihan router halaman daftar (Pelanggan/Paket/Order/Stiker):
 * HANYA query eksplisit halaman itu, default Semua Router (null).
 * Pilihan halaman lain/sesi lama tidak boleh terbawa menyaring daftar.
 */
function explicitPageRouterId(req, routers) {
  const raw = req && req.query ? req.query.router_id : undefined;
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text || text === 'all' || text === '0') return null;
  const id = Number(text);
  if (!(id > 0) || !Number.isInteger(id)) return null;
  if (Array.isArray(routers) && routers.length &&
      !routers.some(r => String(r.id) === String(id))) return null;
  return id;
}
/** Nama router PPPoE & Voucher nyata untuk label sumber yang jujur. */
function roleRouterLabels() {
  try {
    const nocService = require('../services/nocService');
    const list = nocService.getNocRouters() || [];
    const pick = (role) => {
      const r = list.find(x => x.role === role || x.role === 'dual');
      return r ? { id: r.id, name: r.name || null } : null;
    };
    return { pppoeRouter: pick('pppoe'), voucherRouter: pick('voucher') };
  } catch (_) {
    return { pppoeRouter: null, voucherRouter: null };
  }
}
/**
 * Peran satu router DB untuk label sumber di Manajemen Router:
 * 'pppoe' (PPPoE Rumahan) | 'voucher' (Hotspot Voucher) | 'dual' | null.
 * Diambil dari resolusi peran yang sama dengan NOC/Monitoring supaya
 * label tidak pernah berbeda antarhalaman.
 */
function routerRoleOf(routerId) {
  const { pppoeRouter, voucherRouter } = roleRouterLabels();
  const isPppoe = Boolean(pppoeRouter && String(pppoeRouter.id) === String(routerId));
  const isVoucher = Boolean(voucherRouter && String(voucherRouter.id) === String(routerId));
  if (isPppoe && isVoucher) return 'dual';
  if (isPppoe) return 'pppoe';
  if (isVoucher) return 'voucher';
  return null;
}
function routerRoleLabel(role, name) {
  const suffix = name ? ` — ${name}` : '';
  if (role === 'pppoe') return `PPPoE${suffix}`;
  if (role === 'voucher') return `Hotspot Voucher${suffix}`;
  if (role === 'dual') return `PPPoE + Hotspot Voucher${suffix}`;
  return `Router${suffix}`;
}
const whatsappService = require('../services/whatsappService');
const { renderMikhmonPrint, stripUnsafeVoucherTemplate, colorForVoucherProfile } = require('../utils/mikhmonPrintTemplate');
const { resolveHotspotHost, qrPayload, loginUrl, normalizeHost, hostFromSettings, sanitizeVoucherPrefix } = require('../utils/hotspotLoginQr');
const { parseMikhmonOnLogin, resolveVoucherProfileMetadata, formatVoucherValidity, voucherValidityLabelForProfile, parseVoucherValiditySeconds, voucherNameDurationMismatch, voucherMismatchLabel, guardHotspotProfileFoundation, guardVoucherBatchProfileFoundation } = require('../utils/mikhmonParser');
const { buildMikhmonOnLoginScript } = require('../utils/mikhmonOnLoginTemplate');
const { ensureVoucherProfileFoundation } = require('../utils/voucherProfileFoundation');
const { paginateHotspotUsers } = require('../utils/hotspotUserList');
const { syncVoucherPackagesFromProfiles } = require('../utils/voucherPackageSync');
const { classifyBatchSync, hasBatchOwnershipEvidence, decideBatchCommentRepair, trustedBatchCommentOwner } = require('../utils/voucherBatchSync');
const { ensureVoucherPrintMarkColumns, planVoucherPrint, claimVoucherPrintMarks } = require('../utils/voucherPrintMark');
const { deleteVoucherBatchUsers, getVoucherBatchDeleteProgress } = require('../utils/voucherBatchDelete');
const { voucherStatusLabel, voucherUsageLabel, batchSellerName, voucherBatchStatusLabel, reconcilePackageStock, pickPrintPhone, buildMikhmonVoucherComment } = require('../utils/voucherSourceSummary');
const diagnosticsSvc = require('../services/diagnosticsService');
const attendanceSvc = require('../services/attendanceService');
const payrollSvc = require('../services/payrollService');
const sidebarMenuSvc = require('../services/sidebarMenuService');
const { createMenuRouteGate } = require('../utils/menuRouteGate');
const areaSvc = require('../services/areaService');
const axios = require('axios');
const _jimpMod = require('jimp');
const Jimp = _jimpMod.Jimp || _jimpMod;
const jsQR = require('jsqr');
const qrisUtil = require('../utils/qrisUtil');
const { MultiFormatReader, BarcodeFormat, DecodeHintType, BinaryBitmap, HybridBinarizer, RGBLuminanceSource } = require('@zxing/library');
const QRCode = require('qrcode');
const acsPortal = require('./acsPortal');
const { uploadAttendance, verifyAttendanceImageFile, removeAttendanceFile, uploadExists, annotateAttendancePhotos } = require('../middleware/attendanceUpload');
const { validateAttendanceGps, formatAttendanceDuration } = require('../utils/attendanceRules');
const telegramAi = require('../services/telegramAiService');
const gobesnetUpdate = require('../services/gobesnetUpdateService');
const voiceTts = require('../services/voiceTtsService');
const nocAiChat = require('../utils/nocAiChat');
const securityWatchdog = require('../services/securityWatchdogService');

async function extractQrTextFromImageBuffer(buffer) {
  const buf = buffer && Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!buf.length) return '';
  return await qrisUtil.decodeQrisPayloadFromBuffer(buf);
}

const pppoeTrafficSamples = new Map();
function prunePppoeTrafficSamples(now) {
  for (const [k, v] of pppoeTrafficSamples.entries()) {
    if (!v || !v.t || (now - v.t) > 15000) pppoeTrafficSamples.delete(k);
  }
}

function numField(obj, keys) {
  if (!obj) return 0;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
      const n = Number(obj[k]);
      if (Number.isFinite(n)) return n;
    }
    if (obj[String(k).toLowerCase()] !== undefined && obj[String(k).toLowerCase()] !== null && obj[String(k).toLowerCase()] !== '') {
      const n = Number(obj[String(k).toLowerCase()]);
      if (Number.isFinite(n)) return n;
    }
  }
  return 0;
}

function strField(obj, keys) {
  if (!obj) return '';
  for (const k of keys) {
    const v = obj[k] !== undefined ? obj[k] : obj[String(k).toLowerCase()];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

async function invokeRouterOsMenuCommand(menu, command, args) {
  if (!menu) return null;
  if (typeof menu.call === 'function') return await menu.call(command, args);
  if (typeof menu.command === 'function') return await menu.command(command, args);
  if (typeof menu.run === 'function') return await menu.run(command, args);
  return null;
}

// ─── AUTH ──────────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  if (req.session?.isAdmin || req.session?.isCashier) return next();
  const adminKey = getSetting('admin_api_key', '');
  const providedKey = req.headers['x-admin-key'];
  if (adminKey && providedKey && moneyPolicy.timingSafeStringEqual(providedKey, adminKey)) return next();
  return res.status(401).json({ error: 'Unauthorized - Admin/Staff access required' });
}

// Kasir hanya pembayaran aman + pelanggan/paket lihat + menu CS yang
// memang untuk kasir. Sisanya Admin saja, ditegakkan terpusat agar
// route baru tidak bocor. Path di sini relatif terhadap /admin.
const CASHIER_ADMIN_ONLY = [
  /^(GET|POST|PUT|PATCH|DELETE) \/map$/i,
  /^GET \/api\/customers\/live-sessions$/i,
  /^(GET|POST) \/api\/customers\/pppoe-password-(audit|correction)(\/|$)/i,
  /^GET \/api\/customers\/\d+\/pppoe-traffic$/i,
  /^(POST|PUT|PATCH|DELETE) \/api\/customers\/\d+\/cable-path$/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/odps(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/routers(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/routers(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/mikrotik(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/mikrotik\/(secrets|hotspot-users|hotspot-profiles|pppoe-profiles|backup|monitoring-display-data|hotspot-summary|active-pppoe|active-hotspot|ip-pools|users|profiles)(\/|$)/i,
  /^(POST|PUT|PATCH|DELETE) \/api\/mikrotik\/hotspot-user-profiles(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/(devices|bulk|onu-stickers)(\/|$)/i,
  /^GET \/customers\/\d+\/sticker-onu$/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/(devices|device|bulk|genieacs|security|health|metrics)(\/|$)/i,
  /^GET \/api\/mikrotik\/traffic-stream$/i,
  /^(POST|PUT|PATCH|DELETE) \/api\/telegram\/sync$/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/backup(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/attendance(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/attendance(\/|$)/i,
  /^(POST|PUT|PATCH|DELETE) \/customers$/i,
  /^(POST|PUT|PATCH|DELETE) \/customers\/(delete-bulk|import)$/i,
  /^(POST|PUT|PATCH|DELETE) \/customers\/\d+\/(update|delete|delete-permanent|disconnect|isolate|unisolate)$/i,
  /^GET \/customers\/export$/i,
  /^(POST|PUT|PATCH|DELETE) \/customers\/\d+\/billing\/(generate|reset-promo-cycles|install-prorata)$/i,
  /^(POST|PUT|PATCH|DELETE) \/packages(\/|$)/i,
  /^(POST|PUT|PATCH|DELETE) \/api\/vouchers\/packages(\/|$)/i,
  /^(POST|PUT|PATCH|DELETE) \/billing\/(generate|delete-bulk)$/i,
  /^(POST|PUT|PATCH|DELETE) \/billing\/\d+\/(unpay|qris-assign|qris-clear|whatsapp|delete|send-pdf-wa)$/i,
  /^(POST|PUT|PATCH|DELETE) \/areas(\/|$)/i,
  /^(POST|PUT|PATCH|DELETE) \/tickets\/\d+\/delete$/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/promo-slides(\/|$)/i,
  /^GET \/api\/promo-slides(\/|$)/i,
  /^(POST|PUT|PATCH|DELETE) \/api\/vouchers\/batches\/\d+\/(sync|delete|retry-failed)$/i,
  /^GET \/api\/webhook\/payment-notif\/logs$/i,
  // Uang/peran kasir (2026-12-24): menu kasir hanya pembayaran aman.
  // WA bebas/broadcast/live-chat/template, laporan keuangan, kas masuk,
  // pengeluaran, seller+topup seller, paket, gudang, approval kolektor,
  // area, suara AI = Admin saja di server, bukan hanya menu disembunyikan.
  /^(GET|POST|PUT|PATCH|DELETE) \/whatsapp(\/|$)/i,
  // Audit27: pola /whatsapp di atas tidak menjangkau
  // /api/whatsapp/send-direct (teks bebas nomor bebas),
  // riwayat live-chat, dan kendali broadcast.
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/whatsapp\/(send-direct|conversations|messages|broadcast-status|broadcast-pause|broadcast-resume|broadcast-stop|status)$/i,
  /^GET \/api\/stats$/i,
  /^GET \/api\/mikrotik\/hotspot-user-profiles(\/|$)/i,
  // Audit28: skrip RouterOS portal isolir (firewall/dstnat siap
  // paste + IP LAN billing) Admin saja; pola /routers dan
  // /api/mikrotik di atas tidak menjangkau rute ini, dan
  // requireAdmin saja menerima sesi kasir.
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/isolir-portal-script$/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/voice-assistant(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/reports(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/finance(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/agents(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/packages(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/vouchers\/packages(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/inventory(\/|$)/i,
  // API inventaris ikut Admin saja (audit25): detail barang
  // membawa harga beli/supplier dan serials membawa nomor seri;
  // pola /inventory di atas tidak menjangkau /api/inventory.
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/inventory(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/collector-payments(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/areas(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/(settings|payroll|collectors|technicians|ticket-chats|audit-logs|monitoring|acs|onu-provision|olts|ap-voucher|radius-settings|ewallet-logs|update)(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/cashiers$/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/cashiers\/(?!reports$|attendance(\/|$))/i,
  // Batch voucher (buat/sync/hapus/cetak/detail kode) Admin saja;
  // kasir hanya lihat stok + jual satuan lewat API terkunci.
  /^(POST|PUT|PATCH|DELETE) \/api\/vouchers\/batches$/i,
  // Kirim ulang WA berisi kode+password voucher: Admin saja
  // (audit putaran 23). Kasir hanya ringkasan tersamar orders.
  /^(POST|PUT|PATCH|DELETE) \/api\/vouchers\/orders\/\d+\/resend-wa$/i,
  /^GET \/api\/vouchers\/batches\/\d+(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/vouchers\/batches\/\d+\/(print|detail|export\.csv)(\/|$)/i,
  /^(POST|PUT|PATCH|DELETE) \/api\/vouchers\/(create|generate)(\/|$)/i,
  // Audit32 integrasi: halaman + API Money Review Admin saja;
  // kasir tertolak halaman maupun API (bukan hanya menu sembunyi).
  /^(GET|POST|PUT|PATCH|DELETE) \/money-review(\/|$)/i,
  /^(GET|POST|PUT|PATCH|DELETE) \/api\/money-review(\/|$)/i
];
function cashierAdminOnlyGuard(req, res, next) {
  // Sesi admin/kasir basi (password berubah/nonaktif/sesi lama
  // sebelum update) dicabut di sini juga agar halaman login dan
  // route tanpa requireAdminSession tidak memakainya (audit19).
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  if (!req.session?.isCashier || req.session?.isAdmin) return next();
  // Audit32: normalkan method+path (HEAD=GET, lowercase, buang
  // trailing slash) — Express routing tidak strict/case-sensitive,
  // jadi /Customers/1/Delete/ dan HEAD tidak boleh lolos guard.
  let gm = String(req.method || 'GET').trim().toUpperCase();
  if (gm === 'HEAD') gm = 'GET';
  let gp = String(req.path || '/').split('?')[0].split('#')[0];
  try { gp = decodeURIComponent(gp); } catch (_) {}
  gp = gp.toLowerCase().replace(/\/{2,}/g, '/');
  if (!gp.startsWith('/')) gp = '/' + gp;
  if (gp.length > 1) gp = gp.replace(/\/+$/, '');
  const key = gm + ' ' + gp;
  if (!CASHIER_ADMIN_ONLY.some(rx => rx.test(key))) return next();
  if (String(req.path || '').includes('/api/') || req.xhr ||
      String(req.headers.accept || '').includes('application/json')) {
    return res.status(403).json({ ok: false, success: false, error: 'Hanya Admin yang dapat mengakses fitur ini. Menu kasir hanya pembayaran aman.' });
  }
  req.session._msg = { type: 'error', text: 'Hanya Admin yang dapat mengakses halaman ini.' };
  return res.redirect('/admin');
}

function requireAdminSession(req, res, next) {
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  if (req.session?.isAdmin || req.session?.isCashier) return next();
  // Endpoint fetch Update GobesNet: jawab JSON 401 rinci, jangan redirect
  // ke halaman login HTML. Sesudah restart PM2 sesi di memori hilang,
  // redirect HTML membuat halaman gagal parse JSON dan menampilkan
  // error generik yang membingungkan.
  if (String(req.path || '').includes('/update/gobesnet/')) {
    res.set('Cache-Control', 'no-store');
    return res.status(401).json({
      ok: false, code: 'SESSION_EXPIRED',
      error: 'Sesi admin habis (server mungkin baru restart sesudah update). ' +
        'Ini bukan tanda update gagal: login lagi, lalu buka halaman Update ' +
        'untuk melihat status akhir (Berhasil + versi) sebelum update lagi.'
    });
  }
  return res.redirect('/admin/login');
}

function resolvePaidByName(req, fallback) {
  const fb = String(fallback || '').trim();
  if (req.session?.isCashier) {
    const nm = String(req.session.cashierName || '').trim();
    const un = String(req.session.cashierUsername || '').trim();
    if (nm && un) return `Kasir ${nm} (@${un})`;
    if (nm) return `Kasir ${nm}`;
    return 'Kasir';
  }
  if (req.session?.isAdmin) return fb || 'Admin';
  return fb || 'Admin';
}

function routerContextMiddleware(req, res, next) {
  try {
    const multiRouterMode = require('../utils/moneyStatus')
      .normalizeBooleanSetting('multi_router_mode',
        getSetting('multi_router_mode', 'disabled')).value === 'active';
    const activeRouters = mikrotikService.getAllRouters() || [];
    // TIDAK ada filter router global di sesi: pilihan router hanya
    // query eksplisit halaman yang sedang dibuka. Membuka Pelanggan
    // sesudah memilih router di MikroTik/Voucher tidak boleh diam-diam
    // menyaring daftar; default setiap halaman daftar = Semua Router.
    const selectedRouterId = explicitPageRouterId(req, activeRouters);
    res.locals.multiRouterMode = multiRouterMode;
    res.locals.allActiveRouters = activeRouters;
    res.locals.selectedRouterId = selectedRouterId;
    res.locals.sidebarSelectedRouterId = selectedRouterId;
    req.selectedRouterId = selectedRouterId;
  } catch (e) {
    res.locals.multiRouterMode = false;
    res.locals.allActiveRouters = [];
    res.locals.selectedRouterId = null;
    res.locals.sidebarSelectedRouterId = null;
    req.selectedRouterId = null;
  }
  next();
}

router.use(routerContextMiddleware);
router.use(cashierAdminOnlyGuard);
// Audit 2026-12-27 #10: gerbang status menu untuk SEMUA method.
// Menu disembunyikan/terkunci premium tidak boleh dilewati POST
// langsung (mis. self-heal monitoring). Pembayaran/BC/isolir,
// Cindy/soundbox, dan lookup baca bersama dikecualikan tertulis
// di utils/menuRouteGate.js; peran tetap guard yang sudah ada.
router.use(createMenuRouteGate({
  getStates: () => sidebarMenuSvc.getStoredMenuStates(),
  getLabel: (key) => {
    const def = sidebarMenuSvc.getMenuDefinition(key);
    return def ? def.labelDefault : key;
  },
  contactPhone: () => sidebarMenuSvc.getFeatureContactPhone()
}));

// ─── Kebijakan uang per peran (utils/moneyRolePolicy) ───
const { generateUniqueVoucherCodes, resolveVoucherCodeOptions,
  validateVoucherPackageCodeOptions, voucherCodeMetadata,
  generateVoucherCode, batchFinalStatus } = require('../utils/voucherBatchCodes');
const voucherBatchWorker = require('../utils/voucherBatchWorker');
// Idempotency uang PERSISTEN tabel DB: restart server / lewat
// 15 menit tidak membuat retry menggerakkan saldo dua kali.
const moneyIdemStore = moneyPolicy.createDbIdempotencyStore(db);
// Klaim batch web yang request-nya masih jalan di proses ini:
// klaim pending kedaluwarsa hanya boleh diambil alih bila
// pemiliknya sudah tidak ada di daftar ini (crash/restart).
const activeVoucherBatchIdemScopes = new Set();
function definiteNoEffectError(e) {
  // Hanya penanda eksplisit dari validasi sebelum efek. Teks umum
  // seperti "tidak ditemukan/wajib/constraint" bisa muncul sesudah
  // efek sebagian, jadi tidak pernah cukup untuk melepas kunci.
  return Boolean(e && e.definiteNoEffect === true);
}
// Fondasi remc otomatis tanpa dialog konfirmasi (Imam
// 2026-12-30): profil sudah remc tidak diubah; profil lama hanya
// on-login diganti template remc harga/durasi/cost sama, terbukti
// baca ulang, audit aktor sesi tercatat. Gagal = error sebelum
// batch/user dibuat.
function ensureFoundationForAdmin(req, profile, routerId, pkg) {
  return ensureVoucherProfileFoundation({
    profile, routerId, pkg, mikrotikService,
    audit: ({ action, entityType, entityId, details }) =>
      auditActorAction(req, action, entityType, entityId, details)
  });
}
function regenerateSession(req) {
  return new Promise((resolve) => {
    if (!req.session || typeof req.session.regenerate !== 'function') return resolve(false);
    // Pertahankan peran portal lain yang sudah login di browser sama.
    const keep = {};
    for (const k of Object.keys(req.session)) {
      if (!['cookie'].includes(k)) keep[k] = req.session[k];
    }
    req.session.regenerate((err) => {
      if (err) return resolve(false);
      for (const [k, v] of Object.entries(keep)) req.session[k] = v;
      resolve(true);
    });
  });
}
function detectUploadedImage(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg' };
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return { mime: 'image/png', ext: '.png' };
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: '.webp' };
  return null;
}
function validQrisPayload(raw) {
  // Satu validator panel/upload/API (utils/qrisUtil): TLV +
  // tag wajib + CRC hex. Dulu CRC angka dibandingkan ke string
  // dan TLV array dibaca sebagai objek: payload sah selalu
  // ditolak, QRIS statis tidak bisa diganti dari mana pun.
  return qrisUtil.validateQrisPayload(raw);
}
function sessionRole(req) {
  if (req.session?.isAdmin) return 'admin';
  if (req.session?.isCashier) return 'cashier';
  return '';
}
// Actor audit batal lunas/hapus tagihan (audit31): nama+peran
// dari sesi server, bukan dari form; alasan dari form wajib.
function invoiceAdminActor(req) {
  const role = sessionRole(req) || 'admin';
  const name = role === 'cashier'
    ? resolvePaidByName(req, 'Kasir')
    : String(req.session?.adminUser || 'Admin').trim() || 'Admin';
  return {
    type: role, name, id: name,
    ip: req.ip || null, userAgent: req.get ? req.get('user-agent') : null,
  };
}
function isCashierOnlySession(req) {
  return Boolean(req.session?.isCashier && !req.session?.isAdmin);
}
/** Kasir bayar: tagihan tertua dulu, ditegakkan server. */
function assertCashierOldestFirst(req, customerId, selectedIds) {
  if (!isCashierOnlySession(req)) return;
  const unpaid = billingSvc.getCashierBlockingInvoicesByCustomerId(customerId) || [];
  const blocking = moneyPolicy.oldestFirstViolation(unpaid, selectedIds);
  if (blocking) {
    throw new Error('Bayar tagihan tertua dulu: periode ' +
      moneyPolicy.periodLabel(blocking.period_month, blocking.period_year) +
      ' (tagihan #' + blocking.id + ') belum lunas/statusnya belum jelas. Tagihan lebih baru belum boleh dilompati kasir.');
  }
}
function assertCashierOldestFirstPeriods(req, customerId, year, months) {
  if (!isCashierOnlySession(req)) return;
  const unpaid = billingSvc.getCashierBlockingInvoicesByCustomerId(customerId) || [];
  const wanted = new Set((months || []).map(m => Number(year) + '-' + Number(m)));
  const selectedIds = unpaid
    .filter(i => wanted.has(Number(i.period_year) + '-' + Number(i.period_month)))
    .map(i => i.id);
  // Periode pilihan yang belum ada tagihannya tetap tidak boleh
  // melompati tunggakan lama di luar pilihan.
  const blocking = moneyPolicy.oldestFirstViolation(unpaid, selectedIds.length ? selectedIds : [-1]);
  const oldest = unpaid[0];
  const picksNewer = (months || []).some(m =>
    Number(year) > Number(oldest?.period_year || 0) ||
    (Number(year) === Number(oldest?.period_year) && Number(m) > Number(oldest?.period_month || 0)));
  if (oldest && picksNewer && !wanted.has(Number(oldest.period_year) + '-' + Number(oldest.period_month))) {
    throw new Error('Bayar tagihan tertua dulu: periode ' +
      moneyPolicy.periodLabel(oldest.period_month, oldest.period_year) +
      ' masih belum lunas. Sertakan periode itu atau minta Admin.');
  }
  if (blocking) {
    throw new Error('Bayar tagihan tertua dulu: periode ' +
      moneyPolicy.periodLabel(blocking.period_month, blocking.period_year) + ' masih belum lunas.');
  }
}


// Kembali ke halaman asal DENGAN router_id pilihan baru menempel di
// URL halaman itu (query lain dipertahankan), tanpa menyimpan sesi
// global. Halaman lain yang dibuka sesudahnya tetap default sendiri.
function safeRouterRedirectPath(req, routerId) {
  try {
    // Audit 26: helper bersama menolak //host/backslash/terkode
    // dan host lain; di sini dipersempit lagi ke /admin saja.
    const target = safeRedirectTarget(
      req.headers.referer, req.headers.host, '/admin');
    const url = new URL(target, 'http://internal.invalid');
    if (!url.pathname.startsWith('/admin')) return '/admin';
    if (url.pathname === '/admin/set-active-router') return '/admin';
    url.searchParams.set('router_id', routerId === null ? 'all' : String(routerId));
    const qs = url.searchParams.toString();
    return url.pathname + (qs ? '?' + qs : '');
  } catch (_) {
    return '/admin';
  }
}
// Audit 26 #3: kasir lihat daftar batch/paket + stok voucher
// (fitur jual sah), tetapi omzet (termasuk per seller) khusus
// Admin. Masker di server, bukan hanya kartu UI disembunyikan.
function maskVoucherSourceForCashier(req, source) {
  if (!source || !isCashierOnlySession(req)) return source;
  // Kasir lihat stok, bukan alokasi seller per comment batch.
  const stock = source.stock ? {
    ...source.stock,
    byComment: (source.stock.byComment || []).map(g => ({
      ...g, sellerName: null, comment: '' })),
    routers: (source.stock.routers || []).map(r => ({
      ...r,
      byComment: (r.byComment || []).map(g => ({
        ...g, sellerName: null, comment: '' }))
    }))
  } : source.stock;
  return { ...source, stock, omzet: null, omzetMasked: true };
}

router.get('/set-active-router', requireAdminSession, (req, res) => {
  let routers = [];
  try { routers = mikrotikService.getAllRouters() || []; } catch (_) {}
  const routerId = explicitPageRouterId(req, routers);
  return res.redirect(safeRouterRedirectPath(req, routerId));
});

// Audit 26 #1/#3: satu pintu kirim WA admin dengan kategori
// TEPAT dari pemanggil. Dulu semua lewat trySendWhatsappPayment
// tanpa kategori (bukti lunas tertahan jam tenang) dan selalu
// return true walau sendWA gagal/ditahan (sukses palsu), dan
// notif SSID/password ikut menyamar sebagai pembayaran.
async function trySendWhatsapp(customerPhone, message, options = {}) {
  try {
    if (!require('../utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_enabled', false), false)) return false;
    const to = String(customerPhone || '').trim();
    if (!to) return false;
    const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (!whatsappStatus || whatsappStatus.connection !== 'open') return false;
    const sent = await sendWA(to, String(message || '').trim(), {
      category: options.category || 'notification',
      dedupeKey: options.dedupeKey,
      recipientRole: options.recipientRole || 'customer',
      customerName: options.customerName,
      customerContext: options.customerContext || options.context || ''
    });
    return moneyPolicy.normalizeWaSendResult(sent).sent === true;
  } catch {
    // Termasuk WA_SEND_UNCERTAIN: jujur false (belum terbukti),
    // dedupe uncertain waGuard menahan kirim ulang identik.
    return false;
  }
}
async function trySendWhatsappPayment(customerPhone, message, options = {}) {
  return trySendWhatsapp(customerPhone, message,
    { ...options, category: 'payment' });
}

async function sendPaymentSuccessWA(customerPhone, customerName, periodText, amountText, paidBy, extraOpts = {}) {
  try {
    const defaultTemplate = whatsappService.DEFAULT_PAYMENT_SUCCESS_TEMPLATE;
    const template = db.getAppSetting('whatsapp_payment_success_message', defaultTemplate);
    const settings = getSettings();
    const appUrl = (settings.public_base_url || '').replace(/\/$/, '');
    const portalUrl = appUrl ? `${appUrl}/customer` : '';

    let periodMonth = '';
    let periodYear = '';
    if (periodText && String(periodText).includes('/')) {
      const p = String(periodText).split('/');
      periodMonth = p[0];
      periodYear = p[1];
    }

    const custId = extraOpts.customerId || extraOpts.customer_id;

    const formattedMsg = whatsappService.formatPaymentSuccessMessage({
      customerId: custId || null,
      customerName: customerName || 'Pelanggan',
      invoiceId: extraOpts.invoiceId || '',
      customerUsername: extraOpts.username || custId || '-',
      packageName: extraOpts.packageName || '-',
      periodMonth: periodMonth || periodText,
      periodYear: periodYear || '',
      amount: String(amountText || '0').replace(/[^\d]/g, ''),
      paymentMethod: paidBy || 'Kasir / Admin',
      paidAt: extraOpts.paidAt || new Date(),
      companyName: company(),
      companyPhone: settings.company_phone || '',
      portalUrl,
      customTemplate: template,
      remainingUnpaidInvoices: extraOpts.remainingUnpaidInvoices || null
    });

    return await trySendWhatsappPayment(customerPhone, formattedMsg, {
      customerName: customerName || '',
      customerContext: 'payment_success',
      dedupeKey: extraOpts.invoiceId
        ? 'payment:invoice:' + extraOpts.invoiceId : undefined
    });
  } catch (e) {
    return false;
  }
}

// Middleware strictly for Admin
function restrictToAdmin(req, res, next) {
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  if (req.session?.isAdmin) return next();
  if (String(req.path || '').includes('/update/gobesnet/')) {
    res.set('Cache-Control', 'no-store');
    return res.status(403).json({
      ok: false, code: 'ADMIN_ONLY',
      error: 'Hanya Admin utama yang dapat memakai Update GobesNet. ' +
        'Login sebagai admin utama, lalu coba lagi.'
    });
  }
  req.session._msg = { type: 'error', text: 'Hanya Admin yang dapat mengakses halaman ini.' };
  return res.redirect('/admin');
}

function company() { return getSetting('company_header', 'GobesNet'); }

// Secret settings tampil UTUH khusus admin utama (Imam
// 2026-12-27): halaman Pengaturan restrictToAdmin dan kolom
// secret type=text berisi nilai tersimpan. Kasir/teknisi/
// seller/portal/publik tetap tidak menerima nilai secret.
// Form secret dikirim kosong = nilai tersimpan tetap;
// isi "__HAPUS__" untuk benar-benar mengosongkan secret.
const SECRET_SETTING_KEYS = [
  'telegram_bot_token', 'gemini_api_key', 'openai_api_key', 'deepseek_api_key',
  'groq_api_key', 'openrouter_api_key', 'custom_ai_api_key', 'genieacs_password',
  'mikrotik_password', 'digiflazz_api_key', 'digiflazz_webhook_secret',
  'admin_password', 'admin_api_key', 'tripay_api_key', 'tripay_private_key',
  'midtrans_server_key', 'xendit_api_key', 'xendit_callback_token',
  'duitku_api_key', 'session_secret', 'webhook_secret', 'voice_api_token',
  'fonnte_token', 'fonnte_webhook_secret', 'meta_access_token',
  'meta_verify_token', 'meta_app_secret', 'radius_secret',
  'olt_password',
  // Payload QRIS tampil utuh di textarea Pengaturan khusus
  // admin utama; kosong = tetap memakai payload tersimpan,
  // __HAPUS__ = mengosongkan.
  'qris_static_payload', 'donation_qris_payload'
];
function settingsForRender(settings, req) {
  const safe = { ...(settings || {}) };
  // Khusus admin utama nilai secret ikut utuh; pemanggil
  // tanpa req / sesi kasir tetap terbuang semua secretnya.
  if (req && req.session && req.session.isAdmin) return safe;
  for (const key of SECRET_SETTING_KEYS) delete safe[key];
  for (const key of Object.keys(safe)) {
    if (/(password|secret|api_?key|private_?key|server_?key|access_?token|bot_?token|verify_?token)$/i.test(key)) delete safe[key];
  }
  return safe;
}
// Flag boolean per field secret (penanda tersimpan); nilai
// utuh khusus admin utama lewat settingsForRender(req) /
// secretValues WhatsApp di bawah.
const SECRET_SAVED_FIELDS = [
  'telegram_bot_token', 'gemini_api_key', 'openai_api_key',
  'deepseek_api_key', 'groq_api_key', 'openrouter_api_key',
  'custom_ai_api_key', 'admin_api_key', 'tripay_api_key',
  'tripay_private_key', 'midtrans_server_key', 'xendit_api_key',
  'xendit_callback_token', 'duitku_api_key',
  // Audit35 integrasi: field Fonnte/Meta halaman WhatsApp.
  'fonnte_token', 'fonnte_webhook_secret', 'meta_access_token',
  'meta_verify_token', 'meta_app_secret'];
function secretSavedFlags(settings) {
  const out = {};
  for (const key of SECRET_SAVED_FIELDS)
    out[key] = Boolean(String((settings || {})[key] || '').trim());
  return out;
}
// Log perubahan settings secret UTUH (Imam 2026-12-27):
// oldValue/newValue apa adanya di Log Aktivitas yang hanya
// dibaca admin utama. Kunci dibatasi daftar yang diberikan.
function settingsChangesFull(oldSettings, newSettings, keys) {
  const changes = {};
  for (const key of keys || []) {
    if (!newSettings || !(key in newSettings)) continue;
    const oldValue = oldSettings ? oldSettings[key] : undefined;
    const newValue = newSettings[key];
    if (JSON.stringify(oldValue ?? null) !== JSON.stringify(newValue ?? null)) {
      changes[key] = { oldValue: oldValue ?? null, newValue: newValue ?? null };
    }
  }
  return changes;
}
function logSettingsSecretChangeFull(req, entityId, changes) {
  if (!changes || !Object.keys(changes).length) return;
  try { require('../services/auditTrailService').logAuditTrail({
    action: 'SETTINGS_SECRET_CHANGE', entity_type: 'settings',
    entity_id: entityId, actor_type: 'admin',
    actor_name: (req.session && req.session.adminUser) || 'Admin',
    details: { changedKeys: Object.keys(changes), changes },
    ip_address: req.ip, user_agent: req.get('user-agent') }); } catch (_) {}
}
function stripEmptySecrets(obj, keys) {
  for (const key of keys) {
    if (!(key in obj)) continue;
    const value = typeof obj[key] === 'string' ? obj[key].trim() : obj[key];
    if (value === '__HAPUS__') obj[key] = '';
    else if (!value) delete obj[key];
    else obj[key] = value;
  }
  return obj;
}
// Audit43 #6: satu definisi boolean (utils/moneyStatus).
// undefined = tidak dikirim; string kosong form checkbox =
// false; token asing = undefined di sini, tetapi jalur TULIS
// settings wajib requireSettingBool yang menolak terang agar
// nilai asing tidak tersimpan string truthy / diam jadi false.
function parseSettingBool(value) {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value.trim() === '') return false;
  const parsed = moneyStatus42.parseMoneyBoolean(value);
  return parsed === null ? undefined : parsed;
}
function requireSettingBool(key, value) {
  const norm = moneyStatus42.normalizeBooleanSetting(key, value);
  if (!norm.ok) {
    throw new Error(key + ' harus boolean (true/false). Nilai tidak dikenal ditolak; pengaturan lama tidak diubah.');
  }
  return norm.value;
}
function withoutPassword(rows) {
  return (rows || []).map((row) => {
    const safe = { ...row };
    delete safe.password;
    delete safe.pppoe_password;
    delete safe.hotspot_password;
    delete safe.snmp_community;
    delete safe.web_password;
    delete safe.enable_password;
    return safe;
  });
}

// Password operasional (seller/teknisi/kasir/kolektor/pelanggan)
// tampil PENUH khusus admin login agar mudah identifikasi (Imam
// 2026-12-22, ditegaskan lagi 2026-12-23: jangan sensor admin).
// Kasir/seller/publik/export tetap tanpa password:
// field display hanya ditambah bila sesi isAdmin, dan nilai
// ter-hash tidak dikarang (tampil status reset).
function withAdminPasswordDisplay(rows, req, fields = ['password']) {
  const isAdmin = Boolean(req && req.session && req.session.isAdmin);
  const { sellerPasswordState } = require('../utils/sellerPasswordReveal');
  return (rows || []).map((row) => {
    const safe = withoutPassword([row])[0];
    if (!isAdmin) return safe;
    for (const field of fields) {
      const state = sellerPasswordState(row ? row[field] : '');
      safe[field + '_display'] = state.revealable ? String(row[field]) : '';
      safe[field + '_hashed'] = Boolean(state.hasPassword && !state.revealable);
    }
    return safe;
  });
}

function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

function safeAdminPath(rawPath, fallback = '/admin/sidebar-settings') {
  const candidate = String(rawPath || '').trim();
  if (!candidate.startsWith('/admin')) return fallback;
  if (candidate.startsWith('/admin/logout')) return fallback;
  return candidate;
}

function requireSidebarMenuAccess(menuKey) {
  return (req, res, next) => {
    const access = sidebarMenuSvc.evaluateMenuAccess(menuKey, req.session);
    if (access.allowed) return next();

    const label = access.menu ? access.menu.labelDefault : menuKey;
    const message = access.reason === 'hidden'
      ? `Menu "${label}" sedang disembunyikan dari sidebar.`
      : access.reason === 'locked'
        ? `Menu "${label}" terkunci. Aktivasi lifetime Rp250.000 verifikasi manual: hubungi WhatsApp ${sidebarMenuSvc.getFeatureContactPhone()} dengan ID instalasi dari Pengaturan Sidebar.`
        : 'Anda tidak memiliki akses ke menu ini.';
    // Endpoint API/fetch: jawab JSON 403, jangan redirect HTML yang
    // membuat halaman mengira sesi berakhir / data rusak.
    if (String(req.path || '').includes('/api/') || /\/stats$/.test(String(req.path || ''))) {
      return res.status(403).json({ ok: false, success: false, error: message, reason: access.reason });
    }
    req.session._msg = { type: 'error', text: message };
    return res.redirect(access.reason === 'locked' ? '/admin/sidebar-settings' : '/admin');
  };
}

// Panjang tepat (satu sumber dengan API): prefix + inti = codeLength,
// tanpa lantai 4 yang membuat kode web lebih panjang dari pilihan.
function genCode(len, charset) {
  return generateVoucherCode(len, charset);
}

function voucherBatchWorkerOptions(opts = {}) {
  // Worker bersama web+API: duplikat MikroTik diregenerasi,
  // resume hanya voucher pending, batch yatim ditutup jujur.
  // Batch tercatat di router PPPoE/belum teridentifikasi tanpa
  // konfirmasi ditolak worker apa adanya (resolveRouterId melempar
  // penjaga), TIDAK diam-diam dipindah ke Voucher utama. Legacy
  // tanpa router hanya diarahkan Voucher utama oleh worker bila
  // belum ada voucher jadi.
  return {
    db, logger, includeFailed: !!opts.includeFailed,
    addHotspotUser: async (userData, routerId) => {
      try { return await mikrotikService.addHotspotUser(userData, routerId, { staleSchedulerCleaned: true }); }
      catch (e) {
        // Audit34 S24: batch uncertain masuk Money Review.
        if (/timeout|uncertain|ECONNRESET|socket/i.test(String(e.message || e))) {
          try { require('../services/moneyAudit34Service').queueUncertainVoucher(db, {
            source: 'batch', code: userData && userData.name, routerId,
            profileName: userData && userData.profile, detail: e.message }); } catch (_) {}
        }
        throw e;
      }
    },
    findHotspotUser: (code, routerId) =>
      mikrotikService.getHotspotUserByName(code, routerId),
    cleanStaleScheduler: (code, routerId) =>
      mikrotikService.cleanStaleVoucherScheduler(code, routerId),
    resolveRouterId: (batch) =>
      mikrotikService.lockedVoucherRouterId(batch.router_id ?? null),
  };
}
async function createVoucherBatchAsync(batchId, opts = {}) {
  const out = await voucherBatchWorker.processVoucherBatch({
    ...voucherBatchWorkerOptions(opts), batchId,
  });
  if (out && out.ok === false && out.message) {
    logger.warn('[VoucherBatch] Batch ' + batchId + ' ditolak: ' + out.message);
  }
  try { require('../utils/voucherSourceSummary').reopenSettledBatchReceivable(db, batchId); } catch (_) {}
  return out;
}
function resumeCreatingVoucherBatches() {
  voucherBatchWorker.resumeCreatingVoucherBatches(
    voucherBatchWorkerOptions()
  ).catch(e => logger.warn('[VoucherBatch] Resume gagal: ' +
    (e && e.message ? e.message : e)));
}

// Global locals middleware
router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.sidebarSections = sidebarMenuSvc.getSidebarSections(req.session);
  res.locals.sidebarBottomNavItems = sidebarMenuSvc.getBottomNavItems(req.session);
  res.locals.assetVersion = sidebarMenuSvc.getAssetVersion();
  res.locals.settings = getSettings();
  // Audit35 integrasi: banner maintenance global sidebar.
  // Hanya sesi admin/kasir; publik/login tidak menerima data ini.
  const _maint35 = (req.session?.isAdmin || req.session?.isCashier)
    ? require('../services/moneyAudit35Service').publicMaintenanceState(db)
    : { active: false };
  res.locals.maintenance = _maint35;
  res.locals.moneyMaintenance = _maint35;
  res.locals.company = company();
  res.locals.formatDateLocal = formatDateLocal;
  res.locals.formatDateWib = formatDateWib;
  res.locals.formatTimeLocal = formatTimeLocal;
  res.locals.parseDateInTimezone = parseDateInTimezone;
  res.locals.formatAttendanceDuration = formatAttendanceDuration;
  res.locals.getNowLocal = getNowLocal;
  res.locals.getCurrentTimeInfo = getCurrentTimeInfo;
  next();
});

let loginRateLimiter = (req, res, next) => next();
try {
  const rlMod = require('../middleware/rateLimiter');
  if (rlMod && typeof rlMod.loginRateLimiter === 'function') {
    loginRateLimiter = rlMod.loginRateLimiter;
  }
} catch (e) {}

// ─── AUTH ROUTES ───────────────────────────────────────────────────────────
router.get('/login', (req, res) => {
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  if (req.session?.isAdmin || req.session?.isCashier) return res.redirect('/admin');
  res.render('admin/login', { title: 'Admin Login', company: company(), error: null });
});

router.post('/login', loginRateLimiter, express.urlencoded({ extended: true }), async (req, res) => {
  const ip = req.ip || req.connection?.remoteAddress || '127.0.0.1';
  if (securityWatchdog.isIpBlocked(ip)) {
    return res.render('admin/login', { 
      title: 'Admin Login', 
      company: company(), 
      error: 'Akses login diblokir sementara karena terdeteksi percobaan login berulang kali. Silakan hubungi administrator atau coba lagi nanti.' 
    });
  }

  const { username, password } = req.body;
  const configuredAdminPassword = String(getSetting('admin_password', '') || '');
  const adminUserOk = moneyPolicy.timingSafeStringEqual(
    String(username || ''), String(getSetting('admin_username', 'admin') || 'admin'));
  const adminPassCheck = configuredAdminPassword
    ? moneyPolicy.verifyPasswordStored(configuredAdminPassword, String(password || ''))
    : { ok: false, needsMigration: false };
  if (configuredAdminPassword && adminUserOk && adminPassCheck.ok) {
    // Legacy plain tetap bisa login sekali, lalu langsung ter-hash.
    if (adminPassCheck.needsMigration) {
      try { saveSettings({ admin_password: moneyPolicy.hashPasswordScrypt(String(password)) }); } catch (_) {}
    }
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin', username, ip, success: true });
    logAdminActivity(req, 'LOGIN', 'admin_login', username, { message: 'Login admin berhasil' });
    await regenerateSession(req);
    // Admin/kasir identitas alternatif portal yang sama: login satu
    // mengganti yang lain, peran portal lain tidak disentuh.
    clearRoleKeys(req.session, ['cashier']);
    req.session.isAdmin = true;
    req.session.adminUser = username;
    stampSessionCredential(req.session, 'admin');
    return res.redirect('/admin');
  }

  // Check Cashier (perbandingan timing-safe di JS, bukan password=? SQL)
  const cashierRow = db.prepare(
    `SELECT * FROM cashiers WHERE username = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}` /* Audit45 #2 */).get(String(username || ''));
  const cashier = (cashierRow && moneyPolicy.timingSafeStringEqual(
    String(password || ''), String(cashierRow.password || ''))) ? cashierRow : null;
  if (cashier) {
    await securityWatchdog.recordAppLoginAttempt({ type: 'cashier', username, ip, success: true });
    await regenerateSession(req);
    clearRoleKeys(req.session, ['admin']);
    req.session.isCashier = true;
    req.session.cashierId = cashier.id;
    req.session.cashierName = cashier.name;
    req.session.cashierUsername = cashier.username;
    stampSessionCredential(req.session, 'cashier', cashier.id);
    return res.redirect('/admin');
  }

  await securityWatchdog.recordAppLoginAttempt({ 
    type: 'admin', 
    username: username || '', 
    ip, 
    success: false, 
    userAgent: req.get('user-agent') 
  });

  res.render('admin/login', { title: 'Admin Login', company: company(), error: 'Username atau password salah' });
});

// Logout hanya kunci admin/kasir; sesi cookie bersama dihancurkan
// hanya bila tidak ada peran lain (seller/kolektor/teknisi/pelanggan).
// POST saja (audit putaran 24): GET logout bisa ditembak lintas
// situs (<img src>) untuk memaksa keluar; form POST se-origin
// dilindungi CSRF Origin/Referer global di app-customer.js.
router.post('/logout', (req, res) => logoutRoles(req, res, ['admin', 'cashier'], '/admin/login'));

// ─── OLT MANAGEMENT ────────────────────────────────────────────────────────
router.get('/olts', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  // Halaman restrictToAdmin: community/password OLT tampil penuh
  // khusus admin login (Imam 2026-12-22). Form edit kosong tetap
  // berarti tidak diubah di server.
  const olts = oltSvc.getAllOlts().map((o) => ({
    id: o.id, name: o.name, host: o.host, snmp_port: o.snmp_port,
    brand: o.brand, description: o.description || '', is_active: o.is_active,
    web_user: o.web_user || '', telnet_port: o.telnet_port,
    api_base_url: o.api_base_url || '',
    snmp_community: o.snmp_community || '',
    web_password: o.web_password || '',
    enable_password: o.enable_password || '',
    has_snmp_community: Boolean(o.snmp_community),
    has_web_password: Boolean(o.web_password),
    has_enable_password: Boolean(o.enable_password)
  }));
  
  res.render('admin/olts', { 
    title: 'Manajemen OLT', 
    company: company(), 
    activePage: 'olts', 
    olts, 
    msg: flashMsg(req) 
  });
});

router.get('/olts/all/stats', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    const stats = await oltSvc.getAllOltsStats(req.query.full === 'true', { forceRefresh: req.query.refresh === '1' });
    res.json(stats);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/olts/:id/stats', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    const stats = await oltSvc.getOltStats(req.params.id, req.query.full === 'true', { forceRefresh: req.query.refresh === '1' });
    res.json(stats);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/test-connection', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.json(), async (req, res) => {
  try {
    const payload = { ...(req.body || {}) };
    // Edit OLT: field rahasia kosong berarti pakai yang tersimpan di
    // server, bukan default public/admin dan bukan dikirim ke browser.
    if (payload.id) {
      const stored = oltSvc.getOltById(payload.id);
      if (stored) {
        if (!payload.snmp_community) payload.snmp_community = stored.snmp_community;
        if (!payload.web_password) payload.web_password = stored.web_password;
        if (!payload.enable_password) payload.enable_password = stored.enable_password;
        if (!payload.web_user) payload.web_user = stored.web_user;
      }
    }
    const result = await oltSvc.testOltConnection(payload);
    res.json(result);
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/olts/:id/test-connection', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    const olt = oltSvc.getOltById(req.params.id);
    if (!olt) return res.status(404).json({ success: false, message: 'OLT tidak ditemukan' });
    const result = await oltSvc.testOltConnection(olt);
    res.json(result);
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/olts/:id/onu/:index/reboot', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    await oltSvc.rebootOnu(req.params.id, req.params.index);
    res.json({ success: true, message: 'Perintah reboot berhasil dikirim.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/:id/onu/:index/rename', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { name } = req.body;
    if (!name) throw new Error('Nama tidak boleh kosong');
    await oltSvc.renameOnu(req.params.id, req.params.index, name);
    res.json({ success: true, message: 'Nama ONU berhasil diubah.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/:id/onu/authorize', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const output = await oltSvc.authorizeOnu(req.params.id, req.body);
    res.json({ success: true, message: 'Otorisasi berhasil.', output });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/:id/onu/configure-wan', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { method, sn } = req.body;
    let output;
    if (method === 'tr069') {
      output = await oltSvc.configureWanViaAcs(sn, req.body);
    } else {
      output = await oltSvc.configureOnuWan(req.params.id, req.body);
    }
    res.json({ success: true, message: 'Konfigurasi WAN berhasil.', output });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    oltSvc.createOlt(req.body);
    req.session._msg = { type: 'success', text: 'OLT berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/olts');
});

router.post('/olts/:id/update', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    oltSvc.updateOlt(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'OLT berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/olts');
});

router.post('/olts/:id/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), (req, res) => {
  try {
    oltSvc.deleteOlt(req.params.id);
    req.session._msg = { type: 'success', text: 'OLT berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/olts');
});

function topologySlack(){return {slackPercent:Number(getSetting('topology_slack_percent',10)),slackMeters:Number(getSetting('topology_slack_meters',20))};}
async function onuDistanceRows(){
  try{
    const stats=await Promise.race([oltSvc.getAllOltsStats(true),new Promise(r=>setTimeout(()=>r([]),3000))]);
    const list=Array.isArray(stats)?stats:(stats&&stats.onus)||[];
    return list;
  }catch(_){return [];}
}
// ─── ODP & MAP MANAGEMENT ───────────────────────────────────────────────────
router.get('/map', requireAdminSession, requireSidebarMenuAccess('map'), async (req, res) => {
  // Panel topologi sama persis dengan AP Voucher: AP diambil dari ringkasan
  // NOC yang sama (secret tidak diinput Billing = AP voucheran).
  let apSummary = { available: false, items: [] };
  let apStatusAt = null;
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    apSummary = (data.clients && data.clients.apVoucher) || apSummary;
    apStatusAt = data.timestamp || null;
    var presence = data.clients && data.clients.customerPresence;
  } catch (e) { logger.error('[MapTopology] ' + e.message); }
  const onuRows = await onuDistanceRows();
  const customers = topologySvc.matchOnuDistances(withoutPassword(customerSvc.getAllCustomers()), onuRows)
    .map(c => ({ ...c,
      pppoeOnline: presence && presence.available
        ? (presence.onlineUsernames || []).includes(String(c.pppoe_username || '').trim().toLowerCase())
        : null,
      pppoeStatusAt: presence ? presence.at : null }));
  const odps = odpSvc.getAllOdps();
  try { require('../services/apVoucherService').attachOutageHistory(apSummary); } catch (_) {}
  const apItems = (apSummary.items || []).map(i => ({ profileId:i.profileId, name:i.displayName||i.locationName||i.secretName,
    secret:i.secretName, status:i.status, hasActiveSession:Boolean(i.hasActiveSession),
    lat:i.latitude, lng:i.longitude, seller:i.sellerName, sellerActive:i.sellerActive,
    mode:i.apModeLabel, ssidPppoe:i.ssidPppoe, ssidVoucher:i.ssidVoucher, vlanPppoe:i.vlanPppoe,
    vlanVoucher:i.vlanVoucher, odpId:i.odpId, odpName:i.odpName,
    address:i.address || null, uptime:i.uptime || null,
    voucherUsersOnline:(i.voucherUsersOnline === undefined ? null : i.voucherUsersOnline),
    voucherUsersNote:i.voucherUsersNote || '',
    offlineDuration:i.offlineDuration || null, offlineSinceTs:i.offlineSinceTs || null,
    lastSeenTs:i.lastSeenTs || null, outageHistory:i.outageHistory || [],
    trafficLabel: (() => { const tr=i.traffic;
      if (!tr || tr.downloadBps == null || tr.uploadBps == null) return null;
      const fmt=b=>{ const n=Number(b)||0; return n>=1e6 ? (n/1e6).toFixed(2).replace('.',',')+' Mbps' : n>0 ? Math.max(1,Math.round(n/1000))+' Kbps' : '0 Mbps'; };
      return '↓ ' + fmt(tr.downloadBps) + ' / ↑ ' + fmt(tr.uploadBps); })() }));
  res.render('admin/map', {
    title: 'Peta PPPoE',
    company: company(),
    activePage: 'map',
    customers,
    odps,
    apItems,
    apStatusAt,
    topology: topologySvc.buildLinks({odps,
      aps: topologySvc.matchOnuDistances((apSummary.items||[]).map(i=>({id:i.profileId||('secret:'+i.secretName),location_name:i.locationName,display_name:i.displayName,secret_name:i.secretName,latitude:i.latitude,longitude:i.longitude,odp_id:i.odpId,ap_mode:i.apMode,cable_path:i.cablePath,status:i.status})),onuRows),
      customers, ...topologySlack()}),
    olts: oltSvc.getAllOlts().map(o => ({ id:o.id, name:o.name })),
    msg: flashMsg(req),
    settings: { office_lat: getSetting('office_lat', ''), office_lng: getSetting('office_lng', '') }
  });
});

router.get('/api/customers/live-sessions', requireAdminSession, async (req, res) => {
  try {
    const force = req.query.force === '1' || req.query.force === 'true';
    const activeMap = await mikrotikService.getAllActiveSessionsMap(force);
    const sessionsObj = {};
    for (const [uname, session] of activeMap.entries()) {
      sessionsObj[uname] = session;
    }
    return res.json({ ok: true, sessions: sessionsObj,
      stale: Boolean(activeMap.stale),
      expired: Boolean(activeMap.expired),
      ageMs: activeMap.ageMs ?? null,
      fetchedAt: activeMap.fetchedAt ?? null });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/api/customers/:id/pppoe-traffic', requireAdminSession, async (req, res) => {
  const customerId = Number(req.params.id);
  if (!customerId) return res.status(400).json({ ok: false, error: 'invalid_customer' });

  const customer = customerSvc.getCustomerById(customerId);
  if (!customer) return res.status(404).json({ ok: false, error: 'not_found' });

  const routerId = customer.router_id ? Number(customer.router_id) : null;
  const username = String(customer.pppoe_username || '').trim();

  if (!routerId || !username) {
    return res.json({ ok: true, available: false, online: false, username: username || null, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
  }

  const now = Date.now();
  prunePppoeTrafficSamples(now);

  let conn = null;
  try {
    conn = await mikrotikService.getConnection(routerId);
    const sessions = await conn.client.menu('/ppp/active').where('name', username).get();
    if (!sessions || sessions.length === 0) {
      return res.json({ ok: true, available: true, online: false, username, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
    }

    const s = sessions[0];
    let iface = strField(s, ['interface', 'interface-name', 'interfaceName', 'ifname', 'if-name', 'pppInterface']) || null;
    const baseSessionId = strField(s, ['.id', 'id', 'sessionId', 'session-id']) || `${username}`;
    const bytesIn = numField(s, ['bytesIn', 'bytes-in', 'bytes_in']);
    const bytesOut = numField(s, ['bytesOut', 'bytes-out', 'bytes_out']);
    const uptime = strField(s, ['uptime']) || null;

    if (!iface) {
      try {
        const pppoeSrvMenu = conn.client.menu('/interface/pppoe-server');
        let pppoeRows = [];
        try {
          pppoeRows = await pppoeSrvMenu.where('user', username).get();
        } catch {
          pppoeRows = await pppoeSrvMenu.get();
        }
        const hit = (Array.isArray(pppoeRows) ? pppoeRows : []).find(r => String(r.user || r['user'] || '').trim() === username);
        const ifaceName = strField(hit, ['name']);
        if (ifaceName) iface = ifaceName;
      } catch {}
    }

    const sessionId = `${baseSessionId}${iface ? `|${iface}` : ''}`;

    const key = `${routerId || 'default'}:${username}`;
    const prev = pppoeTrafficSamples.get(key);
    let rxBytes = bytesIn;
    let txBytes = bytesOut;
    let source = 'ppp-active';

    if (iface) {
      const ifMenu = conn.client.menu('/interface');
      if (ifMenu) {
        try {
          const mtRaw = await invokeRouterOsMenuCommand(ifMenu, 'monitor-traffic', { interface: iface, once: '' });
          const mt = Array.isArray(mtRaw) ? mtRaw[0] : mtRaw;
          const rxBps = numField(mt, ['rxBitsPerSecond', 'rx-bits-per-second', 'rx-bits-per-second']);
          const txBps = numField(mt, ['txBitsPerSecond', 'tx-bits-per-second', 'tx-bits-per-second']);
          if (rxBps || txBps) {
            return res.json({
              ok: true,
              available: true,
              online: true,
              username,
              iface,
              source: 'monitor-traffic',
              uptime,
              rxMbps: (Number(rxBps) || 0) / 1e6,
              txMbps: (Number(txBps) || 0) / 1e6,
              downloadMbps: (Number(txBps) || 0) / 1e6,
              uploadMbps: (Number(rxBps) || 0) / 1e6
            });
          }
        } catch {}
      }
    }

    if (iface) {
      try {
        const ifRows = await conn.client.menu('/interface').where('name', iface).get();
        if (ifRows && ifRows.length > 0) {
          const row = ifRows[0];
          const ifRx = numField(row, ['rxByte', 'rx-byte', 'rx-bytes', 'rxBytes']);
          const ifTx = numField(row, ['txByte', 'tx-byte', 'tx-bytes', 'txBytes']);
          if (ifRx || ifTx) {
            rxBytes = ifRx;
            txBytes = ifTx;
            source = 'interface';
          }
        }
      } catch {}
    }

    pppoeTrafficSamples.set(key, { t: now, sessionId, rxBytes, txBytes, source });

    if (!prev || prev.sessionId !== sessionId || !prev.t) {
      return res.json({
        ok: true,
        available: true,
        online: true,
        warmup: true,
        username,
        iface,
        source,
        uptime,
        rxMbps: 0,
        txMbps: 0
      });
    }

    const dtMs = Math.max(1, now - prev.t);
    const dIn = rxBytes - numField(prev, ['rxBytes']);
    const dOut = txBytes - numField(prev, ['txBytes']);
    if (dIn < 0 || dOut < 0) {
      return res.json({
        ok: true,
        available: true,
        online: true,
        warmup: true,
        username,
        iface,
        source,
        uptime,
        rxMbps: 0,
        txMbps: 0
      });
    }

    const rxMbps = (dIn * 8) / (dtMs / 1000) / 1e6;
    const txMbps = (dOut * 8) / (dtMs / 1000) / 1e6;

    return res.json({
      ok: true,
      available: true,
      online: true,
      username,
      iface,
      source,
      uptime,
      rxMbps: Number.isFinite(rxMbps) ? rxMbps : null,
      txMbps: Number.isFinite(txMbps) ? txMbps : null,
      downloadMbps: Number.isFinite(txMbps) ? txMbps : null,
      uploadMbps: Number.isFinite(rxMbps) ? rxMbps : null
    });
  } catch (e) {
    return res.json({ ok: false, error: e.message || 'failed' });
  } finally {
    if (conn && conn.api) conn.api.close();
  }
});

router.post('/api/customers/:id/cable-path', requireAdminSession, (req, res) => {
  try {
    const id = Number(req.params.id);
    const { path } = req.body;
    if (!id) throw new Error('ID pelanggan tidak valid');
    customerSvc.updateCustomerCablePath(id, path);
    res.json({ ok: true });
  } catch (e) {
    console.error('[API] Save Cable Path Error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

function odpReturnTo(req) {
  return req.body && req.body.return_to === '/admin/ap-voucher' ? '/admin/ap-voucher' : '/admin/map';
}
router.post('/odps', requireAdminSession, restrictToAdmin, verifiedAdminImage(odpUpload.single('photo'), ['.jpg', '.png', '.webp'], (req) => odpReturnTo(req), 'Foto ODP'), (req, res) => {
  try {
    odpSvc.createOdp({ ...req.body, photo_path: req.file ? '/uploads/odp/' + req.file.filename : '' });
    req.session._msg = { type: 'success', text: 'ODP berhasil ditambahkan.' };
  } catch (e) {
    removeUploadedFile(req); // jangan tinggalkan foto yatim
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect(odpReturnTo(req));
});

router.post('/odps/:id/update', requireAdminSession, restrictToAdmin, verifiedAdminImage(odpUpload.single('photo'), ['.jpg', '.png', '.webp'], (req) => odpReturnTo(req), 'Foto ODP'), (req, res) => {
  try {
    odpSvc.updateOdp(req.params.id, { ...req.body, photo_path: req.file ? '/uploads/odp/' + req.file.filename : '' });
    req.session._msg = { type: 'success', text: 'ODP berhasil diperbarui.' };
  } catch (e) {
    removeUploadedFile(req); // jangan tinggalkan foto yatim
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect(odpReturnTo(req));
});

router.post('/odps/:id/delete', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    odpSvc.deleteOdp(req.params.id);
    req.session._msg = { type: 'success', text: 'ODP berhasil dihapus.' };
  } catch (e) {
    removeUploadedFile(req); // jangan tinggalkan foto yatim
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect(odpReturnTo(req));
});

// --- TECHNICIAN MANAGEMENT ---
router.get('/technicians', requireAdminSession, requireSidebarMenuAccess('technicians'), restrictToAdmin, (req, res) => {
  const technicians = withAdminPasswordDisplay(adminSvc.getAllTechnicians(), req);
  const masterAreas = areaSvc.getAllAreas();
  res.render('admin/technicians', { title: 'Manajemen Teknisi', company: company(), activePage: 'technicians', technicians, masterAreas, msg: flashMsg(req) });
});

// Riwayat rute teknisi per hari (khusus admin utama, kasir tidak bisa).
router.get('/technicians/route-history', requireAdminSession, requireSidebarMenuAccess('technicians'), restrictToAdmin, (req, res) => {
  try {
    const date = techRouteHistory.validDateText(req.query.date) || techRouteHistory.todayWib();
    const summaries = techRouteHistory.listDailySummaries(db, { date });
    let selectedTechId = Number(req.query.technicianId || 0) || null;
    if (!selectedTechId || !summaries.some(s => Number(s.technician_id) === selectedTechId)) {
      const withRoute = summaries.find(s => s.summary.point_count > 0);
      selectedTechId = withRoute ? withRoute.technician_id
        : (summaries.length ? summaries[0].technician_id : null);
    }
    const route = selectedTechId
      ? techRouteHistory.getDailyRoute(db, { technicianId: selectedTechId, date })
      : null;
    res.render('admin/tech_route_history', {
      title: 'Riwayat Rute Teknisi', company: company(), activePage: 'technicians',
      date, summaries, selectedTechId, route, msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat riwayat rute: ' + e.message };
    res.redirect('/admin/technicians');
  }
});
// Endpoint data panel GPS: fetch halaman Teknisi meminta JSON
// eksplisit. Navigasi manusia (klik notifikasi lama/bookmark) tidak
// boleh mendarat di JSON mentah: arahkan ke halaman Teknisi yang rapi.
function wantsHtmlPage(req) {
  const accept = String(req.headers.accept || '');
  return accept.includes('text/html') && !accept.includes('application/json');
}
router.get('/technicians/live-locations', requireAdminSession, restrictToAdmin, (req, res) => {
  res.set('Vary', 'Accept');
  res.set('Cache-Control', 'no-store');
  if (wantsHtmlPage(req)) return res.redirect('/admin/technicians');
  try {
    res.json({ success: true, data: techLocations.listLiveDisplay(), generated_at: new Date().toISOString() });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
router.get('/technicians/:id/route', requireAdminSession, restrictToAdmin, (req, res) => {
  res.set('Vary', 'Accept');
  res.set('Cache-Control', 'no-store');
  if (wantsHtmlPage(req)) {
    const id = Number(req.params.id);
    return res.redirect(Number.isInteger(id) && id > 0
      ? `/admin/technicians/route-history?technicianId=${id}`
      : '/admin/technicians');
  }
  try {
    res.json({ success: true, data: techLocations.routeFor(req.params.id) });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

router.post('/technicians', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.createTechnician(req.body);
    req.session._msg = { type: 'success', text: 'Teknisi berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/technicians');
});

router.post('/technicians/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const id42 = strictId42(req.params.id, 'ID teknisi');
    const { prev: prev42, changes: changes42 } =
      personMoneyChanges42(req, 'technicians', id42, ['is_active']);
    guardMoneyChange42(req, 'status aktif teknisi', changes42);
    tx42(() => {
      adminSvc.updateTechnician(id42, req.body);
      if (Object.keys(changes42).length) auditMoney42(req,
        'PERSON_MONEY_FIELDS_CHANGE', 'technician', id42,
        { name: prev42.name || '', username: prev42.username || '', changes: changes42 });
    });
    req.session._msg = { type: 'success', text: 'Data teknisi diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/technicians');
});

router.post('/technicians/:id/delete', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const out42 = softDeletePerson42(req, { table: 'technicians',
      id: req.params.id, label: 'teknisi', entityType: 'technician',
      deactivate: (id) => adminSvc.deactivateTechnician(id) });
    req.session._msg = { type: 'success', text: out42.alreadyInactive
      ? 'Teknisi sudah nonaktif; riwayat tetap utuh.'
      : 'Teknisi dinonaktifkan; riwayat tetap utuh.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/technicians');
});

// --- CASHIER MANAGEMENT ---
router.get('/cashiers', requireAdminSession, requireSidebarMenuAccess('cashiers'), restrictToAdmin, (req, res) => {
  const cashiers = withAdminPasswordDisplay(adminSvc.getAllCashiers(), req);
  res.render('admin/cashiers', { title: 'Manajemen Kasir', company: company(), activePage: 'cashiers', cashiers, msg: flashMsg(req) });
});

router.post('/cashiers', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.createCashier(req.body);
    req.session._msg = { type: 'success', text: 'Kasir berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/cashiers');
});

router.post('/cashiers/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const id42 = strictId42(req.params.id, 'ID kasir');
    const { prev: prev42, changes: changes42 } =
      personMoneyChanges42(req, 'cashiers', id42, ['is_active']);
    guardMoneyChange42(req, 'status aktif kasir', changes42);
    tx42(() => {
      adminSvc.updateCashier(id42, req.body);
      if (Object.keys(changes42).length) auditMoney42(req,
        'PERSON_MONEY_FIELDS_CHANGE', 'cashier', id42,
        { name: prev42.name || '', username: prev42.username || '', changes: changes42 });
    });
    req.session._msg = { type: 'success', text: 'Data kasir diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/cashiers');
});

router.post('/cashiers/:id/delete', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const out42 = softDeletePerson42(req, { table: 'cashiers',
      id: req.params.id, label: 'kasir', entityType: 'cashier',
      deactivate: (id) => adminSvc.deactivateCashier(id) });
    req.session._msg = { type: 'success', text: out42.alreadyInactive
      ? 'Kasir sudah nonaktif; riwayat tetap utuh.'
      : 'Kasir dinonaktifkan; riwayat tetap utuh.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/cashiers');
});

// --- COLLECTOR MANAGEMENT ---
router.get('/collectors', requireAdminSession, requireSidebarMenuAccess('collectors'), restrictToAdmin, (req, res) => {
  const collectors = withAdminPasswordDisplay(adminSvc.getAllCollectors(), req);
  const masterAreas = areaSvc.getAllAreas();
  res.render('admin/collectors', { title: 'Manajemen Kolektor', company: company(), activePage: 'collectors', collectors, masterAreas, msg: flashMsg(req) });
});

router.post('/collectors', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.createCollector(req.body);
    req.session._msg = { type: 'success', text: 'Kolektor berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/collectors');
});

router.post('/collectors/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const id42 = strictId42(req.params.id, 'ID kolektor');
    const { prev: prev42, changes: changes42 } = personMoneyChanges42(
      req, 'collectors', id42, ['is_active', 'auto_approve']);
    guardMoneyChange42(req, 'status/auto-approve kolektor', changes42);
    tx42(() => {
      adminSvc.updateCollector(id42, req.body);
      if (Object.keys(changes42).length) auditMoney42(req,
        'PERSON_MONEY_FIELDS_CHANGE', 'collector', id42,
        { name: prev42.name || '', username: prev42.username || '', changes: changes42 });
    });
    req.session._msg = { type: 'success', text: 'Data kolektor diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/collectors');
});

router.post('/collectors/:id/delete', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const out42 = softDeletePerson42(req, { table: 'collectors',
      id: req.params.id, label: 'kolektor', entityType: 'collector',
      deactivate: (id) => adminSvc.deactivateCollector(id) });
    req.session._msg = { type: 'success', text: out42.alreadyInactive
      ? 'Kolektor sudah nonaktif; riwayat pembayaran kolektor tetap utuh.'
      : 'Kolektor dinonaktifkan; riwayat pembayaran kolektor tetap utuh.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/collectors');
});

// --- AREA MANAGEMENT ---
router.get('/areas', requireAdminSession, requireSidebarMenuAccess('areas'), (req, res) => {
  const areas = areaSvc.getAllAreas();
  const areaSummary = areaSvc.getAreaReconciliation ? areaSvc.getAreaReconciliation() : null;
  res.render('admin/areas', { title: 'Manajemen Area', company: company(), activePage: 'areas', areas, areaSummary, msg: flashMsg(req) });
});

router.post('/areas', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    areaSvc.createArea(req.body);
    req.session._msg = { type: 'success', text: 'Area berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/areas');
});

router.post('/areas/:id/update', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    areaSvc.updateArea(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data area berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/areas');
});

router.post('/areas/:id/delete', requireAdminSession, (req, res) => {
  try {
    areaSvc.deleteArea(req.params.id);
    req.session._msg = { type: 'success', text: 'Area berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/areas');
});


// --- AP VOUCHER ---
// Aturan Imam: secret PPPoE tidak diinput Billing = AP voucheran.
// Menu khusus admin; nominal penjualan seller tidak tampil ke kasir/teknisi.
router.get('/ap-voucher', requireAdminSession, requireSidebarMenuAccess('ap_voucher'), restrictToAdmin, async (req, res) => {
  const apVoucherService = require('../services/apVoucherService');
  let summary = { available: false, items: [] };
  let categories = {};
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    summary = (data.clients && data.clients.apVoucher) || summary;
    categories = (data.clients && data.clients.categories) || {};
  } catch (e) {
    logger.error('[APVoucher] ' + e.message);
  }
  try { apVoucherService.attachOutageHistory(summary); } catch (_) {}
  const onuRows = await onuDistanceRows();
  const allCustomers = topologySvc.matchOnuDistances(customerSvc.getAllCustomers(), onuRows);
  res.render('admin/ap_voucher', {
    title: 'Peta Voucher', company: company(), activePage: 'ap_voucher',
    summary, categories,
    apAreas: (() => { try { return areaSvc.getAllAreas(); } catch (_) { return []; } })(),
    apTechnicians: apVoucherService.techniciansForTask(),
    apStockItems: apVoucherService.stockItemsForTask(),
    apFocusSecret: String(req.query.ap || '').slice(0, 120),
    topology: topologySvc.buildLinks({odps: odpSvc.getAllOdps(), aps:topologySvc.matchOnuDistances((summary.items||[]).map(i=>({id:i.profileId||('secret:'+i.secretName),location_name:i.locationName,secret_name:i.secretName,latitude:i.latitude,longitude:i.longitude,odp_id:i.odpId,ap_mode:i.apMode,cable_path:i.cablePath,status:i.status})),onuRows), customers: allCustomers, ...topologySlack()}), sellers: apVoucherService.sellers(), odps: odpSvc.getAllOdps(), mapCustomers: allCustomers.map(c=>({id:c.id,name:c.name,status:c.status,lat:c.lat,lng:c.lng,odpId:c.odp_id,odpName:c.odp_name,pppoeUsername:c.pppoe_username,rxPower:c.rx_power??c.rxPower??null,onuDistanceM:c.onu_distance_m??null})), olts: oltSvc.getAllOlts().map(o => ({ id:o.id, name:o.name })), msg: flashMsg(req)
  });
});
router.post('/ap-voucher/profile', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const apVoucherService = require('../services/apVoucherService');
    apVoucherService.saveProfile({
      routerKey: req.body.router_key, secretName: req.body.secret_name,
      locationName: req.body.location_name, sellerAgentId: req.body.seller_agent_id,
      latitude: req.body.latitude, longitude: req.body.longitude, notes: req.body.notes,
      apMode: req.body.ap_mode, ssidPppoe: req.body.ssid_pppoe,
      ssidVoucher: req.body.ssid_voucher, vlanPppoe: req.body.vlan_pppoe,
      vlanVoucher: req.body.vlan_voucher, odpId: req.body.odp_id,
      area: req.body.area, odpPort: req.body.odp_port,
      unused: req.body.is_unused === '1' || req.body.is_unused === 'on'
    });
    req.session._msg = { type: 'success', text: 'AP voucher berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menyimpan AP: ' + e.message };
  }
  res.redirect('/admin/ap-voucher');
});
// Lingkup 3 v194: foto lokasi AP (web admin; peta APK memblokir
// multipart dengan pesan jelas, sama foto ODP).
router.post('/ap-voucher/photo', requireAdminSession, restrictToAdmin,
  verifiedAdminImage(apUpload.single('photo'), ['.jpg', '.png', '.webp'],
    () => '/admin/ap-voucher', 'Foto lokasi AP'), (req, res) => {
  try {
    if (!req.file) throw new Error('Pilih foto lokasi AP dulu.');
    require('../services/apVoucherService').saveProfile({
      routerKey: req.body.router_key, secretName: req.body.secret_name,
      photoPath: '/uploads/ap/' + req.file.filename
    });
    req.session._msg = { type: 'success', text: 'Foto lokasi AP berhasil disimpan.' };
  } catch (e) {
    removeUploadedFile(req);
    req.session._msg = { type: 'error', text: 'Gagal menyimpan foto AP: ' + e.message };
  }
  res.redirect('/admin/ap-voucher');
});
// Jadikan Pelanggan: konfirmasi wajib, secret dobel ditolak,
// MikroTik/pembayaran tidak disentuh (lihat service).
router.post('/ap-voucher/convert', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const out = require('../services/apVoucherService').convertToCustomer({
      routerKey: req.body.router_key, secretName: req.body.secret_name,
      name: req.body.name, phone: req.body.phone, address: req.body.address,
      area: req.body.area, confirmed: req.body.confirm_convert === '1'
    });
    req.session._msg = { type: 'success', text: 'AP ' + out.secretName + ' sekarang pelanggan ' + out.name + ' (#' + out.customerId + '). Atur paket/tagihan di menu Pelanggan.' };
    return res.redirect('/admin/customers');
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menjadikan pelanggan: ' + e.message };
    return res.redirect('/admin/ap-voucher');
  }
});
// Buat Tugas dari AP: masuk Tugas Teknisi, rencana stok gudang
// divalidasi; pemakaian nyata dicatat laporan stok tugas.
router.post('/ap-voucher/task', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const out = require('../services/apVoucherService').createTaskFromAp({
      routerKey: req.body.router_key, secretName: req.body.secret_name,
      technicianId: req.body.technician_id, kind: req.body.kind,
      subject: req.body.subject, message: req.body.message,
      stockItemId: req.body.stock_item_id, stockQty: req.body.stock_qty,
      clientRequestId: req.body.client_request_id
    });
    req.session._msg = { type: 'success', text: 'Tugas AP dibuat (#' + out.taskId + '): ' + out.subject };
    return res.redirect('/admin/tech-tasks');
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membuat tugas AP: ' + e.message };
    return res.redirect('/admin/ap-voucher');
  }
});
// Label QR cetak: scan membuka data AP ini (login admin tetap
// wajib, QR hanya membawa tautan halaman + penanda AP).
router.get('/ap-voucher/label', requireAdminSession, restrictToAdmin, async (req, res) => {
  const secretName = String(req.query.secret || '').slice(0, 120);
  const apSvc = require('../services/apVoucherService');
  const profile = secretName ? apSvc.profileOf(req.query.router_key || '', secretName) : null;
  if (!secretName) return res.status(400).send('AP tidak dipilih.');
  const base = req.protocol + '://' + req.get('host');
  const target = base + '/admin/ap-voucher?ap=' + encodeURIComponent(secretName);
  let qr = '';
  try { qr = await QRCode.toDataURL(target, { width: 320, margin: 1 }); } catch (_) {}
  const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const label = (profile && profile.location_name) || 'Belum Diidentifikasi';
  res.type('html').send('<!doctype html><html lang="id"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Label AP ' + esc(label) + '</title><style>' +
    'body{font-family:sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}' +
    '.label{border:2px solid #111;border-radius:16px;padding:20px;text-align:center;max-width:360px}' +
    'img{width:260px;height:260px}h1{font-size:22px;margin:8px 0}p{margin:4px 0}' +
    '@media print{button{display:none}}</style></head><body><div class="label">' +
    '<p><b>Gobes Net — AP Voucher</b></p><h1>' + esc(label) + '</h1>' +
    (qr ? '<img alt="QR data AP" src="' + qr + '">' : '<p>QR belum bisa dibuat.</p>') +
    '<p>Akun PPPoE: ' + esc(secretName) + '</p>' +
    (profile && profile.area ? '<p>Wilayah: ' + esc(profile.area) + '</p>' : '') +
    (profile && profile.odp_name ? '<p>ODP: ' + esc(profile.odp_name) +
      (profile.odp_port ? ' port ' + esc(profile.odp_port) : '') + '</p>' : '') +
    '<p>Scan untuk membuka data AP (login admin).</p>' +
    '<p><small>Created by Cyber 004</small></p>' +
    '<button onclick="window.print()">Cetak Label</button>' +
    '</div></body></html>');
});
router.get('/api/ap-voucher/summary', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    try { require('../services/apVoucherService').attachOutageHistory(data.clients && data.clients.apVoucher); } catch (_) {}
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: {
      apVoucher: data.clients ? data.clients.apVoucher : null,
      categories: data.clients ? data.clients.categories : null,
      // Presence pelanggan yang sama persis dengan render awal Peta
      // PPPoE, agar auto-refresh peta tidak menebak online/offline
      // dari sumber lain. Belum terbaca = available false.
      customerPresence: data.clients ? (data.clients.customerPresence || null) : null,
      timestamp: data.timestamp || null,
      stale: Boolean(data.stale),
      ageMs: data.ageMs ?? null,
      staleLabel: data.staleLabel || null
    }});
  } catch (e) {
    res.status(500).json({ success: false, message: 'Data AP voucher belum terbaca.' });
  }
});

router.get('/ap-voucher/export.csv', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    const ap = (data.clients && data.clients.apVoucher) || { items: [] };
    const rows = [['jenis','nama','secret/status','seller','mode','ssid_pppoe','vlan_pppoe','ssid_voucher','vlan_voucher','odp','olt','pon','kapasitas','terpakai','sisa','latitude','longitude','induk_jenis','induk_id']];
    for (const o of odpSvc.getAllOdps()) rows.push([(o.node_kind==='odc'?'ODC':'ODP'),o.name,'','','','','','','','',o.olt_name||'',o.pon_port||'',o.port_capacity,o.used_count,o.remaining_ports,o.lat,o.lng,o.parent_type||'',o.parent_id||'']);
    for (const a of ap.items || []) rows.push(['AP',a.locationName||a.secretName,a.secretName+' / '+a.status,a.sellerName||'',a.apModeLabel,a.ssidPppoe||'',a.vlanPppoe||'',a.ssidVoucher||'',a.vlanVoucher||'',a.odpName||'','','','','','',a.latitude??'',a.longitude??'','odp',a.odpId||'']);
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="odp-ap-voucher.csv"');
    res.send('\ufeff' + rows.map(r=>r.map(csvCell).join(',')).join('\n'));
  } catch (e) { res.status(500).send('Ekspor belum bisa dibuat.'); }
});

// --- TOPOLOGI PETA: Server/MikroTik/OLT -> ODP -> AP/Pelanggan ---
// Edit hanya Admin utama. Teknisi melihat lewat peta teknisi (baca saja).
router.get('/api/topology', requireAdminSession, restrictToAdmin, (req,res)=>{
  try{ res.setHeader('Cache-Control','no-store'); res.json({success:true,data:topologySvc.buildLinks()}); }
  catch(e){ res.status(500).json({success:false,message:e.message}); }
});
router.post('/api/topology/node', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ res.json({success:true,data:topologySvc.saveNode(req.body||{})}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/node/:id/delete', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ topologySvc.deleteNode(Number(req.params.id)); res.json({success:true}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/connect', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ topologySvc.connect(req.body.child, req.body.parent||null, req.body.path); res.json({success:true,data:topologySvc.buildLinks()}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/path', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ res.json({success:true,data:{path:topologySvc.setPath(req.body.child,req.body.path||[])}}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/bulk-odp', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ const n=topologySvc.bulkConnectOdp(req.body.odpIds||[],req.body.parent||null); res.json({success:true,data:{count:n,topology:topologySvc.buildLinks()}}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/slack', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{
    const pct=Number(req.body.slackPercent), meters=Number(req.body.slackMeters);
    if(!Number.isFinite(pct)||pct<0||pct>100||!Number.isFinite(meters)||meters<0||meters>1000)throw new Error('Slack harus 0-100% dan 0-1000 meter.');
    saveSettings({topology_slack_percent:pct,topology_slack_meters:meters});
    res.json({success:true,data:{slackPercent:pct,slackMeters:meters}});
  }catch(e){res.status(400).json({success:false,message:e.message});}
});
router.post('/api/topology/undo', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ const r=topologySvc.undoLast(); res.json({success:true,data:{label:r.label,topology:topologySvc.buildLinks()}}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.get('/idempotency-uncertain', requireAdminSession, restrictToAdmin, (req, res) => {
  try { moneyIdemStore.pruneDone(); } catch (_) {}
  const rows = moneyIdemStore.listUncertain({ olderThanMs: 10 * 60 * 1000, limit: 100 });
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const body = rows.length ? rows.map(r => `<tr><td>${esc(r.scope_key)}</td><td>${esc(r.fingerprint)}</td><td>${esc(new Date(Number(r.created_at) || 0).toLocaleString('id-ID'))}</td><td>${esc(new Date(Number(r.updated_at) || 0).toLocaleString('id-ID'))}</td>
    <td><form method="POST" action="/admin/idempotency-uncertain/resolve">
      <input type="hidden" name="scopeKey" value="${esc(r.scope_key)}">
      <select name="action"><option value="release_no_effect">Lepas (terbukti tidak ada efek)</option><option value="complete">Selesai (hasil akhir terbukti)</option></select>
      <input name="proof" placeholder="Bukti/catatan wajib" required minlength="10" style="min-width:220px">
      <button type="submit">Selesaikan</button></form></td></tr>`).join('')
    : '<tr><td colspan="5">Tidak ada kunci uncertain tua. Aman.</td></tr>';
  res.type('html').send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Kunci Idempotency Uncertain</title><style>body{font-family:system-ui,sans-serif;margin:16px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:8px;vertical-align:top;word-break:break-word}</style></head>
    <body><h1>Kunci Idempotency Uncertain (&gt;10 menit)</h1>
    <p>Hanya selesaikan manual bila hasil akhirnya <b>terbukti</b> dari riwayat saldo/tagihan/voucher. Jangan menebak: lepas hanya bila terbukti tidak ada efek, selesai hanya bila efek terbukti sudah terjadi. Semua tindakan dicatat di audit log.</p>
    <p><a href="/admin">Kembali ke Dashboard</a></p>
    <table><tr><th>Kunci</th><th>Fingerprint</th><th>Dibuat</th><th>Diubah</th><th>Tindakan</th></tr>${body}</table></body></html>`);
});
router.post('/idempotency-uncertain/resolve', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const scopeKey = String(req.body.scopeKey || '').trim();
    const action = String(req.body.action || '').trim();
    const proof = String(req.body.proof || '').trim();
    if (!scopeKey || !['complete', 'release_no_effect'].includes(action) || proof.length < 10) {
      throw new Error('Kunci, tindakan, dan bukti minimal 10 karakter wajib diisi.');
    }
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'penyelesaian kunci idempotency uncertain');
    const actor = req.session.adminUser || 'Admin';
    const out = moneyIdemStore.resolveUncertain(scopeKey, {
      action, proof, actor,
      result: action === 'complete'
        ? { ok: true, manualResolved: true, note: proof } : undefined
    });
    if (!out || !out.ok) throw new Error((out && out.message) || 'Kunci tidak bisa diselesaikan (mungkin sudah berubah). Muat ulang.');
    logAdminActivity(req, 'IDEMPOTENCY_RESOLVE_UNCERTAIN', 'idempotency', actor,
      { scopeKey: scopeKey.slice(0, 200), action, proof: proof.slice(0, 300) });
    req.session._msg = { type: 'success', text: 'Kunci uncertain diselesaikan manual dan dicatat.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/idempotency-uncertain');
});

router.get('/collector-payments', requireAdminSession, requireSidebarMenuAccess('collector_payments'), (req, res) => {
  const status = String(req.query.status || 'pending').trim().toLowerCase() || 'pending';
  const rows = db.prepare(`
    SELECT r.*,
           col.name as collector_name, col.username as collector_username,
           i.period_month, i.period_year, i.amount as invoice_amount, i.status as invoice_status,
           c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.lat, c.lng
    FROM collector_payment_requests r
    JOIN collectors col ON col.id = r.collector_id
    JOIN invoices i ON i.id = r.invoice_id
    JOIN customers c ON c.id = r.customer_id
    WHERE LOWER(TRIM(COALESCE(r.status,''))) = ?
    ORDER BY r.id DESC
    LIMIT 500
  `).all(status);

  const totalRows = Number(db.prepare(
    "SELECT COUNT(*) AS c FROM collector_payment_requests WHERE LOWER(TRIM(COALESCE(status,''))) = ?").get(status)?.c || 0);
  res.render('admin/collector_payments', {
    title: 'Approval Pembayaran Kolektor',
    company: company(),
    activePage: 'collector_payments',
    status,
    rows,
    meta: moneyPolicy.paginationMeta(totalRows, rows.length),
    msg: flashMsg(req)
  });
});

router.post('/collector-payments/:id/approve', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const id = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0;
    if (!id) throw new Error('ID tidak valid');
    const decidedNote = String(req.body.decided_note || '').trim();
    const approver = resolvePaidByName(req, 'Admin');
    // Satu service atomik yang sama dengan API: klaim pending +
    // validasi invoice/customer/collector/nominal/status/wilayah +
    // markAsPaid. Gagal sebelum lunas = rollback, request kembali
    // pending dan bisa ditindak lagi; WA hanya dari hasil nyata.
    const result = billingSvc.approveCollectorPaymentRequest({
      requestId: id, actorRole: 'admin', actorName: approver, note: decidedNote
    });
    const inv = result.invoice;
    const customer = result.customer;
    let waSent = false;
    if (customer && customer.phone) {
      const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
      waSent = await sendPaymentSuccessWA(
        customer.phone,
        customer.name,
        `${inv.period_month}/${inv.period_year}`,
        Number(result.amount || 0).toLocaleString('id-ID'),
        result.collectorLabel,
        {
          customerId: customer.id,
          invoiceId: inv.id,
          username: customer.pppoe_username || customer.id,
          packageName: pkg?.name || customer.package_name || '-',
          paidAt: new Date()
        }
      );
    }
    const freshCustomer = customerSvc.getAllCustomers().find(c => Number(c.id) === Number(inv.customer_id));
    let actWarn42 = '';
    if (freshCustomer && ['suspended','isolated','isolir','terisolir'].includes(String(freshCustomer.status || '').trim().toLowerCase()) && freshCustomer.due_unpaid_count === 0) { // Audit44 #7
      actWarn42 = require('../utils/activateResult')
        .activateWarningText(await customerSvc.activateCustomer(inv.customer_id));
    }
    req.session._msg = { type: actWarn42 ? 'warning' : 'success',
      text: 'Request disetujui dan invoice dilunasi.' + actWarn42 +
        (customer && customer.phone
          ? (waSent ? ' WA lunas terkirim ke pelanggan.' : ' WA lunas belum terkirim ke pelanggan (pembayaran tetap lunas).')
          : ' Nomor WA pelanggan tidak ada.') };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + (e.message || String(e)) +
      (e.alreadyPaid ? ' Pengajuan tetap pending untuk ditolak/ditindak admin.' : '') };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/collector-payments/:id/reject', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    // Audit40 #4: tolak kolektor ditahan selama maintenance,
    // sama setujui kolektor; pengajuan tetap pending.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'tolak pembayaran kolektor');
    const id = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0;
    if (!id) throw new Error('ID tidak valid');
    const decidedNote = String(req.body.decided_note || '').trim();
    const row = db.prepare(`SELECT * FROM collector_payment_requests WHERE id=?`).get(id);
    if (!row) throw new Error('Request tidak ditemukan');
    if (String(row.status || '').trim().toLowerCase() !== 'pending') throw new Error('Request sudah diproses');
    const approver = resolvePaidByName(req, 'Admin');
    const claim = db.prepare(`
      UPDATE collector_payment_requests
      SET status='rejected', decided_by_role=?, decided_by_name=?, decided_note=?, decided_at=(NOW_LOCAL())
      WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
    `).run('admin', approver, decidedNote, id);
    if (!claim.changes) throw new Error('Request sudah diproses oleh orang lain. Muat ulang daftar.');
    try { require('../services/auditTrailService').logAuditTrail({
      action: 'COLLECTOR_PAYMENT_REJECT', entity_type: 'collector_payment',
      entity_id: String(id), actor_type: 'admin', actor_name: approver,
      details: { amount: row.amount, invoiceId: row.invoice_id,
        customerId: row.customer_id, collectorId: row.collector_id,
        reason: decidedNote } }); } catch (_) {}
    req.session._msg = { type: 'success', text: 'Request ditolak.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + (e.message || String(e)) };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});
// ─── CASHIER ATTENDANCE ──────────────────────────────────────────────────────
router.get('/cashiers/attendance', requireAdminSession, requireSidebarMenuAccess('cashier_attendance'), (req, res) => {
  try {
    const cashierId = req.session.cashierId || null;
    if (!cashierId || !req.session.isCashier) {
      req.session._msg = { type: 'error', text: 'Absensi kasir hanya untuk kasir itu sendiri. Admin melihat rekap di Absensi Karyawan.' };
      return res.redirect('/admin');
    }
    const cashierRow = db.prepare('SELECT id, name, username, is_active FROM cashiers WHERE id = ?').get(cashierId);
    if (!cashierRow || !moneyStatus42.isMoneyBooleanTrue(cashierRow.is_active)) {
      req.session._msg = { type: 'error', text: 'Akun kasir tidak ditemukan/nonaktif. Login ulang sebagai kasir.' };
      return res.redirect('/admin');
    }
    const cashierName = cashierRow.name;

    const todayAttendance = annotateAttendancePhotos(attendanceSvc.getTodayAttendance('cashier', cashierId));
    const history = annotateAttendancePhotos(attendanceSvc.getAttendanceHistory('cashier', cashierId, 10));
    
    const now = getCurrentDateInTimezone();
    const summary = attendanceSvc.getMonthlyAttendanceSummary(
      'cashier', 
      cashierId, 
      now.getFullYear(), 
      now.getMonth() + 1
    );
    
    res.render('admin/cashier_attendance', {
      title: 'Absensi Saya',
      company: company(),
      activePage: 'cashier_attendance',
      session: req.session,
      cashierId,
      cashierName,
      todayAttendance,
      history,
      summary,
      msg: flashMsg(req),
      t: (key, defaultVal) => defaultVal || key
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat absensi: ' + e.message };
    res.redirect('/admin');
  }
});

// Selfie web kasir sama ketatnya dengan teknisi + produsen
// notifikasi absen kasir (aplikasi/Telegram/WA admin, dedupe
// sama dengan scanner cadangan).
function validateCashierSelfie(req, cashierId) {
  const attendanceSelfie = require('../utils/attendanceSelfie');
  const meta = attendanceSelfie.validateSelfieMeta({
    capturedAt: req.body?.photoCapturedAt,
    photoAccountId: req.body?.photoAccountId,
    accountId: cashierId
  });
  const sha256 = crypto.createHash('sha256')
    .update(verifyAttendanceImageFile(req.file)).digest('hex');
  attendanceSelfie.assertSelfieNotReused(db, {
    sha256, capturedAtText: meta.capturedAtText,
    employeeType: 'cashier', employeeId: cashierId
  });
  return { sha256, capturedAtText: meta.capturedAtText };
}
function notifyCashierAttendance(row, action, req) {
  if (!row) return;
  try { require('../services/adminNotifyService').notifyAttendance(row, action); } catch (_) {}
  try {
    require('../services/techWaNotifyService').notifyAttendance({
      attendanceId: Number(row.id),
      type: action === 'in' ? 'checkin' : 'checkout',
      employeeType: 'cashier', employeeName: row.employee_name,
      techName: row.employee_name,
      time: action === 'in' ? row.check_in_time : row.check_out_time,
      lat: req.body.lat || '', lng: req.body.lng || '',
      note: req.body.note || '',
      photoPath: '/uploads/attendance/' + req.file.filename,
      durationMinutes: row.work_duration_minutes
    });
  } catch (_) {}
}

router.post('/cashiers/attendance/checkin', requireAdminSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const cashierId = req.session.cashierId;
    const attGate = moneyPolicy.attendanceActorAllowed({
      role: req.session.isCashier ? 'cashier' : sessionRole(req),
      actorCashierId: cashierId,
      targetCashierId: req.body?.cashier_id || cashierId
    });
    if (!attGate.ok) { removeAttendanceFile(req.file); return res.status(403).json({ success: false, message: attGate.message }); }
    const cashierRow = cashierId ? db.prepare('SELECT name, is_active FROM cashiers WHERE id = ?').get(cashierId) : null;
    if (!cashierRow || !moneyStatus42.isMoneyBooleanTrue(cashierRow.is_active)) { removeAttendanceFile(req.file); return res.status(404).json({ success: false, message: 'Akun kasir tidak ditemukan/nonaktif.' }); }
    const cashierName = cashierRow.name;

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-in wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    // Sesudah check-out boleh check-in lagi (sama API/APK).
    if (today && today.status !== 'checked_out') {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah melakukan check-in hari ini' });
    }
    
    // Geofence divalidasi dini; berkas unggahan yang gagal di
    // tahap mana pun dihapus catch (removeAttendanceFile).
    const gps = validateAttendanceGps(req.body || {});
    const locCheckCashier = attendanceSvc.validateLocation(String(gps.lat), String(gps.lng));
    if (!locCheckCashier.valid) throw new Error(locCheckCashier.message);
    const selfie = validateCashierSelfie(req, cashierId);
    const result = attendanceSvc.checkIn({
      employee_type: 'cashier',
      employee_id: cashierId,
      employee_name: cashierName,
      lat: String(gps.lat),
      lng: String(gps.lng),
      note: req.body.note || '',
      photo: '/uploads/attendance/' + req.file.filename,
      photoSha256: selfie.sha256,
      photoCapturedAt: selfie.capturedAtText
    });
    notifyCashierAttendance(
      db.prepare('SELECT * FROM attendance WHERE id = ?').get(Number(result.lastInsertRowid)),
      'in', req);
    
    res.json({ success: true, message: 'Check-in berhasil!', id: result.lastInsertRowid });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-in: ' + e.message });
  }
});

router.post('/cashiers/attendance/checkout', requireAdminSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const cashierId = req.session.cashierId;
    const attGate = moneyPolicy.attendanceActorAllowed({
      role: req.session.isCashier ? 'cashier' : sessionRole(req),
      actorCashierId: cashierId,
      targetCashierId: req.body?.cashier_id || cashierId
    });
    if (!attGate.ok) { removeAttendanceFile(req.file); return res.status(403).json({ success: false, message: attGate.message }); }
    
    if (!cashierId) {
      return res.json({ success: false, message: 'Session kasir tidak valid' });
    }

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-out wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    if (!today) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda belum check-in hari ini' });
    }
    
    if (today.status === 'checked_out') {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah check-out hari ini' });
    }
    
    // Geofence divalidasi dini; berkas unggahan yang gagal di
    // tahap mana pun dihapus catch (removeAttendanceFile).
    const gps = validateAttendanceGps(req.body || {});
    const locCheckCashier = attendanceSvc.validateLocation(String(gps.lat), String(gps.lng));
    if (!locCheckCashier.valid) throw new Error(locCheckCashier.message);
    const selfie = validateCashierSelfie(req, cashierId);
    attendanceSvc.checkOut(today.id, {
      lat: String(gps.lat),
      lng: String(gps.lng),
      note: req.body.note || '',
      photo: '/uploads/attendance/' + req.file.filename,
      photoSha256: selfie.sha256,
      photoCapturedAt: selfie.capturedAtText
    });
    notifyCashierAttendance(
      db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id),
      'out', req);
    
    res.json({ success: true, message: 'Check-out berhasil!' });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-out: ' + e.message });
  }
});


router.get('/cashiers/reports', requireAdminSession, requireSidebarMenuAccess('cashiers_reports'), (req, res) => {
  const allCashiers = adminSvc.getAllCashiers();
  const isAdmin = Boolean(req.session?.isAdmin);
  const isCashier = Boolean(req.session?.isCashier);

  const requested = req.query.cashierId != null && String(req.query.cashierId).trim() !== ''
    ? Number(req.query.cashierId)
    : null;

  const cashierId =
    isCashier && !isAdmin
      ? Number(req.session.cashierId || 0) || null
      : requested;

  const selectedCashier = cashierId
    ? (allCashiers || []).find(c => Number(c.id) === Number(cashierId)) || null
    : null;

  const paidByExact = selectedCashier
    ? cashierReportMatch.cashierCanonicalActor(selectedCashier)
    : null;
  /* Definisi penerima kasir sama dengan Tagihan: paid_by_name
     bentuk "Kasir Nama (@user)" / "Kasir Nama" / nama saja /
     username saja / huruf-spasi beda / nama-username berubah
     semua pembayaran kasir yang sama (utils/invoiceDisplay).
     Dulu hanya cocok persis label akun saat ini sehingga
     laporan Rp0/0 padahal Tagihan penuh penerima kasir.
     Kasir terpilih yang tidak ditemukan = kosong, bukan
     diam-diam melebar jadi Semua Kasir. */
  const actorMatch = cashierId && !selectedCashier
    ? { aliases: [], patterns: [] }
    : cashierReportMatch.cashierReportMatch(allCashiers || [], selectedCashier);

  // Filter tanggal server-side (baca saja): format YYYY-MM-DD valid saja yang
  // dipakai; terbalik ditukar agar rentang tetap masuk akal, bukan kosong diam-diam.
  const validDate = (v) => {
    const t = String(v || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return '';
    const [yy, mm, dd] = t.split('-').map(Number);
    const d = new Date(Date.UTC(yy, mm - 1, dd));
    return (d.getUTCFullYear() === yy && d.getUTCMonth() === mm - 1 && d.getUTCDate() === dd) ? t : '';
  };
  let dateFrom = validDate(req.query.dateFrom);
  let dateTo = validDate(req.query.dateTo);
  if (dateFrom && dateTo && dateFrom > dateTo) { const tmp = dateFrom; dateFrom = dateTo; dateTo = tmp; }

  const invWhere = [];
  const invParams = [];
  invWhere.push(billingSvc.paidInvoiceSql('i.status'));
  const invActor = cashierReportMatch.cashierActorMatchSql('i.paid_by_name', actorMatch);
  invWhere.push(invActor.sql);
  invParams.push(...invActor.params);
  if (dateFrom) { invWhere.push(`date(i.paid_at) >= date(?)`); invParams.push(dateFrom); }
  if (dateTo) { invWhere.push(`date(i.paid_at) <= date(?)`); invParams.push(dateTo); }

  const invoiceRows = db.prepare(`
    SELECT i.id as ref_id,
           i.paid_at as at,
           i.paid_by_name as actor_name,
           i.amount as amount,
           i.notes as notes,
           i.period_month,
           i.period_year,
           c.name as customer_name,
           c.phone as customer_phone,
           p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE ${invWhere.join(' AND ')}
    ORDER BY datetime(i.paid_at) DESC, i.id DESC
    LIMIT 500
  `).all(...invParams).map(r => ({
    kind: 'invoice',
    at: r.at,
    actor_name: r.actor_name,
    amount: Number(r.amount || 0),
    notes: r.notes || '',
    ref_id: r.ref_id,
    customer_name: r.customer_name || '',
    customer_phone: r.customer_phone || '',
    period_month: r.period_month,
    period_year: r.period_year,
    package_name: r.package_name || ''
  }));

  const topupWhere = [];
  const topupParams = [];
  topupWhere.push(`LOWER(TRIM(COALESCE(t.type,'')))='topup'`);
  /* Prefix penerima kasir yang sama, ternormalisasi. */
  const topupActor = cashierReportMatch.cashierNotePrefixMatchSql('t.note', actorMatch);
  topupWhere.push(topupActor.sql);
  topupParams.push(...topupActor.params);
  if (dateFrom) { topupWhere.push(`date(t.created_at) >= date(?)`); topupParams.push(dateFrom); }
  if (dateTo) { topupWhere.push(`date(t.created_at) <= date(?)`); topupParams.push(dateTo); }

  const topupRows = db.prepare(`
    SELECT t.id as ref_id,
           t.created_at as at,
           t.amount_buy as amount,
           t.note as notes,
           a.name as agent_name,
           a.username as agent_username
    FROM agent_transactions t
    JOIN agents a ON t.agent_id = a.id
    WHERE ${topupWhere.join(' AND ')}
    ORDER BY datetime(t.created_at) DESC, t.id DESC
    LIMIT 500
  `).all(...topupParams).map(r => {
    const rawNote = String(r.notes || '');
    const idx = rawNote.indexOf(':');
    const actor = idx > 0 ? rawNote.slice(0, idx).trim() : '';
    const rest = idx > 0 ? rawNote.slice(idx + 1).trim() : rawNote.trim();
    return {
      kind: 'agent_topup',
      at: r.at,
      actor_name: actor || 'Kasir',
      amount: Number(r.amount || 0),
      notes: rest,
      ref_id: r.ref_id,
      agent_name: r.agent_name || '',
      agent_username: r.agent_username || ''
    };
  });

  // Audit32: voucher satuan + saldo pelanggan + kas masuk kasir
  // dari cashier_money_ledger/cash_in persis, ikut laporan.
  let ledgerRows = [];
  try {
    require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db);
    const lw = []; const lp = [];
    if (selectedCashier) {
      const ledgerActor = cashierReportMatch.cashierActorMatchSql('cashier_key', actorMatch);
      lw.push(`(cashier_key = ? OR ${ledgerActor.sql})`);
      lp.push(String(selectedCashier.id), ...ledgerActor.params);
    } else if (cashierId) lw.push('1=0');
    if (dateFrom) { lw.push('date(created_at) >= date(?)'); lp.push(dateFrom); }
    if (dateTo) { lw.push('date(created_at) <= date(?)'); lp.push(dateTo); }
    ledgerRows = db.prepare(`SELECT * FROM cashier_money_ledger
      ${lw.length ? 'WHERE ' + lw.join(' AND ') : ''}
      ORDER BY datetime(created_at) DESC, id DESC LIMIT 500`).all(...lp)
      .map(r => ({ kind: r.kind, at: r.created_at, actor_name: paidByExact || r.cashier_key,
        amount: Number(r.amount || 0), notes: r.note || '', ref_id: r.id,
        customer_name: '', customer_phone: '', package_name: r.entity_type || '' }));
  } catch (_) {}
  let cashInRows = [];
  try {
    const cw = []; const cp = [];
    /* Kas masuk web tercatat "Kasir Nama" tanpa (@username):
       definisi penerima yang sama, bukan label persis saja. */
    const cashInActor = cashierReportMatch.cashierActorMatchSql('recorded_by_name', actorMatch);
    cw.push(cashInActor.sql);
    cp.push(...cashInActor.params);
    if (dateFrom) { cw.push('date(date) >= date(?)'); cp.push(dateFrom); }
    if (dateTo) { cw.push('date(date) <= date(?)'); cp.push(dateTo); }
    cashInRows = db.prepare(`SELECT * FROM cash_in WHERE ${cw.join(' AND ')}
      ORDER BY date DESC, id DESC LIMIT 500`).all(...cp)
      .map(r => ({ kind: 'cash_in', at: r.date, actor_name: r.recorded_by_name || '',
        amount: Number(r.amount || 0), notes: r.description || r.category || '',
        ref_id: r.id, customer_name: '', customer_phone: '', package_name: r.category || '' }));
  } catch (_) {}
  const rows = [...invoiceRows, ...topupRows, ...ledgerRows, ...cashInRows].sort((a, b) => {
    const atA = a && a.at ? String(a.at) : '';
    const atB = b && b.at ? String(b.at) : '';
    if (atA !== atB) return atB.localeCompare(atA);
    return Number(b?.ref_id || 0) - Number(a?.ref_id || 0);
  }).slice(0, 800);

  const invSumRow = db.prepare(`
    SELECT COUNT(1) as cnt, SUM(i.amount) as total
    FROM invoices i
    WHERE ${invWhere.join(' AND ')}
  `).get(...invParams);

  const topupSumRow = db.prepare(`
    SELECT COUNT(1) as cnt, SUM(t.amount_buy) as total
    FROM agent_transactions t
    WHERE ${topupWhere.join(' AND ')}
  `).get(...topupParams);

  const safeCashiers = withoutPassword(isAdmin
    ? allCashiers
    : selectedCashier
      ? [selectedCashier]
      : []);

  res.render('admin/cashier_reports', {
    title: 'Laporan Kasir',
    company: company(),
    activePage: 'cashiers_reports',
    cashiers: safeCashiers,
    cashierId: cashierId || '',
    dateFrom,
    dateTo,
    cashierLocked: Boolean(isCashier && !isAdmin),
    paidByExact: paidByExact || '',
    rows,
    summary: {
      count: Number(invSumRow?.cnt || 0) + Number(topupSumRow?.cnt || 0) + ledgerRows.length + cashInRows.length,
      total: Number(invSumRow?.total || 0) + Number(topupSumRow?.total || 0) +
        ledgerRows.reduce((a, r) => a + Number(r.amount || 0), 0) +
        cashInRows.reduce((a, r) => a + Number(r.amount || 0), 0),
      cash_in_count: cashInRows.length,
      cash_in_total: cashInRows.reduce((a, r) => a + Number(r.amount || 0), 0),
      ledger_count: ledgerRows.length,
      ledger_total: ledgerRows.reduce((a, r) => a + Number(r.amount || 0), 0),
      invoice_count: Number(invSumRow?.cnt || 0),
      invoice_total: Number(invSumRow?.total || 0),
      topup_count: Number(topupSumRow?.cnt || 0),
      topup_total: Number(topupSumRow?.total || 0)
    },
    msg: flashMsg(req)
  });
});

// --- AGENT MANAGEMENT ---
router.get('/agents', requireAdminSession, requireSidebarMenuAccess('agents'), (req, res) => {
  // Password seller tampil penuh khusus admin login (Imam
  // 2026-12-22); kasir tidak melihat kolomnya dan export tidak
  // membawa password. Salin tetap lewat endpoint teraudit.
  // Tampil PENUH khusus admin (Imam 2026-12-23): password_display
  // hanya ada pada sesi isAdmin (helper di atas); kasir tidak
  // menerima nilainya. Salin tetap lewat endpoint teraudit.
  const balanceReconciliation = agentSvc.sellerBalanceReconciliation();
  const balanceByAgent = new Map((balanceReconciliation.sellers || [])
    .map(x => [Number(x.agentId), x]));
  const agents = withAdminPasswordDisplay(agentSvc.getAllAgents(), req)
    .map(a => ({ ...a,
      balance_reconciliation: balanceByAgent.get(Number(a.id)) || null }));
  const routers = withoutPassword(mikrotikService.getAllRouters());
  res.render('admin/agents', {
    title: 'Seller Voucher',
    company: company(),
    activePage: 'agents',
    agents,
    balanceReconciliation,
    routers,
    msg: flashMsg(req)
  });
});

router.post('/agents', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    // Audit40 #3: seller baru ber-fee/saldo awal = keputusan uang:
    // maintenance + konfirmasi + audit (tanpa kata sandi).
    const fee40 = Number(req.body.billing_fee || 0);
    const bal40 = Number(req.body.balance || 0);
    if (fee40 > 0 || bal40 > 0) {
      require('../services/moneyAudit34Service')
        .assertNotMaintenance(db, 'fee dan saldo awal seller');
      if (!['1', 'true', 'on', 'yes'].includes(
          String(req.body.confirm_money_settings || '').trim().toLowerCase()))
        throw new Error('Fee/saldo awal seller wajib konfirmasi pengaturan pembayaran (confirm_money_settings). Seller tidak dibuat.');
    }
    const created40 = agentSvc.createAgent(req.body);
    if (fee40 > 0 || bal40 > 0) {
      try { require('../services/auditTrailService').logAuditTrail({
        action: 'AGENT_FEE_CREATE', entity_type: 'agent',
        entity_id: String(created40?.lastInsertRowid || ''),
        actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
        details: { billingFee: fee40, openingBalance: bal40 } }); } catch (_) {}
    }
    req.session._msg = { type: 'success', text: 'Agent berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/agents');
});

router.post('/agents/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const id42 = strictId42(req.params.id, 'ID seller');
    const prevAgent40 = agentSvc.getAgentById(id42);
    if (!prevAgent40) throw new Error('Seller tidak ditemukan.');
    const changes42 = {};
    const feeChanged40 = Boolean(
      req.body.billing_fee !== undefined && req.body.billing_fee !== '' &&
      String(req.body.billing_fee).trim() !== String(Number(prevAgent40.billing_fee || 0)));
    if (feeChanged40) changes42.billing_fee = {
      from: Number(prevAgent40.billing_fee || 0), to: Number(req.body.billing_fee) };
    const oldActive42 = moneyStatus42.moneyBooleanInt(prevAgent40.is_active, 0);
    const newActive42 = moneyStatus42.strictMoneyBooleanInt(
      req.body.is_active, 'is_active seller', prevAgent40.is_active);
    if (oldActive42 !== newActive42)
      changes42.is_active = { from: oldActive42, to: newActive42 };
    guardMoneyChange42(req, 'fee/status aktif seller', changes42);
    tx42(() => {
      agentSvc.updateAgent(id42, req.body);
      if (Object.keys(changes42).length) auditMoney42(req,
        'PERSON_MONEY_FIELDS_CHANGE', 'agent', id42,
        { name: prevAgent40.name || '', username: prevAgent40.username || '',
          changes: changes42 });
      if (feeChanged40) auditMoney42(req, 'AGENT_FEE_CHANGE', 'agent', id42,
        { oldFee: Number(prevAgent40.billing_fee || 0),
          newFee: Number(req.body.billing_fee) });
    });
    req.session._msg = { type: 'success', text: 'Data agent diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/agents');
});
router.post('/agents/:id/delete', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const out42 = softDeletePerson42(req, { table: 'agents',
      id: req.params.id, label: 'seller', entityType: 'agent',
      deactivate: (id) => agentSvc.deactivateAgent(id) });
    req.session._msg = { type: 'success', text: out42.alreadyInactive
      ? 'Seller sudah nonaktif; saldo dan riwayat tetap utuh.'
      : 'Seller dinonaktifkan; saldo dan riwayat tetap utuh.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/agents');
});
// Lihat/salin password seller: KHUSUS admin login (bukan kasir,
// bukan seller lain, bukan API key, bukan publik/export). Nilai
// tidak pernah ditanam di HTML; tiap lihat/salin dicatat audit log
// tanpa mencatat passwordnya. Hash lama tidak bisa dibaca: jujur
// minta reset lewat modal Ubah Seller Voucher.
router.post('/agents/:id/password/reveal', express.json(), (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  res.set('Pragma', 'no-cache');
  if (!req.session?.isAdmin) {
    return res.status(403).json({ success: false,
      error: 'Hanya Admin login yang dapat melihat password Seller Voucher.' });
  }
  if (req.get('x-gobes-admin-action') !== 'reveal-seller-password') {
    return res.status(403).json({ success: false, error: 'Permintaan tidak valid.' });
  }
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) {
        return res.status(403).json({ success: false, error: 'Permintaan lintas situs ditolak.' });
      }
    } catch (_) {
      return res.status(403).json({ success: false, error: 'Permintaan tidak valid.' });
    }
  }
  const agent = agentSvc.getAgentById(Number(req.params.id) || 0);
  const purpose = ['view', 'copy', 'modal-view', 'modal-copy'].includes(req.body?.purpose)
    ? req.body.purpose : 'view';
  const { revealSellerPassword } = require('../utils/sellerPasswordReveal');
  const result = revealSellerPassword(agent);
  try {
    auditSvc.logAuditTrail({
      action: result.ok ? 'REVEAL_SELLER_PASSWORD' : 'REVEAL_SELLER_PASSWORD_FAILED',
      entity_type: 'agent',
      entity_id: agent ? String(agent.id) : String(req.params.id || ''),
      actor_type: 'admin',
      actor_id: String(req.session.adminUser || 'admin').slice(0, 80),
      actor_name: String(req.session.adminUser || 'Admin').slice(0, 80),
      details: {
        seller_name: agent ? agent.name : null,
        seller_username: agent ? agent.username : null,
        purpose,
        result: result.ok ? 'revealed' : result.code
        // password TIDAK dicatat
      },
      ip_address: req.ip || req.connection?.remoteAddress || null,
      user_agent: String(req.get?.('user-agent') || '').slice(0, 300) || null
    });
  } catch (_) {}
  if (!result.ok) {
    return res.status(result.code === 'NOT_FOUND' ? 404 : 409)
      .json({ success: false, code: result.code, error: result.error });
  }
  return res.json({ success: true, username: result.username, password: result.password });
});

router.post('/agents/:id/topup', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  if (!idemKey) {
    req.session._msg = { type: 'error', text: 'Form topup kedaluwarsa. Muat ulang halaman lalu coba lagi.' };
    return res.redirect('/admin/agents');
  }
  const idemScope = idemKey ? 'web-agent-topup:' + idemKey : '';
  let idemEffectDone = false;
  try {
    const gate = moneyPolicy.validateSellerTopup({ role: sessionRole(req), amount: req.body.amount });
    if (!gate.ok) throw new Error(gate.message);
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, req.params.id + ':' + gate.amount);
      if (claim.state === 'done' || claim.state === 'pending') {
        req.session._msg = { type: 'success', text: 'Topup ini sudah diproses. Saldo tidak ditambah dua kali.' };
        return res.redirect('/admin/agents');
      }
      if (claim.state === 'conflict') throw new Error('Form topup berubah. Muat ulang halaman lalu coba lagi.');
    }
    const note = String(req.body.note || '').trim();
    const actorName = req.session.adminUser || req.session.username || 'Admin';
    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    agentSvc.topupAgent(req.params.id, gate.amount, note, actorName);
    idemEffectDone = true;
    if (idemScope) moneyIdemStore.complete(idemScope, { ok: true });
    req.session._msg = { type: 'success', text: 'Topup saldo berhasil.' };
  } catch (e) {
    if (idemEffectDone) {
      req.session._msg = { type: 'warning', text: 'Topup sudah diproses. Jangan ulangi; periksa riwayat saldo.' };
    } else {
      if (idemScope) {
        if (definiteNoEffectError(e)) moneyIdemStore.releaseProvenNoEffect(idemScope, 'guard atomik topup seller terbukti tanpa efek: ' + e.message);
      }
      req.session._msg = { type: 'error', text: 'Gagal topup: ' + e.message };
    }
  }
  res.redirect('/admin/agents');
});

// Laporan omzet voucher ala Mikhmon: report keseluruhan + halaman
// khusus detail seller. Dropdown nama seller langsung diarahkan ke
// /admin/agents/reports/seller/:id. Anti dobel comment seller
// fisik/generate ada di buildVoucherSalesReport.
// Audit28: hari harus ada di bulan/tahun itu (31 Feb tidak sah,
// 29 Feb hanya tahun kabisat, desimal ditolak). Hari melebihi
// akhir bulan dipotong ke hari terakhir yang sah agar label
// periode + rentang transaksi tidak pernah tanggal karangan.
function validReportDay(year, month, raw) {
  const d = Number(raw);
  if (!Number.isInteger(d) || d < 1) return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Math.min(d, last);
}
async function renderVoucherSalesReport(req, res, agentId) {
  const agents = withoutPassword(agentSvc.getAllAgents());
  const seller = agentId
    ? agents.find(a => Number(a.id) === Number(agentId)) : null;
  if (agentId && !seller) {
    req.session._msg = { type: 'error', text: 'Seller Voucher tidak ditemukan.' };
    return res.redirect('/admin/agents/reports');
  }
  const nowParts = require('../utils/voucherSourceSummary').jakartaParts(new Date());
  const year = Math.min(2100, Math.max(2000, Number(req.query.year) || nowParts.year));
  const month = Math.min(12, Math.max(1, Number(req.query.month) || nowParts.month));
  const day = validReportDay(year, month, req.query.day);
  let report = null;
  try {
    report = await require('../services/voucherOmzetService').getVoucherSalesReport({
      year, month, day, agentId: agentId || null,
      source: agentId ? null : (req.query.source || null),
      q: req.query.q || '', page: req.query.page, pageSize: req.query.pageSize
    });
  } catch (e) {
    report = { year, month, day, agentId: agentId || null, source: null, q: '',
      reportAvailable: false, partial: true,
      partialLabel: 'laporan omzet voucher belum terbaca',
      reportError: e.message, total: null, filteredTotal: null,
      reconciliation: null, attribution: null,
      filteredAttribution: null, unmatched: [],
      bySeller: [], bySource: [], byProfile: [], rows: [],
      page: 1, pageSize: 10, totalPages: 1, filteredCount: 0,
      duplicatesRecorded: 0, sourceLabels: {} };
  }
  // Riwayat transaksi saldo seller mengikuti filter yang sama:
  // seller + hari/bulan/tahun + cari. Filter sumber selain
  // seller buat sendiri tidak punya riwayat saldo seller.
  const txFrom = day
    ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    : `${year}-${String(month).padStart(2, '0')}-01`;
  const txToDate = day
    ? new Date(Date.UTC(year, month - 1, day + 1))
    : new Date(Date.UTC(year, month, 1));
  const txTo = txToDate.toISOString().slice(0, 10);
  const sourceFilter = agentId ? null : (req.query.source || null);
  // Lingkup router voucher report yang sama untuk voucher_sale
  // riwayat: Buat Sendiri report = voucher_sale riwayat persis.
  const txRouterId = report && Array.isArray(report.routers)
    && report.routers.length === 1 ? report.routers[0].id : null;
  const emptyTxSummary = { count: 0, voucherCount: 0, voucherBuy: 0,
    voucherSell: 0, voucherFee: 0, totalBuy: 0, totalSell: 0, totalFee: 0,
    topupCount: 0, topupAmount: 0, invoiceCount: 0, invoiceBuy: 0,
    invoiceAmount: 0, invoiceFee: 0, otherCount: 0, otherDelta: 0 };
  const txRows = sourceFilter && sourceFilter !== 'seller-generate'
    ? []
    : agentSvc.listAgentTransactions({
      agentId: agentId || null, limit: 1000,
      dateFrom: txFrom, dateTo: txTo, q: req.query.q || '',
      routerId: txRouterId,
      type: sourceFilter === 'seller-generate' ? 'voucher_sale' : null
    });
  const txSummary = sourceFilter && sourceFilter !== 'seller-generate'
    ? emptyTxSummary
    : agentSvc.summarizeAgentTransactions({
      agentId: agentId || null, dateFrom: txFrom, dateTo: txTo,
      q: req.query.q || '', routerId: txRouterId,
      type: sourceFilter === 'seller-generate' ? 'voucher_sale' : null
    });
  // ISI SALDO periode selalu dihitung eksplisit walau filter sumber
  // mengeluarkannya dari riwayat tampil: tidak boleh tampak hilang/Rp0
  // seolah tidak ada. q kode voucher tidak menyaring isi saldo periode.
  const txPeriodSummary = agentSvc.summarizeAgentTransactions({
    agentId: agentId || null, dateFrom: txFrom, dateTo: txTo,
    q: '', routerId: txRouterId, type: null
  });
  // Halaman ini restrictToAdmin: kode + password voucher tampil
  // penuh untuk admin login (Imam 2026-12-22), tidak disensor.
  const txs = txRows.map((tx) => ({ ...tx }));
  const years = [];
  for (let y = Math.max(2040, nowParts.year + 14); y >= nowParts.year - 3; y--) years.push(y);
  if (!years.includes(year)) years.push(year);
  res.render('admin/agent_reports', {
    title: seller ? `Laporan Seller ${seller.name}` : 'Laporan Omzet Voucher',
    company: company(),
    activePage: 'agents_reports',
    agents, agentId: agentId || null, seller, report, years,
    monthNames: ['Januari','Februari','Maret','April','Mei','Juni','Juli',
      'Agustus','September','Oktober','November','Desember'],
    txs, txSummary, txPeriodSummary, sourceFilter,
    balanceReconciliation: agentSvc.sellerBalanceReconciliation(
      agentId || null),
    msg: flashMsg(req)
  });
}

router.get('/agents/reports', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  // Tautan lama ?agentId= diarahkan ke halaman khusus detail seller.
  const legacyAgentId = Number(req.query.agentId) > 0 ? Number(req.query.agentId) : null;
  if (legacyAgentId) {
    const params = new URLSearchParams();
    for (const key of ['day', 'month', 'year', 'q']) {
      if (req.query[key]) params.set(key, req.query[key]);
    }
    const qs = params.toString();
    return res.redirect(`/admin/agents/reports/seller/${legacyAgentId}${qs ? '?' + qs : ''}`);
  }
  return renderVoucherSalesReport(req, res, null);
});

router.get('/agents/reports/seller/:id', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  return renderVoucherSalesReport(req, res, Number(req.params.id) || null);
});

// Cetak SELURUH baris terfilter (bukan 100 baris halaman layar).
router.get('/agents/reports/print', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  const agents = withoutPassword(agentSvc.getAllAgents());
  const agentId = Number(req.query.agentId) > 0 ? Number(req.query.agentId) : null;
  const seller = agentId ? agents.find(a => Number(a.id) === agentId) : null;
  if (agentId && !seller) {
    req.session._msg = { type: 'error', text: 'Seller Voucher tidak ditemukan.' };
    return res.redirect('/admin/agents/reports');
  }
  const nowParts = require('../utils/voucherSourceSummary').jakartaParts(new Date());
  const year = Math.min(2100, Math.max(2000, Number(req.query.year) || nowParts.year));
  const month = Math.min(12, Math.max(1, Number(req.query.month) || nowParts.month));
  const day = validReportDay(year, month, req.query.day);
  const report = await require('../services/voucherOmzetService').getVoucherSalesReport({
    year, month, day, agentId,
    source: agentId ? null : (req.query.source || null),
    q: req.query.q || '', page: 1, pageSize: 1000
  });
  res.render('admin/agent_reports_print', {
    title: seller ? `Laporan Seller ${seller.name}` : 'Laporan Omzet Voucher',
    company: company(), seller, report,
    monthNames: ['Januari','Februari','Maret','April','Mei','Juni','Juli',
      'Agustus','September','Oktober','November','Desember']
  });
});

router.get('/agents/reports.csv', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  const nowParts = require('../utils/voucherSourceSummary').jakartaParts(new Date());
  const year = Math.min(2100, Math.max(2000, Number(req.query.year) || nowParts.year));
  const month = Math.min(12, Math.max(1, Number(req.query.month) || nowParts.month));
  const day = validReportDay(year, month, req.query.day);
  const agentId = Number(req.query.agentId) > 0 ? Number(req.query.agentId) : null;
  const report = await require('../services/voucherOmzetService').getVoucherSalesReport({
    year, month, day, agentId,
    source: agentId ? null : (req.query.source || null),
    q: req.query.q || '', page: 1, pageSize: 1000
  });
  const sellerRow = agentId
    ? db.prepare('SELECT name FROM agents WHERE id = ?').get(agentId) : null;
  const csv = require('../utils/voucherReportExport')
    .buildAgentReportCsv(report, { sellerName: sellerRow ? sellerRow.name : null });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="laporan-omzet-voucher-${year}-${String(month).padStart(2, '0')}.csv"`);
  res.send('\uFEFF' + csv);
});

// Middleware auth khusus JSON API Agen
function requireAdminForAgentApi(req, res, next) {
  revokeStaleSessionRoles(req.session, ['admin']);
  if (req.session?.isAdmin) return next();
  const adminKey = getSetting('admin_api_key', '');
  const providedKey = req.headers['x-admin-key'];
  if (adminKey && providedKey === adminKey) return next();
  return res.status(403).json({ success: false, error: 'Akses ditolak: Hanya Admin yang dapat mengelola harga Seller Voucher.' });
}

router.get('/api/agents/:id/prices', requireAdminForAgentApi, (req, res) => {
  try {
    const agentId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const agent = agentSvc.getAgentById(agentId);
    if (!agent) {
      return res.status(404).json({ success: false, error: 'Seller Voucher tidak ditemukan' });
    }
    const rows = agentSvc.getAgentPrices(agentId, { includeInactive: true });
    res.json({
      success: true,
      agent: {
        id: agent.id,
        name: agent.name,
        username: agent.username,
        phone: agent.phone,
        balance: agent.balance,
        billing_fee: agent.billing_fee,
        router_id: agent.router_id,
        router_name: agent.router_name
      },
      prices: (rows || []).map(r => ({ ...r, validity_label: formatVoucherValidity(r.validity), duration_mismatch: r.duration_mismatch || voucherNameDurationMismatch(r.profile_name, r.validity) }))
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Audit40 #3: konfirmasi + pelaku untuk harga seller/fee.
function agentPriceOpts40(req) {
  return {
    confirm: ['1', 'true', 'on', 'yes'].includes(
      String(req.body?.confirm_money_settings ||
        req.query?.confirm_money_settings || '').trim().toLowerCase()),
    actor: { type: 'admin',
      name: req.session?.adminUser || 'Admin API' }
  };
}
router.post('/api/agents/:id/prices', requireAdminForAgentApi, express.json(), (req, res) => {
  try {
    const agentId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const result = agentSvc.upsertAgentHotspotPrice(
      agentId, req.body, agentPriceOpts40(req));
    res.json({ success: true, message: 'Harga paket berhasil disimpan', result });
  } catch (e) {
    res.status(e.statusCode || 400).json({ success: false, error: e.message,
      confirmRequired: Boolean(e.confirmRequired),
      maintenance: Boolean(e.maintenance) });
  }
});

router.post('/api/agents/:id/prices/batch', requireAdminForAgentApi, express.json(), (req, res) => {
  try {
    const agentId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const agent = agentSvc.getAgentById(agentId);
    if (!agent) {
      return res.status(404).json({ success: false, error: 'Seller Voucher tidak ditemukan' });
    }
    // Audit40 #3: fee + semua harga SATU transaksi atomik
    // (validasi semua dulu, maintenance, konfirmasi bila
    // berubah, audit di transaksi sama). Item tidak valid =
    // tidak ada fee/harga yang tersimpan sebagian.
    const result = agentSvc.updateAgentPricesBatch(agentId,
      { billing_fee: req.body?.billing_fee, items: req.body?.items },
      agentPriceOpts40(req));
    const updatedAgent = agentSvc.getAgentById(agentId);
    const updatedPrices = agentSvc.getAgentPrices(agentId, { includeInactive: true });
    res.json({
      success: true,
      message: 'Semua pengaturan harga dan fee agen berhasil disimpan',
      updatedCount: result.updatedCount,
      changed: result.changed,
      agent: withoutPassword([updatedAgent])[0],
      prices: updatedPrices
    });
  } catch (e) {
    res.status(e.statusCode || 400).json({ success: false, error: e.message,
      confirmRequired: Boolean(e.confirmRequired),
      maintenance: Boolean(e.maintenance) });
  }
});

router.post('/api/agents/:id/prices/reset', requireAdminForAgentApi, express.json(), (req, res) => {
  try {
    const agentId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const agent = agentSvc.getAgentById(agentId);
    if (!agent) {
      return res.status(404).json({ success: false, error: 'Seller Voucher tidak ditemukan' });
    }
    agentSvc.resetAgentHotspotPrices(agentId, agentPriceOpts40(req));
    const updatedPrices = agentSvc.getAgentPrices(agentId, { includeInactive: true });
    res.json({
      success: true,
      message: 'Harga voucher hotspot agen berhasil dikembalikan ke master default',
      prices: updatedPrices
    });
  } catch (e) {
    res.status(e.statusCode || 400).json({ success: false, error: e.message,
      confirmRequired: Boolean(e.confirmRequired),
      maintenance: Boolean(e.maintenance) });
  }
});

router.post('/api/agents/:id/prices/:priceId/delete', requireAdminForAgentApi, express.json(), (req, res) => {
  try {
    const agentId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const priceId = moneyStatus42.strictPositiveId44(req.params.priceId) ?? 0; // Audit46 #7
    const result = agentSvc.deleteAgentHotspotPrice(
      agentId, priceId, agentPriceOpts40(req));
    res.json({ success: true, message: 'Kustomisasi harga berhasil dihapus', result });
  } catch (e) {
    res.status(e.statusCode || 400).json({ success: false, error: e.message,
      confirmRequired: Boolean(e.confirmRequired),
      maintenance: Boolean(e.maintenance) });
  }
});

// ─── DASHBOARD ─────────────────────────────────────────────────────────────
router.get('/', requireAdminSession, requireSidebarMenuAccess('dashboard'), async (req, res) => {
  try {
    const settings = getSettings(); // Get current settings
    // Satu snapshot bersama Dashboard/NOC/APK (billing, pelanggan,
    // keuangan, voucher): angka + label sebagian voucher sama
    // persis antar permukaan, id/waktu snapshot ikut terkirim.
    const snapshot = await require('../services/dashboardSnapshotService')
      .getDashboardSnapshot();
    const billing = snapshot.billing;
    const custStats = snapshot.custStats;
    const dashboardFinance = snapshot.finance;
    res.render('admin/dashboard', {
      title: 'Dashboard', company: company(), version: '2.0.0',
      activePage: 'dashboard', billing, custStats, settings, dashboardFinance,
      dashboardSnapshot: { ...require('../services/dashboardSnapshotService').snapshotMeta(snapshot), onuStats: snapshot.onuStats, oltStats: snapshot.olt }
    });
  } catch (e) {
    logger.error('Admin dashboard error:', e);
    res.status(500).send('Error loading dashboard: ' + e.message);
  }
});

// Snapshot dashboard satu sumber untuk auto-refresh UI 30 detik
// (ringan: membaca snapshot warmer server, bukan query ulang
// MikroTik/ACS/OLT per browser) + tombol Refresh manual yang
// memaksa cek sekarang. Peran: sesi admin/kasir pemilik menu
// dashboard; kasir tanpa nominal keuangan (kontrak yang sama
// dengan APK kasir).
function dashboardSnapshotContractForWeb(req, snapshot) {
  return require('../services/dashboardSnapshotService')
    .dashboardContract(snapshot, {
      includeFinance: !(req.session?.isCashier && !req.session?.isAdmin)
    });
}
router.get('/api/dashboard/snapshot', requireAdminSession,
  requireSidebarMenuAccess('dashboard'), async (req, res) => {
  try {
    const svc = require('../services/dashboardSnapshotService');
    const snapshot = await svc.getDashboardSnapshot();
    // Ada penonton aktif: sumber >30 detik disegarkan di latar
    // (satu build bersama); jawaban poll ini tetap snapshot ada.
    svc.maybeRefreshSourcesForViewer(snapshot);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true,
      data: dashboardSnapshotContractForWeb(req, snapshot) });
  } catch (e) {
    logger.error('Dashboard snapshot error:', e);
    res.status(500).json({ success: false,
      error: 'Snapshot dashboard belum terbaca: ' + e.message });
  }
});
router.post('/api/dashboard/refresh', requireAdminSession,
  requireSidebarMenuAccess('dashboard'), async (req, res) => {
  try {
    const result = await require('../services/dashboardSnapshotService')
      .refreshDashboardSnapshot();
    if (!(req.session?.isCashier && !req.session?.isAdmin)) {
      try {
        await require('../services/techMonitoringService')
          .getSnapshot({ force: true });
      } catch (e) {
        logger.warn('[DashboardRefreshWeb] techMonitoring: ' + e.message);
      }
    }
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: {
      ...dashboardSnapshotContractForWeb(req, result.snapshot),
      refresh: {
        forced: result.forced, sharedBuild: result.sharedBuild,
        throttled: result.throttled,
        retryAfterMs: result.retryAfterMs, ageMs: result.ageMs
      }
    } });
  } catch (e) {
    logger.error('Dashboard refresh error:', e);
    res.status(500).json({ success: false,
      error: 'Refresh dashboard belum berhasil: ' + e.message });
  }
});

// ─── DEVICE ROUTES (existing) ───────────────────────────────────────────────
router.get('/devices', requireAdminSession, (req, res) => {
  const settings = getSettings();
  res.render('admin/dashboard', { title: 'Monitoring ONU', company: company(), version: '2.0.0', activePage: 'devices', billing: null, custStats: null, settings });
});

router.get('/bulk', requireAdminSession, (req, res) => {
  const settings = getSettings();
  res.render('admin/dashboard', { title: 'Konfigurasi Massal', company: company(), version: '2.0.0', activePage: 'bulk', billing: null, custStats: null, settings });
});

// ─── ONU MODEM STICKER PRINT ───────────────────────────────────────────────
router.get('/onu-stickers', requireAdminSession, requireSidebarMenuAccess('onu_stickers'), async (req, res) => {
  try {
    const settings = getSettings();
    const mode = req.query.mode === 'customers' ? 'customers' : 'blank';
    const count = Math.max(1, Math.min(100, Number(req.query.count || 10)));
    const searchQuery = String(req.query.q || '').trim();
    const csPhone = req.query.cs_phone || settings.company_phone || settings.company_whatsapp || '08xxxxxxxxxx';
    const serverBaseUrl = `${req.protocol}://${req.get('host')}`;

    const routers = mikrotikService.getAllRouters();
    const selectedRouterId = explicitPageRouterId(req, routers);
    let stickers = [];

    if (mode === 'blank') {
      const qrPayload = `${serverBaseUrl}/app/connect`;
      const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
        margin: 1,
        width: 250,
        errorCorrectionLevel: 'M'
      });

      for (let i = 0; i < count; i++) {
        stickers.push({
          name: '',
          id_display: '',
          package_name: '',
          qrCodeDataUrl
        });
      }
    } else {
      const customers = customerSvc.getAllCustomers(searchQuery, selectedRouterId, 'active');
      const targetCusts = (customers || []).slice(0, 100);

      for (const c of targetCusts) {
        const qrPayload = `${serverBaseUrl}/app/connect?cid=${encodeURIComponent(c.pppoe_username || c.id)}`;
        const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
          margin: 1,
          width: 250,
          errorCorrectionLevel: 'M'
        });

        stickers.push({
          name: c.name,
          id_display: `${c.pppoe_username || ('ID:' + c.id)}`,
          package_name: c.package_name || 'Reguler',
          qrCodeDataUrl
        });
      }
    }

    res.render('admin/onu_stickers', {
      company: company(),
      companyLogo: settings.company_logo || '',
      csPhone,
      mode,
      count,
      searchQuery,
      selectedRouterId,
      sidebarSelectedRouterId: selectedRouterId,
      sidebarRouterPage: '/admin/onu-stickers',
      routers,
      stickers
    });
  } catch (e) {
    logger.error(`[ONU Stickers] Error: ${e.message}`);
    res.status(500).send(`Gagal memuat stiker: ${e.message}`);
  }
});

router.get('/customers/:id/sticker-onu', requireAdminSession, async (req, res) => {
  try {
    const settings = getSettings();
    const customer = customerSvc.getCustomerById(req.params.id);
    if (!customer) return res.status(404).send('Pelanggan tidak ditemukan');

    const csPhone = settings.company_phone || settings.company_whatsapp || '08xxxxxxxxxx';
    const serverBaseUrl = `${req.protocol}://${req.get('host')}`;

    const qrPayload = `${serverBaseUrl}/app/connect?cid=${encodeURIComponent(customer.pppoe_username || customer.id)}`;
    const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
      margin: 1,
      width: 250,
      errorCorrectionLevel: 'M'
    });

    const stickers = [{
      name: customer.name,
      id_display: `${customer.pppoe_username || ('ID:' + customer.id)}`,
      package_name: customer.package_name || 'Reguler',
      qrCodeDataUrl
    }];

    res.render('admin/onu_stickers', {
      company: company(),
      companyLogo: settings.company_logo || '',
      csPhone,
      mode: 'customers',
      count: 1,
      searchQuery: '',
      selectedRouterId: null,
      routers: [],
      stickers
    });
  } catch (e) {
    res.status(500).send(`Gagal memuat stiker: ${e.message}`);
  }
});

// ─── CUSTOMERS ─────────────────────────────────────────────────────────────
// Pencarian pelanggan global Ctrl+K: SELECT sempit, tanpa NIK/password.
// Nomor HP utuh khusus Admin utama (keputusan Imam 2026-12-27);
// kasir tetap tersamar.
router.get('/api/global-search', requireAdminSession, requireSidebarMenuAccess('customers'), (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q.length < 2) return res.json({ customers: [] });
  const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
  try {
    const customers = db.prepare(`
      SELECT id, name, phone, pppoe_username, area, status FROM customers
      WHERE name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR pppoe_username LIKE ? ESCAPE '\\'
      ORDER BY name ASC LIMIT 8`).all(like, like, like)
      .map((c) => ({ id: c.id, name: c.name, href: moneyPolicy.globalSearchHref(c.id), phone: req.session?.isAdmin ? (c.phone || '') : '', phoneMasked: c.phone ? (req.session?.isAdmin ? String(c.phone) : String(c.phone).replace(/(\d{4})\d+(\d{3})$/, '$1•••$2')) : '', pppoe: c.pppoe_username || '', area: c.area || '', status: c.status || 'status belum terbaca' }));
    res.json({ customers });
  } catch (_) { res.status(500).json({ customers: null, error: 'Pencarian pelanggan gagal dimuat. Coba lagi.' }); }
});
router.get('/customers', requireAdminSession, requireSidebarMenuAccess('customers'), async (req, res) => {
  const { search = '', status: filterStatus = '', area: filterArea = '' } = req.query;
  // Hanya field aman ke HTML: password router & community/password OLT
  // tidak pernah ditanam (routers-data JSON / dropdown).
  const routers = mikrotikService.getAllRouters().map((r) => ({
    id: r.id, name: r.name, host: r.host, is_active: r.is_active
  }));
  const selectedRouterId = explicitPageRouterId(req, routers);
  let customers = withAdminPasswordDisplay(
    customerSvc.getAllCustomers(search, selectedRouterId, filterStatus, filterArea),
    req, ['pppoe_password', 'hotspot_password']);
  const exactCustomerId = Number(req.query.customer_id || 0);
  if (Number.isInteger(exactCustomerId) && exactCustomerId > 0) {
    // Dari pencarian global: tampilkan orang yang dipilih persis.
    const exact = customerSvc.getCustomerById(exactCustomerId);
    customers = exact ? withAdminPasswordDisplay([exact], req, ['pppoe_password', 'hotspot_password']) : [];
  }
  // Kasir: buang NIK/tanggal lahir/MAC/host router dari data
  // yang dikirim ke browser (bukan hanya sembunyi UI).
  const cashierView = Boolean(req.session?.isCashier && !req.session?.isAdmin);
  if (cashierView) {
    customers = customers.map((c) => { const x = { ...c };
      delete x.nik; delete x.birth_date; delete x.date_of_birth;
      delete x.mac_address; delete x.mac; return x; });
  }
  const stats = customerSvc.getCustomerStats();
  const packages = customerSvc.getAllPackages(selectedRouterId);
  const olts = oltSvc.getAllOlts().map((o) => ({ id: o.id, name: o.name, brand: o.brand }));
  const odps = odpSvc.getAllOdps();
  const collectors = withoutPassword(adminSvc.getAllCollectors());
  const areas = customerSvc.getAllCustomerAreas();
  const masterAreas = areaSvc.getAllAreas();

  let activeSessionsMap = new Map();
  try {
    activeSessionsMap = await mikrotikService.getAllActiveSessionsMap();
  } catch (e) {
    logger.warn('[Customers] Failed to fetch active sessions map:', e.message);
  }

  res.render('admin/customers', {
    title: 'Data Pelanggan', company: company(), activePage: 'customers',
    customers, stats, packages, routers: cashierView ? routers.map((r) => ({ id: r.id, name: r.name, is_active: r.is_active })) : routers, olts, odps, collectors: cashierView ? [] : collectors, areas, masterAreas, activeSessionsMap, search, filterStatus, filterArea, selectedRouterId,
    sidebarSelectedRouterId: selectedRouterId, sidebarRouterPage: '/admin/customers', msg: flashMsg(req),
    settings: { radius_enabled: getSetting('radius_enabled', '0') }
  });
});

router.post('/customers', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  // Idempotency persisten per dialog tambah pelanggan web:
  // submit ulang dialog yang sama tidak membuat pelanggan dobel.
  const custIdemKey = moneyPolicy.idempotencyKeyOf(req);
  if (!custIdemKey) {
    req.session._msg = { type: 'error', text: 'Form pelanggan kedaluwarsa. Muat ulang halaman lalu coba lagi.' };
    return res.redirect('/admin/customers');
  }
  const custIdemScope = 'web-customer-create:' + custIdemKey;
  let custIdemDone = false;
  let custEffectStarted = false;
  try {
    if (custIdemScope) {
      const fp = [req.body.name, req.body.phone, req.body.pppoe_username,
        req.body.package_id, req.body.connection_type,
        req.body.no_broadcast_tagihan || '0']
        .map(v => String(v || '').trim().toLowerCase()).join('|');
      const claim = moneyIdemStore.claim(custIdemScope, fp);
      if (claim.state === 'done') {
        req.session._msg = { type: 'warning', text: 'Pelanggan dari dialog ini sudah dibuat sebelumnya, tidak dibuat ulang.' };
        return res.redirect('/admin/customers');
      }
      // State klaim baru dari store adalah 'new' (bukan 'claimed'):
      // hanya pending/conflict yang ditolak, 'new' lanjut membuat.
      if (claim.state === 'pending') {
        req.session._msg = { type: 'warning', text: 'Pembuatan pelanggan yang sama sedang diproses. Tunggu, jangan simpan lagi.' };
        return res.redirect('/admin/customers');
      }
      if (claim.state === 'conflict') {
        req.session._msg = { type: 'warning', text: 'Isian dialog pelanggan berubah. Muat ulang daftar pelanggan lalu coba lagi.' };
        return res.redirect('/admin/customers');
      }
      if (claim.state !== 'new') {
        req.session._msg = { type: 'warning', text: 'Pembuatan pelanggan belum bisa dipastikan. Muat ulang daftar pelanggan.' };
        return res.redirect('/admin/customers');
      }
    }
    const connectionType = String(req.body.connection_type || 'pppoe').trim().toLowerCase() || 'pppoe';
    req.body.connection_type = connectionType;
    // Centang "Jangan kirim Broadcast Tagihan (tgl 28)": form web
    // mengirim penanda *_present; checkbox tidak dicentang tidak
    // ikut terkirim, jadi diterjemahkan eksplisit 0 di sini agar
    // melepas centang benar-benar tersimpan. Nilai tercentang
    // diteruskan apa adanya untuk divalidasi ketat service.
    if (req.body.no_broadcast_tagihan_present !== undefined) {
      if (req.body.no_broadcast_tagihan === undefined)
        req.body.no_broadcast_tagihan = '0';
      delete req.body.no_broadcast_tagihan_present;
    }

    if (connectionType !== 'pppoe') {
      // Buat pelanggan non-PPPoE: jangan simpan kredensial PPPoE
      // setengah-jadi (username kosong, password terisi).
      req.body.pppoe_username = '';
      req.body.pppoe_password = '';
    }
    if (connectionType !== 'static') req.body.static_ip = '';
    if (connectionType !== 'hotspot') {
      req.body.hotspot_username = '';
      req.body.hotspot_password = '';
      req.body.hotspot_profile = '';
    }

    const multiRouterMode = require('../utils/moneyStatus')
      .normalizeBooleanSetting('multi_router_mode',
        getSetting('multi_router_mode', 'disabled')).value === 'active';
    const defaultRouterId = multiRouterMode ? null : getSetting('default_router_id', null);

    if (connectionType === 'pppoe') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const username = String(req.body.pppoe_username || '').trim();
      const password = String(req.body.pppoe_password || '').trim();
      const remoteAddress = String(req.body.pppoe_remote_address || '').trim();
      
      req.body.pppoe_username = username;
      req.body.pppoe_password = password;
      req.body.pppoe_remote_address = remoteAddress;
      
      if (!username) throw new Error('PPPoE Username tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi PPPoE (fungsi isolir & profile management membutuhkan router)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? LIMIT 1').get(effectiveRouterId, username);
      if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);

      // Only validate against MikroTik if password is not provided (meaning it's from MikroTik list)
      if (!password) {
        let conn = null;
        try {
          conn = await mikrotikService.getConnection(effectiveRouterId);
          const results = await conn.client.menu('/ppp/secret')
            .where('service', 'pppoe')
            .where('name', username)
            .get();
          if (!Array.isArray(results) || results.length === 0) throw new Error('PPPoE Username tidak ditemukan di MikroTik');
        } finally {
          if (conn && conn.api) conn.api.close();
        }
      }
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'static') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const staticIp = String(req.body.static_ip || '').trim();
      req.body.static_ip = staticIp;
      if (!staticIp) throw new Error('Static IP tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Static IP (untuk management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND static_ip = ? LIMIT 1').get(effectiveRouterId, staticIp);
      if (existing) throw new Error(`Static IP sudah dipakai pelanggan lain: ${existing.name}`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'hotspot') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const username = String(req.body.hotspot_username || '').trim();
      req.body.hotspot_username = username;
      if (!username) throw new Error('Hotspot Username tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Hotspot (untuk user management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND hotspot_username = ? LIMIT 1').get(effectiveRouterId, username);
      if (existing) throw new Error(`Hotspot Username sudah dipakai pelanggan lain: ${existing.name}`);

      const password = String(req.body.hotspot_password || '').trim() || username;
      req.body.hotspot_password = password;

      let profile = String(req.body.hotspot_profile || '').trim();
      if (!profile && req.body.package_id) {
        const pkg = customerSvc.getPackageById(req.body.package_id);
        if (pkg) profile = String(pkg.name || '').trim();
      }
      req.body.hotspot_profile = profile;
      if (!profile) throw new Error('Hotspot User Profile tidak boleh kosong');

      const profs = await mikrotikService.getHotspotUserProfiles(effectiveRouterId);
      const ok = Array.isArray(profs) && profs.some(p => String(p?.name || '').trim() === profile);
      if (!ok) throw new Error(`Hotspot User Profile "${profile}" tidak ditemukan di MikroTik`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    const radiusEnabled = getSetting('radius_enabled', '0') === '1';
    // Ketika RADIUS offline, paksa is_radius = 0 (MikroTik mode) agar secret SELALU dibuat ke MikroTik
    const isRadius = radiusEnabled ? (req.body.is_radius !== undefined ? (Number(req.body.is_radius) === 1 ? 1 : 0) : 0) : 0;
    req.body.is_radius = isRadius;

    moneyIdemStore.beginEffect(custIdemScope); custEffectStarted = true;
    req.body._syncMikrotik = true;
    const insertedCust = await customerSvc.createCustomer(req.body);
    let custSyncError = insertedCust && insertedCust.syncError ? String(insertedCust.syncError) : '';
    const custSyncWarning = insertedCust && insertedCust.syncWarning ? String(insertedCust.syncWarning) : '';
    if (custIdemScope) {
      moneyIdemStore.complete(custIdemScope,
        { customerId: Number(insertedCust?.lastInsertRowid || insertedCust) || null });
      custIdemDone = true;
    }
    
    // Sinkron secret PPPoE: customerService (await di atas), syncError jujur.
    if (connectionType === 'hotspot' && req.body.hotspot_username) {
      const disabled = String(req.body.status || 'active').toLowerCase() !== 'active';
      try {
        await mikrotikService.upsertHotspotUser({
          username: String(req.body.hotspot_username || '').trim(),
          password: String(req.body.hotspot_password || '').trim(),
          profile: String(req.body.hotspot_profile || '').trim(),
          macAddress: String(req.body.mac_address || '').trim(),
          disabled
        }, req.body.router_id ? Number(req.body.router_id) : null);
      } catch (mErr) {
        console.error('Mikrotik sync error (create hotspot):', mErr); custSyncError = (custSyncError ? custSyncError + ' ' : '') + 'Hotspot: ' + mErr.message;
      }
    }

    req.session._msg = custSyncError ? { type: 'warning', text: `Pelanggan "${req.body.name}" tersimpan, TETAPI sinkron MikroTik gagal: ${custSyncError}` } : { type: 'success', text: `Pelanggan "${req.body.name}" berhasil ditambahkan.` + (custSyncWarning ? ' ' + custSyncWarning : '') };
  } catch (e) {
    if (custIdemDone) {
      req.session._msg = { type: 'warning', text: 'Pelanggan sudah ditambahkan. Jangan simpan lagi; periksa daftar pelanggan.' };
    } else {
      if (definiteNoEffectError(e) || !custEffectStarted) {
        moneyIdemStore.releaseProvenNoEffect(custIdemScope,
          !custEffectStarted ? 'validasi gagal sebelum pelanggan dibuat' : 'guard terbukti tanpa efek: ' + e.message);
      }
      req.session._msg = { type: 'error', text: 'Gagal menambahkan pelanggan: ' + e.message };
    }
  }
  res.redirect('/admin/customers');
});

router.post('/customers/:id/update', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const customerId = Number(req.params.id);
    const connectionType = String(req.body.connection_type || 'pppoe').trim().toLowerCase() || 'pppoe';
    req.body.connection_type = connectionType;
    // Centang "Jangan kirim Broadcast Tagihan (tgl 28)": form web
    // mengirim penanda *_present; checkbox tidak dicentang tidak
    // ikut terkirim, jadi diterjemahkan eksplisit 0 di sini agar
    // melepas centang benar-benar tersimpan. Nilai tercentang
    // diteruskan apa adanya untuk divalidasi ketat service.
    if (req.body.no_broadcast_tagihan_present !== undefined) {
      if (req.body.no_broadcast_tagihan === undefined)
        req.body.no_broadcast_tagihan = '0';
      delete req.body.no_broadcast_tagihan_present;
    }

    if (connectionType !== 'pppoe') {
      // Ganti tipe koneksi tidak menghapus kredensial PPPoE
      // tersimpan: field tidak dikirim = nilai lama utuh, jadi
      // kembali ke PPPoE username+password tetap terbaca.
      delete req.body.pppoe_username;
      delete req.body.pppoe_password;
    }
    if (connectionType !== 'static') req.body.static_ip = '';
    if (connectionType !== 'hotspot') {
      req.body.hotspot_username = '';
      req.body.hotspot_password = '';
      req.body.hotspot_profile = '';
    }

    const multiRouterMode = require('../utils/moneyStatus')
      .normalizeBooleanSetting('multi_router_mode',
        getSetting('multi_router_mode', 'disabled')).value === 'active';
    const defaultRouterId = multiRouterMode ? null : getSetting('default_router_id', null);

    if (connectionType === 'pppoe') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      let username = String(req.body.pppoe_username || '').trim();
      if (!username) {
        // Form edit kosong (mis. autofill browser mengosongkan)
        // tidak boleh menghapus/menukar secret: pakai nama
        // pengguna tersimpan pelanggan ini persis apa adanya.
        const prevCust = customerSvc.getCustomerById(customerId);
        username = String((prevCust && prevCust.pppoe_username) || '').trim();
      }
      req.body.pppoe_username = username;
      if (!username) throw new Error('Nama pengguna PPPoE belum terisi di database. Isi persis nama secret MikroTik pelanggan ini; jangan menebak dari nama/tag.');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi PPPoE (fungsi isolir & profile management membutuhkan router)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? AND id != ? LIMIT 1').get(effectiveRouterId, username, customerId);
      if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);

      let conn = null;
      try {
        conn = await mikrotikService.getConnection(effectiveRouterId);
        const results = await conn.client.menu('/ppp/secret')
          .where('service', 'pppoe')
          .where('name', username)
          .get();
        if (!Array.isArray(results) || results.length === 0) throw new Error('PPPoE Username tidak ditemukan di MikroTik');
      } finally {
        if (conn && conn.api) conn.api.close();
      }
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'static') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const staticIp = String(req.body.static_ip || '').trim();
      req.body.static_ip = staticIp;
      if (!staticIp) throw new Error('Static IP tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Static IP (untuk management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND static_ip = ? AND id != ? LIMIT 1').get(effectiveRouterId, staticIp, customerId);
      if (existing) throw new Error(`Static IP sudah dipakai pelanggan lain: ${existing.name}`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'hotspot') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const username = String(req.body.hotspot_username || '').trim();
      req.body.hotspot_username = username;
      if (!username) throw new Error('Hotspot Username tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Hotspot (untuk user management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND hotspot_username = ? AND id != ? LIMIT 1').get(effectiveRouterId, username, customerId);
      if (existing) throw new Error(`Hotspot Username sudah dipakai pelanggan lain: ${existing.name}`);

      const password = String(req.body.hotspot_password || '').trim();
      req.body.hotspot_password = password; // kosong diputuskan di bawah (tetap / = username baru)

      let profile = String(req.body.hotspot_profile || '').trim();
      if (!profile && req.body.package_id) {
        const pkg = customerSvc.getPackageById(req.body.package_id);
        if (pkg) profile = String(pkg.name || '').trim();
      }
      req.body.hotspot_profile = profile;
      if (!profile) throw new Error('Hotspot User Profile tidak boleh kosong');

      const profs = await mikrotikService.getHotspotUserProfiles(effectiveRouterId);
      const ok = Array.isArray(profs) && profs.some(p => String(p?.name || '').trim() === profile);
      if (!ok) throw new Error(`Hotspot User Profile "${profile}" tidak ditemukan di MikroTik`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    const radiusEnabled = getSetting('radius_enabled', '0') === '1';
    // Ketika RADIUS offline, paksa is_radius = 0 (MikroTik mode) agar secret SELALU ada di MikroTik
    const isRadius = radiusEnabled ? (req.body.is_radius !== undefined ? (Number(req.body.is_radius) === 1 ? 1 : 0) : 0) : 0;
    req.body.is_radius = isRadius;

    // Get old customer data to detect username changes
    const oldCustomer = customerSvc.getCustomerById(customerId);
    // Password tidak ditanam di halaman edit: kosong = tetap pakai tersimpan.
    // Hotspot: username berubah + password kosong = sama dengan username baru
    // (perilaku lama), username sama + kosong = password lama dipertahankan.
    {
      const oldCustForSecret = oldCustomer;
      if (connectionType === 'pppoe' && !String(req.body.pppoe_password || '').trim()) {
        req.body.pppoe_password = oldCustForSecret ? (oldCustForSecret.pppoe_password || '') : '';
      }
      if (connectionType === 'hotspot' && !String(req.body.hotspot_password || '').trim()) {
        const oldHotspotUsername = oldCustForSecret ? String(oldCustForSecret.hotspot_username || '').trim() : '';
        req.body.hotspot_password = (oldHotspotUsername && oldHotspotUsername === String(req.body.hotspot_username || '').trim())
          ? (oldCustForSecret.hotspot_password || oldHotspotUsername)
          : String(req.body.hotspot_username || '').trim();
      }
    }

    // Audit41: edit web status/paket/tanggal isolir wajib
    // konfirmasi+maintenance+audit (ditegakkan service).
    req.body._requireMoneyConfirm = true;
    req.body._actor_type = 'admin';
    req.body._actor_name = req.session.adminUser || 'Admin';
    req.body._syncMikrotik = true;
    const updatedCust = await customerSvc.updateCustomer(req.params.id, req.body);
    let custSyncError = updatedCust && updatedCust.syncError ? String(updatedCust.syncError) : '';
    const custSyncWarning = updatedCust && updatedCust.syncWarning ? String(updatedCust.syncWarning) : '';
    
    // Sinkron secret PPPoE: customerService (await di atas), syncError jujur.
    if (connectionType === 'hotspot' && req.body.hotspot_username) {
      try {
        const oldUsername = oldCustomer ? String(oldCustomer.hotspot_username || '').trim() : '';
        const newUsername = String(req.body.hotspot_username || '').trim();
        const oldRouterIdForOldUser = oldCustomer ? oldCustomer.router_id : null;
        const oldEffectiveRouterId = oldCustomer ? customerSvc.getEffectiveRouterId(oldRouterIdForOldUser) : null;
        
        // If username changed, handle old one first
        if (oldUsername && oldUsername !== newUsername && oldEffectiveRouterId) {
          try {
            logger.info(`[Update] Hotspot username changed: "${oldUsername}" → "${newUsername}" for customer ${customerId}`);
            const oldUser = await mikrotikService.getHotspotUserByName(oldUsername, oldEffectiveRouterId);
            if (oldUser && (oldUser.id || oldUser['.id'])) {
              const userId = oldUser['.id'] || oldUser.id;
              await mikrotikService.deleteHotspotUser(userId, oldEffectiveRouterId);
              logger.info(`[Update] Deleted old Hotspot user: ${oldUsername} from router ${oldEffectiveRouterId}`);
            }
          } catch (err) {
            logger.warn(`[Update] Failed to delete old Hotspot user ${oldUsername}: ${err.message}`);
          }
        }
        
        // Now handle new username
        const disabled = String(req.body.status || 'active').toLowerCase() !== 'active';
        await mikrotikService.upsertHotspotUser({
          username: newUsername,
          password: String(req.body.hotspot_password || '').trim(),
          profile: String(req.body.hotspot_profile || '').trim(),
          macAddress: String(req.body.mac_address || '').trim(),
          disabled
        }, req.body.router_id ? Number(req.body.router_id) : null);
      } catch (mErr) {
        logger.warn(`[Update] Mikrotik sync error (update hotspot): ${mErr.message}`); custSyncError = (custSyncError ? custSyncError + ' ' : '') + 'Hotspot: ' + mErr.message;
      }
    }

    req.session._msg = custSyncError ? { type: 'warning', text: 'Data pelanggan tersimpan, TETAPI sinkron MikroTik gagal: ' + custSyncError } : { type: 'success', text: 'Data pelanggan berhasil diperbarui.' + (custSyncWarning ? ' ' + custSyncWarning : '') };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui: ' + e.message };
  }
  res.redirect('/admin/customers');
});

router.post('/customers/delete-bulk', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const rawIds42 = Array.isArray(req.body.customer_ids)
      ? req.body.customer_ids : [req.body.customer_ids];
    const ids42 = rawIds42.map((v) => strictId42(v, 'ID pelanggan'));
    if (!ids42.length || new Set(ids42).size !== ids42.length)
      throw new Error('Daftar pelanggan kosong/duplikat; tidak ada yang dinonaktifkan.');
    guardMoneyChange42(req, 'nonaktifkan pelanggan massal', { status: true });
    let out42;
    tx42(() => {
      out42 = customerSvc.bulkDeactivateCustomers(ids42);
      auditMoney42(req, 'CUSTOMER_BULK_DEACTIVATE', 'customer',
        ids42.join(','), { customerIds: ids42, changes: out42.changes,
          alreadyInactive: out42.alreadyInactive,
          rows: out42.rows, historyPreserved: true });
    });
    const net42 = await out42.syncPromise;
    req.session._msg = net42 && net42.syncError
      ? { type: 'warning', text: `${out42.changes} pelanggan dinonaktifkan di database, TETAPI MikroTik gagal memutus layanan: ${net42.syncError}. Retry otomatis dijadwalkan; tagihan/saldo/riwayat tetap utuh.` }
      : { type: 'success',
        text: `${out42.changes} pelanggan dinonaktifkan dan layanan terputus (offline)` +
          (out42.alreadyInactive ? `, ${out42.alreadyInactive} sudah nonaktif` : '') +
          '. Tagihan/saldo/riwayat tetap utuh, akun MikroTik tidak dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal nonaktifkan massal: ' + e.message };
  }
  res.redirect('/admin/customers');
});

router.post('/customers/:id/delete', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const out42 = softDeletePerson42(req, { table: 'customers',
      id: req.params.id, label: 'pelanggan', entityType: 'customer',
      deactivate: (id) => customerSvc.deactivateCustomer(id) });
    const net42 = await out42.syncPromise;
    req.session._msg = net42 && net42.syncError
      ? { type: 'warning', text: 'Pelanggan dinonaktifkan di database, TETAPI MikroTik gagal memutus layanan: ' + net42.syncError + '. Retry otomatis dijadwalkan; tagihan/saldo/riwayat tetap utuh.' }
      : { type: 'success', text: out42.alreadyInactive
        ? 'Pelanggan sudah nonaktif dan layanan terputus (offline); tagihan/saldo/riwayat tetap utuh.'
        : 'Pelanggan dinonaktifkan dan layanan terputus (offline); tagihan/saldo/riwayat tetap utuh, akun MikroTik tidak dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/customers');
});
// Hapus pelanggan PERMANEN (keputusan Imam 2026-12-25). Admin saja,
// konfirmasi ketik nama, secret PPPoE MikroTik dihapus terverifikasi,
// riwayat tagihan ikut terhapus dari laporan (arsip snapshot permanen
// disimpan). Jalur Nonaktifkan di atas tidak berubah makna.
router.post('/customers/:id/delete-permanent', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    if (!req.session?.isAdmin) throw new Error('Hanya Admin yang dapat menghapus pelanggan permanen.');
    const id = strictId42(req.params.id, 'ID pelanggan');
    guardMoneyChange42(req, 'hapus permanen pelanggan', { delete_permanent: true });
    const out = await customerPermanentDelete.deleteCustomerPermanent({
      db, id,
      confirmName: req.body?.confirm_name,
      actor: req.session.adminUser || 'Admin',
      deleteSecretVerified: (u, r) => mikrotikService.deletePppoeSecretVerified(u, r),
      getEffectiveRouterId: () => customerSvc.getEffectiveRouterId(null),
      assertMaintenance: () => require('../services/moneyAudit34Service').assertNotMaintenance(db, 'hapus permanen pelanggan'),
      audit: (txDb, info) => auditMoney42(req, 'CUSTOMER_DELETE_PERMANENT', 'customer', info.id, {
        name: info.name, pppoe_username: info.username || null, counts: info.counts,
        mikrotik: info.mikrotik, archiveId: info.archiveId, historyDeleted: true, via: 'web' }),
    });
    req.session._msg = { type: 'success', text: out.alreadyDeleted
      ? `Pelanggan ${out.name} sudah terhapus permanen sebelumnya.`
      : `Pelanggan ${out.name} terhapus permanen. Secret PPPoE MikroTik ${out.mikrotik?.secretRemoved ? 'terhapus' : (out.mikrotik?.alreadyAbsent ? 'memang sudah tidak ada' : 'tidak ada username')}; riwayat tagihan ikut terhapus dari laporan, arsip snapshot tersimpan.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus permanen: ' + e.message };
  }
  res.redirect('/admin/customers');
});
router.post('/customers/:id/topup', requireAdminSession, async (req, res) => {
  try {
    const custId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0;
    if (!custId) throw new Error('ID pelanggan tidak valid');
    const gate = moneyPolicy.validateCustomerBalanceAction({
      role: sessionRole(req), action: req.body.action_type || 'add', amount: req.body.amount
    });
    if (!gate.ok) throw new Error(gate.message);
    const amount = gate.amount;
    const actionType = gate.action;
    const note = req.body.note ? String(req.body.note).trim() : '';
    const sendWhatsApp = req.body.send_wa === 'on' || req.body.send_wa === 'true' || req.body.send_wa === true;
    const actorName = req.session?.isCashier ? resolvePaidByName(req, 'Kasir') : (req.session.adminUser || 'Admin');
    if (!custId) throw new Error('Pelanggan tidak valid.');
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    if (!idemKey) throw new Error('Form saldo kedaluwarsa. Muat ulang halaman lalu coba lagi.');
    const idemScope = 'web-customer-balance:' + idemKey;
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, custId + ':' + actionType + ':' + amount);
      if (claim.state === 'done' || claim.state === 'pending') {
        req.session._msg = { type: 'success', text: 'Perubahan saldo ini sudah diproses. Saldo tidak diubah dua kali.' };
        return res.redirect('/admin/customers');
      }
      if (claim.state === 'conflict') throw new Error('Form saldo berubah. Muat ulang halaman lalu coba lagi.');
    }
    // Audit33 F7+S8: reservasi batas harian kasir ATOMIK sebelum
    // efek; penolakan batas terbukti tanpa efek melepas klaim
    // idempotency (tidak menggantung) + reservasi.
    const cashierKey = req.session?.isCashier && !req.session?.isAdmin
      ? String(req.session.cashierId || actorName) : null;
    const cashierReserveKey = cashierKey && actionType === 'add'
      ? 'cashier-balance:' + idemScope : null;
    if (cashierReserveKey) {
      try {
        require('../services/moneyAudit32Service').reserveCashierMoney(db, {
          cashierKey, kind: 'customer_balance', amount,
          entityType: 'customer', entityId: custId, dedupeKey: cashierReserveKey,
          note: actorName });
      } catch (limitErr) {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope,
          'batas harian kasir ditolak sebelum efek: ' + limitErr.message);
        throw limitErr;
      }
    }
    let result;
    let idemEffectDone = false;
    try {
      if (idemScope) moneyIdemStore.beginEffect(idemScope);
      result = await customerSvc.topupCustomerBalance(custId, amount, note, actorName, actionType, sendWhatsApp);
      if (cashierReserveKey) {
        try { require('../services/moneyAudit32Service')
          .confirmCashierReservation(db, cashierReserveKey); } catch (_) {}
      }
      idemEffectDone = true;
    } catch (topupErr) {
      if (definiteNoEffectError(topupErr)) {
        if (cashierReserveKey) {
          try { require('../services/moneyAudit32Service')
            .releaseCashierReservation(db, cashierReserveKey, true); } catch (_) {}
        }
        if (idemScope) {
          moneyIdemStore.releaseProvenNoEffect(idemScope, 'guard atomik saldo terbukti tanpa efek: ' + topupErr.message);
        }
      }
      throw topupErr;
    }
    if (idemScope) moneyIdemStore.complete(idemScope, { ok: true, after: result.after });
    const actionText = actionType === 'deduct' ? 'dipotong' : 'ditambahkan';
    req.session._msg = {
      type: 'success',
      text: `Saldo pelanggan ${result.customer?.name || ''} berhasil ${actionText} Rp ${Number(result.actualAmount ?? amount).toLocaleString('id-ID')}. Sisa saldo: Rp ${result.after.toLocaleString('id-ID')}`
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal kelola saldo: ' + e.message };
  }
  res.redirect('/admin/customers');
});


router.post('/customers/:id/disconnect', requireAdminSession, async (req, res) => {
  try {
    const custId = Number(req.params.id);
    const customer = customerSvc.getCustomerById(custId);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');

    const pppoeUser = String(customer.pppoe_username || '').trim();
    const hotspotUser = String(customer.hotspot_username || '').trim();
    const username = pppoeUser || hotspotUser || String(customer.name || '').trim();

    let kicked = false;
    if (pppoeUser) {
      kicked = await mikrotikService.kickPppoeUser(pppoeUser, customer.router_id);
    } else if (hotspotUser) {
      kicked = await mikrotikService.kickHotspotUser(hotspotUser, customer.router_id);
    } else if (username) {
      kicked = await mikrotikService.kickPppoeUser(username, customer.router_id) || await mikrotikService.kickHotspotUser(username, customer.router_id);
    }

    if (kicked) {
      req.session._msg = { type: 'success', text: `Sesi koneksi aktif untuk "${customer.name}" berhasil diputus dari MikroTik.` };
    } else {
      req.session._msg = { type: 'error', text: `Sesi aktif untuk "${customer.name}" tidak ditemukan di MikroTik atau gagal diputus.` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memutus koneksi: ' + (e.message || String(e)) };
  }
  res.redirect('/admin/customers');
});

// ─── EXPORT/IMPORT CUSTOMERS ──────────────────────────────────────
router.get('/customers/export', requireAdminSession, requireSidebarMenuAccess('customers'), (req, res) => {
  try {
    const customers = customerSvc.getAllCustomers();
    const data = customers.map(c => ({
      'ID': c.id,
      'NIK': c.nik || '',
      'Nama': c.name,
      'Telepon': c.phone,
      'Email': c.email || '',
      'Alamat': c.address,
      'Area': c.area || '',
      'Paket': c.package_name || '-',
      'Router': c.router_name || '-',
      'Tipe Koneksi': c.connection_type || 'pppoe',
      'Tag ONU': c.genieacs_tag,
      'PPPoE Username': c.pppoe_username,
      'Hotspot Username': c.hotspot_username || '',
      'Static IP': c.static_ip || '',
      'Isolir Profile': c.isolir_profile,
      'Status': c.status,
      'Tanggal Pasang': c.install_date,
      'Auto Isolir': moneyStatus42.parseMoneyBoolean(c.auto_isolate) === true ? 'YA' : moneyStatus42.parseMoneyBoolean(c.auto_isolate) === false ? 'TIDAK' : 'BELUM TERBACA', // Audit46 #6
      'Tgl Isolir': c.isolate_day,
      'ODP': c.odp_name || '-',
      'Latitude': c.lat || '',
      'Longitude': c.lng || '',
      'Catatan': c.notes
    }));

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Pelanggan');
    
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename=daftar_pelanggan.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) {
    logger.error('Export error:', e);
    res.status(500).send('Gagal export data.');
  }
});

router.post('/customers/import', requireAdminSession, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) throw new Error('File tidak ditemukan');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws);
    const { normalizeImportRow, mergeImportWithExisting, findExistingCustomer } =
      require('../utils/customerImport');
    const packages = customerSvc.getAllPackages();
    const odps = odpSvc.getAllOdps();
    const routers = mikrotikService.getAllRouters();
    let created = 0, updated = 0, skipped = 0;
    let syncOk = 0, syncFailed = 0, syncSkipped = 0, auditFailed = 0;
    const skipReasons = [];
    const syncFailReasons = [];
    const actor = invoiceAdminActor(req);
    for (const row of rows) {
      const cleanRow = {};
      Object.keys(row).forEach(key => { cleanRow[key.trim()] = row[key]; });
      const norm = normalizeImportRow(cleanRow, { packages, odps, routers });
      if (!norm.ok) { skipped++; if (skipReasons.length < 5) skipReasons.push(norm.reason); continue; }
      // Satu baris gagal (termasuk konfirmasi uang yang belum
      // diberikan) tidak menggagalkan baris lain; alasan dicatat
      // apa adanya di hasil akhir.
      try {
        // Dedupe: ID lama, atau username PPPoE sama pada router sama.
        // Data lama digabung agar kolom kosong (termasuk password)
        // tidak mengosongkan nilai tersimpan.
        const existingList = customerSvc.getAllCustomers();
        const existing = findExistingCustomer(norm.id, norm.data, existingList);
        let customerId = null;
        let action = null;
        let fallbackRow = null;
        if (existing) {
          const merged = mergeImportWithExisting(norm.data, existing);
          // Jalur edit mewajibkan konfirmasi uang untuk perubahan
          // status/paket/tanggal+saklar isolir/reset promo/masa
          // aktif; impor tidak melonggarkannya. Konfirmasi hanya
          // dari field form impor (confirm_money_settings), tidak
          // pernah dianggap ada. Baris sensitif tanpa konfirmasi
          // dilewati beralasan, data lama tidak diubah.
          merged._requireMoneyConfirm = true;
          merged._actor_type = actor.type;
          merged._actor_name = actor.name;
          merged.confirm_money_settings = req.body?.confirm_money_settings;
          customerSvc.updateCustomer(existing.id, merged);
          customerId = existing.id;
          action = 'CUSTOMER_IMPORT_UPDATE';
          fallbackRow = merged;
          updated++;
        } else {
          const inserted = customerSvc.createCustomer(norm.data);
          customerId = Number(inserted?.lastInsertRowid) || null;
          action = 'CUSTOMER_IMPORT_CREATE';
          fallbackRow = norm.data;
          created++;
        }
        // Sinkron MikroTik per pelanggan dari baris tersimpan
        // akhir (gabungan/default sudah diterapkan). Gagal sinkron
        // tidak membatalkan pelanggan dan tidak menghentikan
        // impor; dihitung + disebut alasannya di hasil.
        let fresh = null;
        try {
          fresh = customerId ? customerSvc.getCustomerById(customerId) : null;
        } catch (_) { fresh = null; }
        const sync = await syncImportedCustomerToMikrotik(
          fresh || { ...fallbackRow, id: customerId });
        if (sync.status === 'synced') syncOk++;
        else if (sync.status === 'failed') {
          syncFailed++;
          logger.warn('[Import] Sinkron MikroTik pelanggan ' +
            (norm.data.name || customerId) + ' gagal: ' + sync.reason);
          if (syncFailReasons.length < 5) {
            syncFailReasons.push((norm.data.name || ('#' + customerId)) +
              ': ' + sync.reason);
          }
        } else syncSkipped++;
        // Audit per pelanggan dengan aktor sesi; tanpa password/
        // NIK/nomor HP di detail.
        const audited = auditActorAction(req, action, 'customer',
          customerId, {
            customerName: norm.data.name || '',
            source: 'import_excel',
            connectionType: (fresh && fresh.connection_type) ||
              norm.data.connection_type || 'pppoe',
            routerId: (fresh && fresh.router_id) ??
              norm.data.router_id ?? null,
            pppoeUsername: (fresh && fresh.pppoe_username) ||
              norm.data.pppoe_username || '',
            mikrotikSync: sync.status,
            mikrotikSyncReason: sync.reason || null,
            mikrotikProfile: sync.profile || null
          });
        if (!audited) auditFailed++;
      } catch (rowErr) {
        skipped++;
        if (skipReasons.length < 5) {
          skipReasons.push((norm.data.name ? norm.data.name + ': ' : '') +
            String((rowErr && rowErr.message) || rowErr).slice(0, 200));
        }
      }
    }
    const summaryAudited = auditActorAction(req, 'CUSTOMER_IMPORT',
      'customer', null, {
        source: 'import_excel', totalRows: rows.length,
        created, updated, skipped,
        mikrotikSynced: syncOk, mikrotikSyncFailed: syncFailed,
        mikrotikSyncSkipped: syncSkipped,
        skipReasons, syncFailReasons
      });
    if (!summaryAudited) auditFailed++;
    req.session._msg = {
      type: (skipped || syncFailed || auditFailed) ? 'warning' : 'success',
      text: `Impor pelanggan selesai: ${created} baru, ${updated} diperbarui, ${skipped} dilewati` +
        (skipReasons.length ? ` (${skipReasons.join('; ')})` : '') +
        `. Sinkron MikroTik: ${syncOk} berhasil, ${syncFailed} gagal, ${syncSkipped} dilewati` +
        (syncFailReasons.length ? ` (${syncFailReasons.join('; ')})` : '') +
        (auditFailed ? `. Audit log gagal dicatat untuk ${auditFailed} catatan.` : '') +
        '. Password lama tidak dikosongkan; ekspor tetap tanpa password.' };
  } catch (e) {
    logger.error('Import error:', e);
    req.session._msg = { type: 'error', text: 'Gagal impor: ' + e.message };
  }
  res.redirect('/admin/customers');
});

// Cek sinkron PPPoE BACA-SAJA: tidak mengubah MikroTik, tanpa password.
router.get('/api/customers/pppoe-sync-check', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const routerId = req.query.routerId ? Number(req.query.routerId) : null;
    const customers = customerSvc.getAllCustomers('', routerId);
    let secrets = [], readable = true;
    try {
      secrets = await mikrotikService.getPppoeSecrets(routerId);
      // getPppoeSecrets mengembalikan [] saat error; kosong padahal ada
      // pelanggan PPPoE = belum terbaca, bukan "semua secret hilang".
      if (!Array.isArray(secrets) || (!secrets.length &&
          customers.some(c => c.pppoe_username))) readable = false;
    } catch (_) { readable = false; }
    const { checkPppoeSync } = require('../utils/pppoeSyncCheck');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: checkPppoeSync(customers, secrets || [], { readable, routerId }) });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Cek sinkron PPPoE belum bisa dijalankan.' });
  }
});

router.post('/customers/:id/isolate', requireAdminSession, async (req, res) => {
  try {
    const isoRes = await customerSvc.suspendCustomer(req.params.id, { manual: true });
    const customer = customerSvc.getCustomerById(req.params.id);
    req.session._msg = isoRes && isoRes.isolated
      ? { type: 'success', text: `Pelanggan "${customer.name}" berhasil di-isolir manual.` }
      : { type: 'error', text: 'Isolir belum penuh: ' + ((isoRes && isoRes.message) || 'periksa MikroTik manual.') };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal isolir: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/customers/:id/unisolate', requireAdminSession, async (req, res) => {
  try {
    // Audit39 #2: buka isolir manual ditahan selama maintenance
    // (aktivasi otomatis sesudah bayar tidak lewat rute ini).
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'aktivasi pelanggan manual');
    const customer = customerSvc.getCustomerById(req.params.id);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');
    // Anomali 26 Des #4: buka manual = AKTIF (bukan ditangguhkan
    // lolos cron); hanya tunggakan jatuh tempo yang relevan.
    const dueUnpaid = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND (period_year*12+period_month) <= (CAST(strftime('%Y', NOW_LOCAL()) AS INTEGER)*12+CAST(strftime('%m', NOW_LOCAL()) AS INTEGER))").get(req.params.id)?.cnt || 0;
    const targetStatus = 'active';
    const act42 = require('../utils/activateResult')
      .interpretActivateResult(
        await customerSvc.activateCustomer(req.params.id, targetStatus));
    const statusLabel = dueUnpaid > 0
      ? 'AKTIF (masih ada tunggakan jatuh tempo; cron isolir berikutnya bisa mengisolir lagi)'
      : 'AKTIF';
    req.session._msg = act42.ok
      ? { type: 'success', text: `Layanan pelanggan "${customer.name}" berhasil diaktifkan kembali (${statusLabel}).` }
      : { type: 'warning', text: `Buka isolir "${customer.name}" belum terbukti: ${act42.message}` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal aktivasi: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/customers/:id/billing/generate', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { month, year } = req.body;
    // Ketat: nilai mentah diteruskan, billingService menolak
    // "12abc"/"12.0" (parseInt longgar tidak dipakai lagi).
    const result = billingSvc.generateInvoiceForCustomer(req.params.id, month, year);
    const periodText = `${result.month}/${result.year}`;
    if (result.zeroPaid) {
      req.session._msg = { type: 'success', text: `Tagihan Rp0 untuk "${result.customerName}" periode ${periodText} ditandai lunas agar tidak macet.` };
    } else if (result.created) {
      req.session._msg = { type: 'success', text: `Tagihan berhasil dibuat untuk "${result.customerName}" periode ${periodText}.` };
    } else {
      req.session._msg = { type: 'success', text: `Tagihan sudah ada untuk "${result.customerName}" periode ${periodText}.` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal generate tagihan: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/customers/:id/billing/reset-promo-cycles', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    // Audit41: konfirmasi server (dialog UI mengirim field ini),
    // maintenance+audit di service.
    if (!['1', 'true', 'on', 'yes'].includes(String(req.body?.confirm_money_settings || '').trim().toLowerCase()))
      throw new Error('Reset siklus promo wajib konfirmasi pengaturan pembayaran (confirm_money_settings). Counter lama tidak diubah.');
    const r = customerSvc.resetPromoCyclesUsed(req.params.id, invoiceAdminActor(req));
    if (!r.changes) {
      req.session._msg = { type: 'error', text: 'Pelanggan tidak ditemukan.' };
    } else {
      const c = customerSvc.getCustomerById(req.params.id);
      req.session._msg = { type: 'success', text: `Counter promo untuk "${c ? c.name : req.params.id}" di-reset (siklus promo dihitung ulang dari awal).` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message || String(e) };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/customers/:id/billing/install-prorata', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    if (!['1', 'true', 'on', 'yes'].includes(String(req.body?.confirm_money_settings || '').trim().toLowerCase()))
      throw new Error('Tagihan susulan prorata wajib konfirmasi pengaturan pembayaran (confirm_money_settings). Tagihan tidak dibuat.');
    const out = billingSvc.createInstallProrataCatchUpInvoice(req.params.id, invoiceAdminActor(req));
    req.session._msg = {
      type: 'success',
      text: `Tagihan susulan prorata untuk "${out.customerName}" periode ${String(out.periodMonth).padStart(2, '0')}/${out.periodYear} sebesar Rp ${Number(out.amount).toLocaleString('id-ID')} (${out.billableDays}/${out.daysInMonth} hari).`
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message || String(e) };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/customers/:id/billing/pay', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  let payScope = null;
  let payEffectStarted = false;
  try {
    const { month, months, year, paid_by_name, notes } = req.body;
    const y = /^\d+$/.test(String(year ?? '').trim()) ? Number(year) : NaN;
    if (!Number.isSafeInteger(y)) throw new Error('Tahun tidak valid.');
    const paidBy = resolvePaidByName(req, paid_by_name);
    // Audit42 #7: daftar bulan rusak/duplikat ditolak SEMUA
    // sebelum klaim idempotency/efek apa pun.
    let monthList42 = null;
    if (months != null) {
      const rawMonths42 = Array.isArray(months) ? months : [months];
      monthList42 = rawMonths42.map((m) =>
        /^\d+$/.test(String(m ?? '').trim()) ? Number(m) : NaN);
      if (!rawMonths42.length ||
          monthList42.some((m) => !Number.isInteger(m) || m < 1 || m > 12) ||
          new Set(monthList42).size !== monthList42.length) {
        throw new Error('Daftar bulan tidak valid atau duplikat; seluruh pembayaran multi-bulan ditolak, tidak ada bulan yang dibayar.');
      }
    }
    const customer = customerSvc.getCustomerById(req.params.id);
    // Idempotency form web: satu kunci per dialog; submit ulang
    // kunci sama tidak membayar/WA dua kali.
    const payKey = moneyPolicy.idempotencyKeyOf(req);
    if (payKey) {
      const monthsFp = months != null
        ? JSON.stringify((Array.isArray(months) ? months : [months])
            .map((m) => String(m)))
        : String(month ?? '');
      payScope = 'web-customer-pay:' + payKey;
      const claim = moneyIdemStore.claim(payScope,
        req.params.id + ':' + y + ':' + monthsFp + ':' + paidBy);
      if (claim.state === 'done' || claim.state === 'pending') {
        req.session._msg = { type: 'warning', text: 'Pembayaran ini sudah/sedang diproses; tidak dibayar ulang.' };
        return res.redirect(safeBackRedirect(req, '/admin'));
      }
      if (claim.state === 'conflict') throw new Error('Form pembayaran berubah. Muat ulang.');
      moneyIdemStore.beginEffect(payScope);
    }

    if (months != null) {
      assertCashierOldestFirstPeriods(req, req.params.id, y, monthList42);
      payEffectStarted = true;
      const sum = billingSvc.payInvoicesForCustomerMonths(req.params.id, y, months, paidBy, notes, invoiceAdminActor(req));
      const done = sum.paidMonths.length;
      const already = sum.alreadyPaidMonths.length;
      const created = sum.createdMonths.length;
      const total = Number(sum.totalAmount) || 0;
      req.session._msg = done > 0
        ? { type: 'success', text: `Pembayaran berhasil untuk "${sum.customerName}" tahun ${sum.year}. Total: Rp ${total.toLocaleString('id-ID')} (${sum.totalMonths || 0} bulan). Dibayar: ${done} bulan, dibuat: ${created}, sudah lunas: ${already}.` }
        : { type: 'warning', text: `Tidak ada pembayaran baru untuk "${sum.customerName}" tahun ${sum.year}: ${already} bulan yang dipilih sudah lunas sebelumnya. WA tidak dikirim ulang.` };

      if (customer && customer.phone && done > 0) {
        const monthsText = (sum.paidMonths || []).join(', ');
        const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
        await sendPaymentSuccessWA(
          customer.phone,
          customer.name,
          `${monthsText} / ${sum.year}`,
          Number(total || 0).toLocaleString('id-ID'),
          paidBy,
          {
            customerId: customer.id,
            invoiceId: '',
            username: customer.pppoe_username || customer.id,
            packageName: pkg?.name || customer.package_name || '-',
            paidAt: new Date()
          }
        );
      }
    } else {
      const m = /^\d+$/.test(String(month ?? '').trim()) ? Number(month) : NaN;
      if (!Number.isSafeInteger(m) || m < 1 || m > 12) throw new Error('Bulan tidak valid.');
      assertCashierOldestFirstPeriods(req, req.params.id, y, [m]);
      payEffectStarted = true;
      const result = billingSvc.payInvoiceForCustomerPeriod(req.params.id, m, y, paidBy, notes);
      if (result.alreadyPaid) {
        req.session._msg = { type: 'success', text: `Tagihan periode ${m}/${y} untuk "${result.customerName}" sudah lunas.` };
      } else {
        const verb = result.created ? 'dibuat & dilunasi' : 'dilunasi';
        req.session._msg = { type: 'success', text: `Tagihan periode ${m}/${y} untuk "${result.customerName}" berhasil ${verb}.` };

        if (customer && customer.phone) {
          const invs = billingSvc.getInvoicesByCustomerId(req.params.id) || []; // Audit32: bukan pencarian bebas
          const inv = (Array.isArray(invs) ? invs : []).find(i => Number(i?.period_month) === Number(m) && Number(i?.period_year) === Number(y)) || null;
          const amount = inv ? Number(inv.amount || 0) : 0;
          const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
          await sendPaymentSuccessWA(
            customer.phone,
            customer.name,
            `${m}/${y}`,
            amount.toLocaleString('id-ID'),
            paidBy,
            {
              customerId: customer.id,
              invoiceId: inv ? inv.id : '',
              username: customer.pppoe_username || customer.id,
              packageName: pkg?.name || customer.package_name || '-',
              paidAt: new Date()
            }
          );
        }
      }
    }

    const freshCustomer = customerSvc.getAllCustomers().find(c => String(c.id) === String(req.params.id));
    if (freshCustomer && ['suspended','isolated','isolir','terisolir'].includes(String(freshCustomer.status || '').trim().toLowerCase()) && freshCustomer.due_unpaid_count === 0) { // Audit44 #7
      const actWarn42 = require('../utils/activateResult')
        .activateWarningText(await customerSvc.activateCustomer(req.params.id));
      if (actWarn42 && req.session._msg) {
        req.session._msg = { type: 'warning',
          text: String(req.session._msg.text || '') + actWarn42 };
      }
    }
    if (payScope) moneyIdemStore.complete(payScope, { ok: true });
  } catch (e) {
    if (payScope && (!payEffectStarted || definiteNoEffectError(e))) {
      // Audit41: transaksi multi-bulan/periode yang rollback
      // (maintenance/validasi no-effect) melepas kunci agar
      // form yang sama bisa dicoba lagi sesudah diperbaiki.
      moneyIdemStore.releaseProvenNoEffect(payScope, 'terbukti tanpa efek: ' + e.message);
    }
    req.session._msg = { type: 'error', text: 'Gagal bayar: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

// ─── PACKAGES ──────────────────────────────────────────────────────────────
router.get('/packages', requireAdminSession, requireSidebarMenuAccess('packages'), (req, res) => {
  const routers = withoutPassword(mikrotikService.getAllRouters());
  const selectedRouterId = explicitPageRouterId(req, routers);
  const packages = customerSvc.getAllPackages(selectedRouterId);
  res.render('admin/packages', {
    title: 'Paket Internet', company: company(), activePage: 'packages',
    packages, routers, selectedRouterId,
    sidebarSelectedRouterId: selectedRouterId, sidebarRouterPage: '/admin/packages',
    msg: flashMsg(req)
  });
});

router.post('/packages', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    if (!['1', 'true', 'on', 'yes'].includes(String(req.body.confirm_money_settings || '').trim().toLowerCase()))
      throw new Error('Harga paket baru wajib konfirmasi pengaturan pembayaran (confirm_money_settings). Paket tidak dibuat.');
    require('../services/moneyAudit34Service').assertNotMaintenance(db, 'harga paket baru');
    customerSvc.createPackage(req.body);
    try { require('../services/auditTrailService').logAuditTrail({
      action: 'PACKAGE_PRICE_CREATE', entity_type: 'package', entity_id: String(req.body.name || ''),
      actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
      details: { price: req.body.price, promoPrice: req.body.promo_price || null } }); } catch (_) {}
    req.session._msg = { type: 'success', text: `Paket "${req.body.name}" berhasil ditambahkan.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/packages');
});

router.post('/packages/:id/update', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const id42 = strictId42(req.params.id, 'ID paket');
    const prevPkg34 = db.prepare('SELECT * FROM packages WHERE id=?').get(id42);
    if (!prevPkg34) throw new Error('Paket tidak ditemukan. Muat ulang daftar paket.');
    // Form web = form penuh: checkbox tidak dicentang tidak
    // terkirim dan berarti 0 (prorata/PPN/USO/malam/FUP bisa
    // dimatikan), bukan diam-diam mempertahankan nilai lama.
    for (const field42 of ['prorate_first_invoice', 'use_ppn', 'use_uso',
        'use_night_speed', 'use_fup']) {
      if (req.body[field42] === undefined) req.body[field42] = '0';
    }
    const int42 = (v) => {
      if (v === undefined || v === null || String(v).trim() === '') return null;
      return /^-?\d+$/.test(String(v).trim()) ? Number(v) : String(v).trim();
    };
    const pct42 = (v) => {
      if (v === undefined || v === null || String(v).trim() === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : String(v).trim();
    };
    const bool42 = (v, fallback) => moneyStatus42.strictMoneyBooleanInt(
      v, 'boolean paket', fallback);
    const next42 = {
      price: int42(req.body.price),
      promo_price: int42(req.body.promo_price),
      promo_cycles: int42(req.body.promo_cycles),
      prorate_first_invoice: bool42(req.body.prorate_first_invoice, prevPkg34.prorate_first_invoice),
      billing_type: moneyStatus42.normalizeBillingType(req.body.billing_type) ||
        String(req.body.billing_type || '').trim(),
      duration_days: int42(req.body.duration_days),
      use_ppn: bool42(req.body.use_ppn, prevPkg34.use_ppn),
      ppn_percentage: pct42(req.body.ppn_percentage),
      use_uso: bool42(req.body.use_uso, prevPkg34.use_uso),
      uso_percentage: pct42(req.body.uso_percentage),
      is_active: bool42(req.body.is_active, prevPkg34.is_active),
      router_id: int42(req.body.router_id),
    };
    const prev42 = {
      price: int42(prevPkg34.price),
      promo_price: int42(prevPkg34.promo_price),
      promo_cycles: int42(prevPkg34.promo_cycles),
      prorate_first_invoice: moneyStatus42.moneyBooleanInt(prevPkg34.prorate_first_invoice, 0),
      billing_type: moneyStatus42.normalizeBillingType(prevPkg34.billing_type) ||
        String(prevPkg34.billing_type || '').trim(),
      duration_days: int42(prevPkg34.duration_days),
      use_ppn: moneyStatus42.moneyBooleanInt(prevPkg34.use_ppn, 0),
      ppn_percentage: pct42(prevPkg34.ppn_percentage),
      use_uso: moneyStatus42.moneyBooleanInt(prevPkg34.use_uso, 0),
      uso_percentage: pct42(prevPkg34.uso_percentage),
      is_active: moneyStatus42.moneyBooleanInt(prevPkg34.is_active, 1),
      router_id: int42(prevPkg34.router_id),
    };
    const changes42 = {};
    for (const field42 of Object.keys(next42)) {
      // Field yang memang tidak dikirim form lama = tetap lama,
      // kecuali boolean checkbox di atas yang sudah dinormalisasi.
      if (req.body[field42] === undefined) continue;
      if (next42[field42] !== prev42[field42])
        changes42[field42] = { from: prev42[field42], to: next42[field42] };
    }
    const priceChanged = Boolean(changes42.price || changes42.promo_price);
    guardMoneyChange42(req, 'field uang paket', changes42);
    tx42(() => {
      customerSvc.updatePackage(id42, req.body);
      if (Object.keys(changes42).length) {
        auditMoney42(req, 'PACKAGE_MONEY_FIELDS_CHANGE', 'package', id42, {
          name: prevPkg34.name || '', changes: changes42,
          oldPrice: prevPkg34.price, newPrice: req.body.price,
          oldPromoPrice: prevPkg34.promo_price,
          newPromoPrice: req.body.promo_price || null });
        if (priceChanged) auditMoney42(req, 'PACKAGE_PRICE_CHANGE',
          'package', id42, { oldPrice: prevPkg34.price,
            newPrice: req.body.price, oldPromoPrice: prevPkg34.promo_price,
            newPromoPrice: req.body.promo_price || null });
      }
    });
    req.session._msg = { type: 'success', text: 'Paket berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/packages');
});
router.post('/packages/:id/delete', requireAdminSession, (req, res) => {
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'hapus paket');
    const pkg40 = customerSvc.getPackageById(req.params.id);
    customerSvc.deletePackage(req.params.id);
    try { require('../services/auditTrailService').logAuditTrail({
      action: 'DELETE_PACKAGE', entity_type: 'package',
      entity_id: String(req.params.id), actor_type: 'admin',
      actor_name: req.session.adminUser || 'Admin',
      details: { name: pkg40?.name || '', price: pkg40?.price ?? null } }); } catch (_) {}
    req.session._msg = { type: 'success', text: 'Paket berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/packages');
});

// ─── VOUCHER PACKAGES (ON-DEMAND REAL-TIME CONFIGURATION) ────────────────────
// Filter router eksplisit per halaman: default router Voucher nyata,
// ?router_id=all = semua. Sesi router halaman lain (mis. Monitoring
// PPPoE/Rumahan) tidak boleh menyaring paket voucher sampai hilang.
router.get('/vouchers/packages', requireAdminSession, requireSidebarMenuAccess('voucher_packages'), (req, res) => {
  const annotated = annotateVoucherRouters(
    db.prepare(`SELECT id, name, description, is_active FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')}`).all());
  const routers = annotated.routers;
  const { selectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'voucher');
  res.render('admin/vouchers_packages', {
    title: 'Paket Voucher Hotspot', company: company(), activePage: 'voucher_packages',
    routers, selectedRouterId, explicitAll, ...roleRouterLabels(), msg: flashMsg(req),
    voucherRouters: annotated.info.voucherRouters,
    pppoeRouters: annotated.info.pppoeRouters,
    defaultVoucherRouterId: annotated.info.voucherRouter ? annotated.info.voucherRouter.id : null,
    sidebarSelectedRouterId: explicitAll ? null : selectedRouterId,
    sidebarRouterPage: '/admin/vouchers/packages'
  });
});

// Sinkron paket dari profile MikroTik dibatasi 60 detik per router
// (tombol Sinkron memakai ?sync=1 untuk memaksa sekarang).
const voucherPackageSyncAt = new Map(); // routerId -> {ts, result} sinkron sukses terakhir
async function syncVoucherPackagesForRouter(routerId, force) {
  const rid = Number(routerId);
  if (!(rid > 0)) return { routerId: rid, ok: false, skipped: true };
  const last = voucherPackageSyncAt.get(rid);
  if (!force && last && Date.now() - last.ts < 60000) {
    // Hasil sinkron terakhir dipertahankan (termasuk staleNames) agar
    // peringatan profile hilang tidak lenyap hanya karena cache 60 detik.
    return { ...last.result, ok: true, cached: true };
  }
  const profiles = await mikrotikService.getHotspotUserProfiles(rid);
  const result = syncVoucherPackagesFromProfiles(db, rid, profiles);
  voucherPackageSyncAt.set(rid, { ts: Date.now(), result });
  return { ...result, ok: true };
}

router.get('/api/vouchers/packages', requireAdminSession, async (req, res) => {
  try {
    const routers = db.prepare(`SELECT id, name FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')}`).all();
    const { selectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'voucher');
    const forceSync = String(req.query.sync || '') === '1';
    // Profile MikroTik adalah bukti harga/durasi. Sinkron hanya
    // menambah profile baru sebagai Nonaktif (mis. 30-Hari) dan
    // menandai konflik; harga/durasi baris lama tidak diubah tanpa
    // keputusan Imam/admin. Pilihan halaman kosong tetap membaca
    // router Voucher nyata, bukan berhenti tanpa profile.
    const isCashierOnly = req.session?.isCashier && !req.session?.isAdmin;
    const info = mikrotikService.voucherRouterInfo();
    const fallbackRouterId = info.voucherRouter ? info.voucherRouter.id : null;
    // Filter PPPoE tidak menyinkronkan profil PPPoE jadi paket
    // voucher; sinkron hanya MikroTik Voucher mana pun yang dipilih,
    // atau semua MikroTik Voucher pada Semua Router.
    const selectedIsVoucher = selectedRouterId
      && info.voucherRouters.some(r => String(r.id) === String(selectedRouterId));
    const effectiveRouterId = explicitAll ? null
      : (selectedIsVoucher ? selectedRouterId : fallbackRouterId);
    const syncTargets = isCashierOnly ? [] : (explicitAll
      ? info.voucherRouters.map(r => r.id)
      : (effectiveRouterId ? [effectiveRouterId] : []));
    const sync = [];
    for (const rid of syncTargets) {
      try {
        sync.push(await syncVoucherPackagesForRouter(rid, forceSync));
      } catch (e) {
        sync.push({ routerId: Number(rid), ok: false, error: e.message });
      }
    }
    // Filter router tertentu hanya router itu. Legacy router_id NULL
    // dihitung terpisah dan hanya tampil penuh pada Semua Router,
    // supaya tidak terhitung di semua router.
    let rows;
    if (!explicitAll && effectiveRouterId && Number(effectiveRouterId) > 0) {
      rows = db.prepare(`
        SELECT vp.*, r.name AS router_name
        FROM voucher_packages vp
        LEFT JOIN routers r ON r.id = vp.router_id
        WHERE vp.router_id = ?
        ORDER BY vp.price ASC
      `).all(effectiveRouterId);
    } else {
      rows = db.prepare(`
        SELECT vp.*, r.name AS router_name
        FROM voucher_packages vp
        LEFT JOIN routers r ON r.id = vp.router_id
        ORDER BY vp.price ASC
      `).all();
    }
    const legacyCount = Number(db.prepare(
      'SELECT COUNT(*) AS c FROM voucher_packages WHERE router_id IS NULL'
    ).get()?.c || 0);
    const staleByRouter = new Map();
    const conflictById = new Map();
    for (const x of sync) {
      if (x && x.ok && Array.isArray(x.staleNames) && x.staleNames.length) {
        staleByRouter.set(Number(x.routerId), new Set(x.staleNames));
      }
      for (const c of (x && Array.isArray(x.conflictRows) ? x.conflictRows : [])) {
        conflictById.set(Number(c.id), c);
      }
    }
    let voucherSource = null;
    try {
      voucherSource = await Promise.race([
        require('../services/voucherOmzetService').getVoucherSourceSummary({
          routerId: explicitAll ? null : effectiveRouterId,
          force: forceSync
        }),
        new Promise(resolve => setTimeout(() => resolve(null),
          require('../services/dashboardSnapshotService').VOUCHER_TIMEOUT_MS))
      ]);
    } catch (_) {}
    // Stok ditempel per router+profile dan profile MikroTik yang
    // belum ada di tabel paket (mis. 30-Hari/profil lain) ditambah
    // sebagai baris penanda, supaya total tabel rekonsiliasi dengan
    // total stok MikroTik, bukan selisih tanpa nama.
    const mappedRows = rows.map(r => {
        const conflict = conflictById.get(Number(r.id)) || null;
        return {
          ...r,
          // Panjang efektif default 6: paket lama tersimpan <=8 tampil 6
          // pendek lagi, sama dengan yang dipakai generate.
          code_length: voucherCodeMetadata(r).code_length,
          router_name: r.router_name || 'Router tidak tercatat',
          legacy: r.router_id === null || r.router_id === undefined,
          validity_label: formatVoucherValidity(r.validity),
          duration_mismatch: voucherNameDurationMismatch(r.profile_name, r.validity),
          profile_missing: !!(r.router_id != null
            && staleByRouter.get(Number(r.router_id))?.has(String(r.profile_name))),
          conflict,
          mikrotik_price: conflict ? conflict.mikrotik_price : null,
          mikrotik_validity: conflict ? conflict.mikrotik_validity : null,
          mikrotik_validity_label: conflict
            ? formatVoucherValidity(conflict.mikrotik_validity) : null
        };
      });
    const reconciled = reconcilePackageStock(
      mappedRows, voucherSource ? voucherSource.stock : null);
    res.json({
      ok: true,
      selectedRouterId: explicitAll ? null : effectiveRouterId,
      explicitAll,
      legacyCount,
      sync,
      voucherSource: maskVoucherSourceForCashier(req, voucherSource),
      stockReconciliation: reconciled.reconciliation,
      rows: reconciled.rows
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/vouchers/packages', requireAdminSession, express.json(), async (req, res) => {
  try {
    const { id, router_id, profile_name, price, validity, prefix, code_length, charset, is_active } = req.body;
    
    // Paket voucher diarahkan ke MikroTik Voucher mana pun yang
    // dipilih; PPPoE/belum teridentifikasi hanya dengan konfirmasi.
    let lockedRouterId;
    try {
      lockedRouterId = voucherDestinationRouterId(req, router_id);
    } catch (e) {
      return res.status(400).json({ ok: false, error: e.message, code: e.code || null });
    }
    const router = db.prepare('SELECT id FROM routers WHERE id = ? LIMIT 1').get(Number(lockedRouterId));
    if (!router) return res.status(400).json({ ok: false, error: 'Router tidak ditemukan di database' });
    
    const profileName = String(profile_name || '').trim();
    if (!profileName) return res.status(400).json({ ok: false, error: 'Nama profil wajib diisi' });
    const intentionallyDisabled30 = voucherReportFinance.isIntentionallyDisabledVoucherProfile(profileName);
    // 30-Hari sengaja dimatikan Imam: jangan aktifkan dan jangan
    // mengarang harga. Rp0 jujur boleh disimpan hanya sebagai Nonaktif.
    if (!intentionallyDisabled30 && (!price || !(Number(price) > 0) || !Number.isFinite(Number(price)))) return res.status(400).json({ ok: false, error: 'Harga harus lebih besar dari 0' });
    if (intentionallyDisabled30 && price !== undefined && price !== null && price !== '' && (!Number.isFinite(Number(price)) || Number(price) < 0)) return res.status(400).json({ ok: false, error: 'Harga 30-Hari tidak valid; biarkan Rp0 karena paket sengaja Nonaktif' });
    const validityText = String(validity || '').trim();
    if (!validityText) return res.status(400).json({ ok: false, error: 'Durasi/masa aktif wajib diisi' });
    if (!(parseVoucherValiditySeconds(validityText) > 0)) return res.status(400).json({ ok: false, error: 'Durasi tidak terbaca. Contoh yang benar: 12h, 1d, 7d, 4w, 4w2d' });

    // Nama ≠ durasi (mis. 7-Hari berdurasi 4w=28 hari) hanya ditandai:
    // simpan tetap jalan sesuai isian admin, harga/durasi/voucher aktif
    // tidak diubah otomatis. Perbaikan nama/durasi keputusan pemilik.
    const durationMismatch = voucherNameDurationMismatch(profileName, validityText);
    const warning = durationMismatch
      ? `${voucherMismatchLabel(profileName, validityText)}. Paket tersimpan apa adanya; perbaiki nama profile atau durasi di MikroTik bila tidak sesuai maksud.`
      : null;
    const rId = Number(lockedRouterId);
    // Audit32: harga desimal ditolak, batas atas, profile wajib ada di router.
    const prcRaw = (typeof price === 'number' && Number.isSafeInteger(price)) ? price
      : (/^\d+$/.test(String(price ?? '').trim()) ? Number(String(price).trim()) : NaN);
    if (!Number.isSafeInteger(prcRaw) || prcRaw < 0 || prcRaw > 100000000 ||
        (!intentionallyDisabled30 && prcRaw <= 0)) {
      return res.status(400).json({ ok: false, error: 'Harga paket voucher wajib rupiah bulat 1..100.000.000 (30-Hari Nonaktif boleh Rp0).' });
    }
    const prc = prcRaw;
    try {
      const profiles = await mikrotikService.getHotspotUserProfiles(Number(lockedRouterId));
      if (Array.isArray(profiles) && profiles.length &&
          !profiles.some(pf => String(pf.name || '') === profileName)) {
        return res.status(400).json({ ok: false, error: 'Profile hotspot tidak ditemukan di router tujuan; paket tidak disimpan.' });
      }
    } catch (e) {
      return res.status(502).json({ ok: false, error: 'Profile MikroTik belum terbaca; paket tidak disimpan. ' + e.message });
    }
    let codeOpts;
    try {
      codeOpts = validateVoucherPackageCodeOptions(req.body || {});
    } catch (codeErr) {
      return res.status(codeErr.statusCode || 400).json({ ok: false, error: codeErr.message });
    }
    const len = codeOpts.code_length;
    const act = intentionallyDisabled30 ? 0 : (is_active === false || is_active === 0 || is_active === '0' ? 0 : 1);

    const editId = Number(id) || null;
    const prevVoucherPkg = editId
      ? db.prepare('SELECT price FROM voucher_packages WHERE id=?').get(editId)
      : db.prepare('SELECT price FROM voucher_packages WHERE router_id=? AND profile_name=?').get(rId, profileName);
    const voucherPriceChanged = !prevVoucherPkg || Number(prevVoucherPkg.price) !== prc;
    if (voucherPriceChanged &&
        !['1', 'true', 'on', 'yes'].includes(String(req.body.confirm_money_settings || '').trim().toLowerCase()))
      return res.status(409).json({ ok: false, error: 'Harga paket voucher wajib konfirmasi pengaturan pembayaran (confirm_money_settings). Harga lama tidak diubah.' });
    if (voucherPriceChanged) {
      try {
        require('../services/moneyAudit34Service').assertNotMaintenance(db, 'harga paket voucher');
      } catch (maintErr) {
        return res.status(503).json({ ok: false, error: maintErr.message });
      }
    }
    if (editId) {
      const existing = db.prepare('SELECT id FROM voucher_packages WHERE id = ?').get(editId);
      if (!existing) return res.status(404).json({ ok: false, error: 'Paket voucher tidak ditemukan' });
      const clash = db.prepare('SELECT id FROM voucher_packages WHERE router_id = ? AND profile_name = ? AND id <> ?').get(rId, profileName, editId);
      if (clash) return res.status(409).json({ ok: false, error: 'Profile itu sudah ada di router ini. Edit paket yang sudah ada.' });
      db.prepare(`UPDATE voucher_packages SET router_id=?, profile_name=?, price=?, validity=?,
        prefix=?, code_length=?, charset=?, is_active=?, updated_at=(NOW_LOCAL()) WHERE id=?`)
        .run(rId, profileName, prc, validityText, codeOpts.prefix, len, codeOpts.charset, act, editId);
      if (voucherPriceChanged) { try { require('../services/auditTrailService').logAuditTrail({
        action: 'VOUCHER_PACKAGE_PRICE_CHANGE', entity_type: 'voucher_package',
        entity_id: String(editId), actor_type: sessionRole(req) || 'admin',
        actor_name: resolvePaidByName(req, 'Admin'),
        details: { profile: profileName, routerId: rId,
          oldPrice: prevVoucherPkg ? Number(prevVoucherPkg.price) : null, newPrice: prc } }); } catch (_) {} }
      return res.json({ ok: true, id: editId, duration_mismatch: durationMismatch, warning });
    }
    const stmt = db.prepare(`
      INSERT INTO voucher_packages (router_id, profile_name, price, validity, prefix, code_length, charset, is_active, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, (NOW_LOCAL()))
      ON CONFLICT(router_id, profile_name) DO UPDATE SET
        price=excluded.price,
        validity=excluded.validity,
        prefix=excluded.prefix,
        code_length=excluded.code_length,
        charset=excluded.charset,
        is_active=excluded.is_active,
        updated_at=(NOW_LOCAL())
    `);
    const info = stmt.run(rId, profileName, prc, validityText, codeOpts.prefix, len, codeOpts.charset, act);
    const row = db.prepare('SELECT id FROM voucher_packages WHERE router_id = ? AND profile_name = ?').get(rId, profileName);
    if (voucherPriceChanged) { try { require('../services/auditTrailService').logAuditTrail({
      action: prevVoucherPkg ? 'VOUCHER_PACKAGE_PRICE_CHANGE' : 'VOUCHER_PACKAGE_PRICE_CREATE',
      entity_type: 'voucher_package',
      entity_id: String(row ? row.id : Number(info.lastInsertRowid)),
      actor_type: sessionRole(req) || 'admin',
      actor_name: resolvePaidByName(req, 'Admin'),
      details: { profile: profileName, routerId: rId,
        oldPrice: prevVoucherPkg ? Number(prevVoucherPkg.price) : null, newPrice: prc } }); } catch (_) {} }
    res.json({ ok: true, id: row ? row.id : Number(info.lastInsertRowid), duration_mismatch: durationMismatch, warning });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/vouchers/packages/:id/delete', requireAdminSession, express.json(), (req, res) => {
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'hapus paket voucher');
    const pkg = db.prepare('SELECT * FROM voucher_packages WHERE id = ?').get(req.params.id);
    if (!pkg) return res.status(404).json({ ok: false, error: 'Paket voucher tidak ditemukan.' });
    const usedOrders = db.prepare(`SELECT COUNT(*) c FROM public_voucher_orders
      WHERE profile_name=? AND COALESCE(router_id,0)=COALESCE(?,0)
        AND LOWER(TRIM(COALESCE(status,''))) IN ('pending','paid','lunas','success','fulfilling') /* Audit46 #5 */`).get(pkg.profile_name, pkg.router_id)?.c || 0;
    const usedBatches = db.prepare(`SELECT COUNT(*) c FROM voucher_batches
      WHERE profile_name=? AND COALESCE(router_id,0)=COALESCE(?,0)`).get(pkg.profile_name, pkg.router_id)?.c || 0;
    if (usedOrders > 0 || usedBatches > 0) {
      return res.status(409).json({ ok: false,
        error: `Paket masih dipakai (${usedOrders} order aktif, ${usedBatches} batch); nonaktifkan saja.` });
    }
    const r = db.prepare('DELETE FROM voucher_packages WHERE id = ?').run(req.params.id);
    if (r.changes !== 1) return res.status(409).json({ ok: false, error: 'Paket berubah saat dihapus.' });
    try { require('../services/auditTrailService').logAuditTrail({
      action: 'DELETE_VOUCHER_PACKAGE', entity_type: 'voucher_package', entity_id: String(req.params.id),
      actor_type: sessionRole(req) || 'admin', actor_name: resolvePaidByName(req, 'Admin'),
      details: { profile: pkg.profile_name, price: pkg.price, routerId: pkg.router_id,
        reason: String(req.body?.reason || '') } }); } catch (_) {}
    res.json({ ok: true });
  } catch (e) {
    res.status(e.statusCode || 500).json({ ok: false, error: e.message,
      maintenance: Boolean(e.maintenance) });
  }
});

// ─── VOUCHER ONLINE TRANSACTIONS (PUBLIC VOUCHER ORDERS) ───────────────────
router.get('/vouchers/orders', requireAdminSession, requireSidebarMenuAccess('voucher_orders'), (req, res) => {
  const routers = db.prepare(`SELECT id, name FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')}`).all();
  const selectedRouterId = explicitPageRouterId(req, routers);
  res.render('admin/vouchers_orders', {
    title: 'Riwayat Transaksi Voucher Online',
    company: company(),
    activePage: 'voucher_orders',
    routers,
    selectedRouterId,
    sidebarSelectedRouterId: selectedRouterId,
    sidebarRouterPage: '/admin/vouchers/orders',
    msg: flashMsg(req)
  });
});

router.get('/api/vouchers/orders', requireAdminSession, (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    const status = String(req.query.status || '').trim();
    const routerId = explicitPageRouterId(req, null);
    const q = String(req.query.q || '').trim();
    // Kasir web (audit putaran 23): hanya ringkasan tersamar.
    // Kode/password voucher, nomor pembeli, dan total omzet
    // tidak dikirim; pencarian kasir juga tidak boleh menjadi
    // oracle kode/nomor (hanya paket + ID pesanan).
    const cashierOnly = isCashierOnlySession(req);

    const where = [];
    const params = [];

    if (status) {
      where.push("LOWER(TRIM(COALESCE(pvo.status,''))) = ?");
      params.push(status.toLowerCase());
    }
    if (routerId && routerId > 0) {
      where.push('pvo.router_id = ?');
      params.push(routerId);
    }
    if (q && cashierOnly) {
      where.push('(pvo.profile_name LIKE ? OR CAST(pvo.id AS TEXT) LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    } else if (q) {
      where.push('(pvo.voucher_code LIKE ? OR pvo.buyer_phone LIKE ? OR pvo.profile_name LIKE ? OR CAST(pvo.id AS TEXT) LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }

    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    // Summary statistics
    // Audit32: statistik ikut filter; revenue hanya fulfilled
    // (paid/fulfilling belum jadi voucher dipisah), stale WIB.
    const statsRow = db.prepare(`
      SELECT
        COUNT(*) as total_orders,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(pvo.status,''))) = 'fulfilled' THEN pvo.price ELSE 0 END),0) as total_revenue,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(pvo.status,''))) IN ('paid','lunas','success','fulfilling') THEN pvo.price /* Audit46 #5 */ ELSE 0 END),0) as paid_unfulfilled_revenue,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(pvo.status,''))) = 'fulfilled' THEN 1 ELSE 0 END) as fulfilled_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(pvo.status,''))) = 'fulfilling' THEN 1 ELSE 0 END) as fulfilling_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(pvo.status,''))) = 'fulfilling' AND pvo.updated_at < datetime((NOW_LOCAL()),'-5 minutes') THEN 1 ELSE 0 END) as fulfilling_stale_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(pvo.status,''))) = 'pending' THEN 1 ELSE 0 END) as pending_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(pvo.status,''))) = 'expired' THEN 1 ELSE 0 END) as expired_count
      FROM public_voucher_orders pvo
      ${whereSql}
    `).get(...params);

    // Total count for current filter
    const totalCount = db.prepare(`
      SELECT COUNT(*) as cnt 
      FROM public_voucher_orders pvo
      ${whereSql}
    `).get(...params).cnt;

    // Paginated list
    const rows = db.prepare(`
      SELECT pvo.*, r.name as router_name
      FROM public_voucher_orders pvo
      LEFT JOIN routers r ON r.id = pvo.router_id
      ${whereSql}
      ORDER BY pvo.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    // Format dates to local. Satu waktu tampil saja: formatDateLocal
    // mengabaikan pola format, jadi kolom lama menampilkan tanggal
    // yang sama dua kali (paid_at + "time_ago" yang bukan relatif).
    const relativeAgo = (value) => {
      const d = value ? parseDateInTimezone(value) : null;
      if (!d || isNaN(d.getTime())) return '';
      const sec = Math.floor((Date.now() - d.getTime()) / 1000);
      if (sec < 60) return 'baru saja';
      if (sec < 3600) return `${Math.floor(sec / 60)} menit lalu`;
      if (sec < 86400) return `${Math.floor(sec / 3600)} jam lalu`;
      return `${Math.floor(sec / 86400)} hari lalu`;
    };
    const formattedRows = rows.map(r => {
      const displayDate = r.paid_at || r.created_at;
      return {
        ...r,
        // '7-Jam' tidak diulang jadi '7-Jam (7 jam (7h))'.
        validity_label: voucherValidityLabelForProfile(r.profile_name, r.validity),
        duration_mismatch: voucherNameDurationMismatch(r.profile_name, r.validity),
        router_name: (r.router_name && String(r.router_name).trim()) ? r.router_name : 'Router tidak tercatat',
        created_at: r.created_at ? formatDateLocal(r.created_at) : null,
        paid_at: r.paid_at ? formatDateLocal(r.paid_at) : null,
        fulfilled_at: r.fulfilled_at ? formatDateLocal(r.fulfilled_at) : null,
        display_at: displayDate ? formatDateLocal(displayDate) : '-',
        display_label: r.paid_at ? 'Dibayar' : 'Dibuat',
        status_label: moneyPolicy.voucherOrderStatusInfo(r.status, r.updated_at).statusLabel,
        is_fulfilling: moneyPolicy.voucherOrderStatusInfo(r.status, r.updated_at).isFulfilling,
        fulfilling_stale: moneyPolicy.voucherOrderStatusInfo(r.status, r.updated_at).fulfillingStale,
        status_message: moneyPolicy.voucherOrderStatusInfo(r.status, r.updated_at).message,
        time_ago: relativeAgo(displayDate)
      };
    });

    res.json({
      ok: true,
      rows: cashierOnly
        ? formattedRows.map((r) => moneyPolicy.cashierVoucherOrderRow(r))
        : formattedRows,
      stats: cashierOnly
        ? moneyPolicy.cashierVoucherOrderStats(statsRow || {})
        : (statsRow || {}),
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limit) || 1
      },
      meta: { ...moneyPolicy.paginationMeta(totalCount, formattedRows.length), page, pageSize: limit }
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/vouchers/orders/:id/resend-wa', requireAdminSession, async (req, res) => {
  try {
    // Kirim ulang WA berisi kode+password voucher: Admin saja,
    // ditegakkan di handler selain pagar kasir terpusat.
    if (isCashierOnlySession(req)) {
      return res.status(403).json({ ok: false,
        error: 'Hanya Admin yang dapat mengirim ulang voucher ke WhatsApp pembeli.' });
    }
    const orderId = customerSvc.strictPositiveId(req.params.id);
    if (orderId === null) return res.status(400).json({ ok: false, error: 'ID pesanan wajib angka bulat positif' });
    const order = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId);
    if (!order) return res.status(404).json({ ok: false, error: 'Pesanan voucher tidak ditemukan' });
    let orderInfo = moneyPolicy.voucherOrderStatusInfo(order.status, order.updated_at);
    if (orderInfo.isFulfilling && orderInfo.fulfillingStale) {
      // Audit34 F1: resend memicu pemulihan fulfilling basi dulu.
      try {
        await require('../services/moneyAudit34Service').recoverStaleFulfilling(db, {
          staleMinutes: 0, limit: 5,
          findUser: async (o) => {
            if (Number(o.id) !== Number(orderId)) return null;
            if (!o.voucher_code) return false;
            const hit = await mikrotikService.getHotspotUserByName(o.voucher_code, o.router_id ?? null).catch(() => null);
            return hit ? { code: o.voucher_code, password: o.voucher_password || o.voucher_code } : false;
          },
          createUser: async (o) => {
            const code = String(o.voucher_code || '').trim() || generateVoucherCode(8, '23456789ABCDEFGHJKLMNPQRSTUVWXYZ');
            await mikrotikService.addHotspotUser({ server: 'all', name: code, password: code,
              profile: o.profile_name, comment: 'vc-recovery-' + o.id,
              ...(o.validity ? { 'limit-uptime': o.validity } : {}) }, o.router_id ?? null);
            const hit = await mikrotikService.getHotspotUserByName(code, o.router_id ?? null);
            return hit ? { code, password: code } : null;
          } });
        const freshOrder = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId);
        if (freshOrder) { Object.assign(order, freshOrder);
          orderInfo = moneyPolicy.voucherOrderStatusInfo(order.status, order.updated_at); }
      } catch (e) { logger.warn('[Resend WA] Pemulihan fulfilling gagal: ' + e.message); }
    }
    if (orderInfo.isFulfilling) {
      return res.status(409).json({ ok: false, status: 'fulfilling',
        fulfilling_stale: orderInfo.fulfillingStale,
        error: orderInfo.message + ' Pemulihan sudah dicoba dan masuk Money Review; WA belum dikirim.' });
    }
    if (!['paid', 'fulfilled'].includes(orderInfo.status)) {
      return res.status(409).json({ ok: false, error: 'Pesanan belum terbukti lunas (status ' + orderInfo.statusLabel + '); voucher tidak dikirim ulang.' });
    }
    if (!order.buyer_phone) return res.status(400).json({ ok: false, error: 'Nomor WhatsApp pembeli tidak tercatat' });
    if (!order.voucher_code) return res.status(400).json({ ok: false, error: 'Kode voucher belum digenerate untuk pesanan ini' });
    if (!order.voucher_password) return res.status(409).json({ ok: false, error: 'Password voucher belum terbaca; WA tidak dikirim dengan tebakan.' });
    const orderPrice = moneyPolicy.parsePositiveIntMoney(order.price);
    if (orderPrice === null) return res.status(409).json({ ok: false, error: 'Harga voucher belum terbaca utuh; WA tidak dikirim.' });

    const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (whatsappStatus.connection !== 'open') {
      return res.status(400).json({ ok: false, error: 'Bot WhatsApp sedang tidak terhubung' });
    }
    // Dedupe klik dobel 10 menit per pesanan; kirim ulang sah
    // sesudah jendela itu tetap bisa.
    const resendScope = 'web-voucher-order-resend:' + orderId + ':' +
      (moneyPolicy.idempotencyKeyOf(req) || ('auto-' + Math.floor(Date.now() / 600000)));
    const resendClaim = moneyIdemStore.claim(resendScope, String(order.buyer_phone));
    if (resendClaim.state === 'done') {
      return res.json({ ...resendClaim.result, duplicate: true });
    }
    if (resendClaim.state === 'pending') {
      return res.status(409).json({ ok: false, error: 'Kirim ulang voucher ini sedang diproses. Tunggu, jangan klik lagi.' });
    }
    if (resendClaim.state === 'conflict') {
      return res.status(409).json({ ok: false, error: 'Data pesanan berubah. Muat ulang lalu coba lagi.' });
    }
    moneyIdemStore.beginEffect(resendScope);

    const gateway = (order.payment_gateway || 'QRIS').toUpperCase();
    const msg = require('../services/moneyAudit33Service').renderVoucherBuyerMessage({
      renderFn: whatsappService.renderCustomerTemplateMessage,
      paket: order.profile_name || '-', masaAktif: formatVoucherValidity(order.validity),
      kode: order.voucher_code, password: order.voucher_password,
      harga: `Rp ${orderPrice.toLocaleString('id-ID')}`,
      rincian: `✅ Pembayaran diterima via *${gateway}* (kirim ulang voucher)` });

    const sent = await require('../utils/voucherWaImage').sendVoucherWa(
      sendWA, order.buyer_phone, msg,
      { category: 'payment', recipientRole: 'customer', customerName: '', customerContext: 'voucher' },
      { profile: order.profile_name, validity: formatVoucherValidity(order.validity),
        code: order.voucher_code, password: order.voucher_password,
        price: `Rp ${orderPrice.toLocaleString('id-ID')}`, priceNumber: orderPrice });
    if (sent !== true) {
      moneyIdemStore.releaseProvenNoEffect(resendScope, 'WA terbukti belum terkirim/terantre');
      db.prepare(`UPDATE public_voucher_orders
        SET wa_sent = 0, wa_error = ?, updated_at = (NOW_LOCAL()) WHERE id = ?`)
        .run('WA belum terkirim; periksa koneksi WhatsApp server.', orderId);
      return res.status(502).json({ ok: false, waSent: false,
        error: 'Voucher BELUM terkirim ke WhatsApp pembeli. Periksa koneksi WhatsApp server lalu coba lagi.' });
    }

    db.prepare(`
      UPDATE public_voucher_orders
      SET wa_sent = 1, wa_sent_at = (NOW_LOCAL()), wa_error = '', updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(orderId);

    const resendPayload = { ok: true, waSent: true, orderId, message: 'Voucher berhasil dikirim ulang ke WhatsApp' };
    moneyIdemStore.complete(resendScope, resendPayload);
    res.json(resendPayload);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});


// Halaman Money Review (Admin saja): UI untuk endpoint di bawah.
router.get('/money-review', requireAdminSession, restrictToAdmin,
  requireSidebarMenuAccess('money_review'), (req, res) => {
  res.render('admin/money_review', {
    title: 'Review Pembayaran', company: company(),
    activePage: 'money_review', msg: flashMsg(req)
  });
});

// ─── Audit32: verifikasi manual + antrean review pembayaran ───
// UI: tombol Approve/Reject per baris pending (agent_topup,
// customer_topup, invoice proof, voucher proof) + daftar review.
router.get('/api/money-review', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    const core = require('../services/moneyAudit32Service');
    const money33 = require('../services/moneyAudit33Service');
    core.ensureMoneyAudit32Schema(db);
    // Audit33 T3: pending manual/bukti (approvable) dipisah dari
    // pending gateway (approvable=false, tanpa tombol approve di
    // UI). Nama seller/pelanggan + periode/paket dikirim untuk UI.
    const m34 = require('../services/moneyAudit34Service');
    const decorateTopup = (rows, nameKey) => rows.map((r) => {
      const lane = money33.classifyTopupLane(r);
      // Money Review khusus admin utama (restrictToAdmin):
      // payload mentah tampil utuh (Imam 2026-12-27).
      const { payment_payload } = r;
      const safe = r;
      let facts = {};
      try { facts = JSON.parse(payment_payload || '{}'); } catch (_) {}
      // Audit36 integrasi: nominal null/rusak tetap null
      // (UI: nominal belum terbaca), bukan Rp0 palsu server.
      const amt36 = (v) => (v === null || v === undefined ||
        typeof v === 'boolean' || (typeof v === 'string' && !v.trim()) ||
        !Number.isFinite(Number(v))) ? null : Number(v);
      const base36 = amt36(r.amount);
      const uniq36 = amt36(r.qris_unique_code ?? facts.uniqueCode) || 0;
      const total36 = amt36(r.qris_amount_unique);
      return { ...safe, lane: lane.lane, approvable: lane.approvable,
        approveBlockedReason: lane.approvable ? null : lane.reason,
        ownerName: r[nameKey] || '',
        baseAmount: base36,
        uniqueCode: uniq36,
        totalTransfer: total36 !== null && total36 > 0 ? total36
          : (base36 !== null ? base36 + uniq36 : null),
        method: r.payment_gateway || facts.method || '', at: r.created_at };
    });
    // S20: query per lane agar gateway tidak menutup manual.
    const gwList34 = money33.GATEWAY_NAMES.map((g) => `'${g}'`).join(',');
    const topupLaneRows = (table, join, cols) => [
      ...db.prepare(`SELECT ${cols} FROM ${table} t ${join}
        WHERE LOWER(TRIM(COALESCE(t.status,'')))='pending'
          AND LOWER(TRIM(COALESCE(t.payment_gateway,''))) NOT IN (${gwList34})
        ORDER BY t.id DESC LIMIT 200`).all(),
      ...db.prepare(`SELECT ${cols} FROM ${table} t ${join}
        WHERE LOWER(TRIM(COALESCE(t.status,'')))='pending'
          AND LOWER(TRIM(COALESCE(t.payment_gateway,''))) IN (${gwList34})
        ORDER BY t.id DESC LIMIT 200`).all()];
    const agentTopupsAll = decorateTopup(topupLaneRows('agent_topup_requests',
      'LEFT JOIN agents a ON a.id=t.agent_id',
      `t.id, t.agent_id, t.amount, t.payment_gateway, t.payment_order_id,
       t.payment_payload, t.proof_url, t.proof_status, t.created_at,
       NULL AS qris_unique_code, NULL AS qris_amount_unique,
       a.name AS seller_name, a.username AS seller_username`), 'seller_name');
    const customerTopupsAll = decorateTopup(topupLaneRows('customer_topup_requests',
      'LEFT JOIN customers c ON c.id=t.customer_id LEFT JOIN packages p ON p.id=c.package_id',
      `t.id, t.customer_id, t.amount, t.payment_gateway, t.payment_order_id,
       t.payment_payload, t.proof_url, t.proof_status, t.created_at,
       t.qris_unique_code, t.qris_amount_unique,
       c.name AS customer_name, p.name AS package_name`), 'customer_name');
    const pending = {
      agentTopups: agentTopupsAll.filter((r) => r.approvable),
      customerTopups: customerTopupsAll.filter((r) => r.approvable),
      gatewayPending: {
        agentTopups: agentTopupsAll.filter((r) => !r.approvable),
        customerTopups: customerTopupsAll.filter((r) => !r.approvable),
      },
      invoiceProofs: (() => { try { return db.prepare(`SELECT i.id, i.customer_id, i.amount, i.proof_url, i.proof_status,
          i.period_month, i.period_year, i.created_at, i.qris_unique_code,
          i.qris_amount_unique, i.payment_gateway,
          c.name AS customer_name, p.name AS package_name
        FROM invoices i LEFT JOIN customers c ON c.id=i.customer_id
        LEFT JOIN packages p ON p.id=c.package_id
        WHERE LOWER(TRIM(COALESCE(i.status,'')))='unpaid'
          AND LOWER(TRIM(COALESCE(i.proof_status,''))) IN ('pending','submitted')
          AND COALESCE(i.proof_url,'')<>'' ORDER BY i.id DESC LIMIT 200`).all()
          .map((r) => { const a36 = (v) => (v === null || v === undefined ||
              typeof v === 'boolean' || (typeof v === 'string' && !v.trim()) ||
              !Number.isFinite(Number(v))) ? null : Number(v);
            const b36 = a36(r.amount), u36 = a36(r.qris_unique_code) || 0,
              t36 = a36(r.qris_amount_unique);
            return { ...r, approvable: true, ownerName: r.customer_name || '',
            baseAmount: b36,
            uniqueCode: u36,
            totalTransfer: t36 !== null && t36 > 0 ? t36
              : (b36 !== null ? b36 + u36 : null),
            method: r.payment_gateway || '', at: r.created_at,
            periodLabel: money33.periodLabel(r.period_month, r.period_year) }; }); } catch (_) { return []; } })(),
      voucherProofs: (() => { try { return db.prepare(`SELECT id, profile_name, price, proof_url, proof_status,
          buyer_phone, created_at, qris_unique_code, qris_amount_unique, payment_gateway,
          voucher_code, voucher_password, wa_error
        FROM public_voucher_orders WHERE LOWER(TRIM(COALESCE(status,'')))='pending'
          AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted')
          AND COALESCE(proof_url,'')<>'' ORDER BY id DESC LIMIT 200`).all()
          .map((r) => { const { buyer_phone, buyer_name, ...safe } = r;
            // Money Review khusus admin utama: identitas +
            // kode/password voucher utuh (Imam 2026-12-27).
            const rawName = String(buyer_name || '').trim();
            const fullName = rawName || 'Pembeli voucher';
            return { ...safe, approvable: true,
            packageName: r.profile_name || '', ownerName: fullName,
            buyerName: rawName, buyerNameMasked: fullName,
            buyerPhone: buyer_phone || '',
            buyerPhoneMasked: buyer_phone || '', at: r.created_at,
            baseAmount: (r.price === null || r.price === undefined ||
              !Number.isFinite(Number(r.price))) ? null : Number(r.price),
            uniqueCode: Number(r.qris_unique_code || 0) || 0,
            totalTransfer: (Number(r.qris_amount_unique) > 0
              ? Number(r.qris_amount_unique)
              : (r.price === null || r.price === undefined ||
                 !Number.isFinite(Number(r.price))) ? null
                : Number(r.price) + (Number(r.qris_unique_code || 0) || 0)),
            method: r.payment_gateway || '' }; }); } catch (_) { return []; } })(),
      reviewQueue: db.prepare(`SELECT * FROM money_review_queue WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' ORDER BY id DESC LIMIT 200`).all()
        .map((r) => ({ ...m34.sanitizeReviewFacts(r), dedupe_key: r.dedupe_key || '' })),
      // Nama pemilik hutang (seller/pelanggan) untuk UI; owner_id
      // teks, dicocokkan persis per jenis pemilik.
      debts: (() => { try { return db.prepare(`SELECT d.*,
          COALESCE(a.name, c.name, '') AS ownerName,
          COALESCE(a.name, c.name, '') AS owner_name
        FROM money_debts d
        LEFT JOIN agents a ON LOWER(TRIM(COALESCE(d.owner_type,''))) IN ('agent','agents','seller','sellers')
          AND CAST(a.id AS TEXT) = CAST(d.owner_id AS TEXT)
        LEFT JOIN customers c ON LOWER(TRIM(COALESCE(d.owner_type,''))) IN ('customer','customers','pelanggan')
          AND CAST(c.id AS TEXT) = CAST(d.owner_id AS TEXT)
        WHERE LOWER(TRIM(COALESCE(d.status,'')))='open' ORDER BY d.id DESC LIMIT 200`).all(); }
        catch (_) { return db.prepare(`SELECT * FROM money_debts WHERE LOWER(TRIM(COALESCE(status,'')))='open' ORDER BY id DESC LIMIT 200`).all()
          .map((r) => ({ ...r, ownerName: '', owner_name: '' })); } })(),
      // Audit33 S5: piutang batch fisik belum setor untuk UI.
      batchReceivables: money33.batchReceivables(db),
    };
    // Total baris SEBENARNYA per kelompok (daftar dibatasi 200):
    // UI menampilkan "menampilkan X dari Y", bukan tebakan.
    // Topup dihitung per jalur approvable/gateway dengan
    // klasifikasi yang sama seperti barisnya.
    const countLane = (table) => {
      try {
        const rows = db.prepare(`SELECT payment_gateway, payment_order_id,
          payment_payload, proof_url, proof_status FROM ${table}
          WHERE LOWER(TRIM(COALESCE(status,'')))='pending'`).all();
        let approvable = 0;
        for (const r of rows) if (money33.classifyTopupLane(r).approvable) approvable++;
        return { approvable, gateway: rows.length - approvable };
      } catch (_) { return null; }
    };
    const countSql = (sql, fallback) => {
      try { return Number(db.prepare(sql).get().c) || 0; }
      catch (_) { return fallback; }
    };
    const agentLane = countLane('agent_topup_requests');
    const customerLane = countLane('customer_topup_requests');
    pending.totalCounts = {
      agentTopups: agentLane ? agentLane.approvable : pending.agentTopups.length,
      customerTopups: customerLane ? customerLane.approvable : pending.customerTopups.length,
      gatewayPending: (agentLane ? agentLane.gateway : pending.gatewayPending.agentTopups.length) +
        (customerLane ? customerLane.gateway : pending.gatewayPending.customerTopups.length),
      invoiceProofs: countSql(`SELECT COUNT(*) c FROM invoices
        WHERE LOWER(TRIM(COALESCE(status,'')))='unpaid'
          AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted')
          AND COALESCE(proof_url,'')<>''`, pending.invoiceProofs.length),
      voucherProofs: countSql(`SELECT COUNT(*) c FROM public_voucher_orders
        WHERE LOWER(TRIM(COALESCE(status,'')))='pending'
          AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted')
          AND COALESCE(proof_url,'')<>''`, pending.voucherProofs.length),
      reviewQueue: countSql(`SELECT COUNT(*) c FROM money_review_queue WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending'`,
        pending.reviewQueue.length),
      debts: countSql(`SELECT COUNT(*) c FROM money_debts WHERE LOWER(TRIM(COALESCE(status,'')))='open'`,
        pending.debts.length),
      batchReceivables: pending.batchReceivables.totalCount,
    };
    pending.totals = pending.totalCounts;
    // S20: total piutang UI data (semua baris, bukan 200 tampil).
    pending.receivablesTotal = Number(pending.batchReceivables.totalAmount || 0) +
      Number(db.prepare(`SELECT COALESCE(SUM(amount),0) t FROM money_debts WHERE LOWER(TRIM(COALESCE(status,'')))='open'`).get()?.t || 0);
    res.json({ ok: true, pending });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Audit33 S5: aksi setor piutang batch fisik, tercatat audit.
router.post('/api/money-review/batch/:id/settle', requireAdminSession, restrictToAdmin, express.json(), (req, res) => {
  try {
    // Audit35 T6: kunci idempotensi dialog wajib agar retry
    // setor parsial tidak dobel; dialog baru = kunci baru.
    const idemKey35 = String(req.body?.idempotency_key || req.body?.idempotencyKey ||
      req.body?.clientRequestId || req.headers['idempotency-key'] || '').trim();
    if (!idemKey35)
      return res.status(400).json({ ok: false,
        error: 'Setor batch wajib idempotency_key dari dialog (satu kunci per dialog setor) agar retry tidak dobel.' });
    // Audit37 #1: dialog Money Review mengirim nominal+metode
    // eksplisit; tanpa keduanya setor tidak ditebak penuh.
    if (req.body?.amount === undefined || req.body?.amount === null ||
        req.body?.amount === '' || !String(req.body?.method || '').trim())
      return res.status(400).json({ ok: false,
        error: 'Setor piutang wajib amount + method (tunai/transfer/qris) dari dialog Money Review.' });
    const result = require('../services/moneyAudit33Service').settleBatch(db, {
      batchId: req.params.id, // Audit44 #7 ID ketat
      actor: { type: 'admin', name: req.session.adminUser || 'Admin' },
      amount: req.body?.amount, method: req.body?.method,
      note: String(req.body?.note || ''),
      idempotencyKey: idemKey35 });
    res.json({ ok: true, ...result });
  } catch (e) { res.status(e.statusCode || 500).json({ ok: false, error: e.message, alreadyDecided: Boolean(e.alreadyDecided) }); }
});
// Audit33 R4: pelunasan hutang tercatat.
router.post('/api/money-review/debts/:id/settle', requireAdminSession, restrictToAdmin, express.json(), (req, res) => {
  try {
    // Audit35 T6: nominal+metode wajib; dibayar vs diikhlaskan jelas.
    if (req.body?.amount === undefined || !String(req.body?.method || '').trim())
      return res.status(400).json({ ok: false,
        error: 'Pelunasan hutang wajib amount + method (tunai/transfer/qris/saldo/ikhlas). Hutang tidak dilunasi tanpa nominal+metode.' });
    // Audit37 #4: kunci dialog wajib agar retry pelunasan
    // sebagian (hasil tak pasti) tidak mengurangi hutang dobel.
    const idemKey37 = String(req.body?.idempotency_key || req.body?.idempotencyKey ||
      req.body?.clientRequestId || req.headers['idempotency-key'] || '').trim();
    if (!idemKey37)
      return res.status(400).json({ ok: false,
        error: 'Pelunasan hutang wajib idempotency_key dari dialog (satu kunci per dialog pelunasan) agar retry tidak dobel.' });
    const result = require('../services/moneyAudit35Service').settleDebt35(db, {
      debtId: req.params.id, // Audit44 #7
      actor: { type: 'admin', name: req.session.adminUser || 'Admin' },
      note: String(req.body?.note || ''), amount: req.body.amount,
      method: req.body.method, idempotencyKey: idemKey37,
      forgiven: ['1','true','yes'].includes(String(req.body?.forgiven || '').toLowerCase()) });
    res.json({ ok: true, ...result });
  } catch (e) { res.status(e.statusCode || 500).json({ ok: false, error: e.message, alreadyDecided: Boolean(e.alreadyDecided) }); }
});
router.post('/api/money-review/:entityType/:id/:decision', requireAdminSession, restrictToAdmin, express.json(), async (req, res) => {
  try {
    const entityType = String(req.params.entityType || '');
    const decision = String(req.params.decision || '');
    if (!['agent_topup', 'customer_topup', 'invoice', 'voucher_order'].includes(entityType))
      return res.status(400).json({ ok: false, error: 'Jenis verifikasi tidak dikenal.' });
    if (!['approve', 'reject'].includes(decision))
      return res.status(400).json({ ok: false, error: 'Keputusan wajib approve/reject.' });
    const result = require('../services/moneyReversalService').decideManualPayment(db, {
      entityType, entityId: req.params.id, decision, // Audit44 #7
      actor: { type: 'admin', name: req.session.adminUser || 'Admin' },
      reason: String(req.body?.reason || '')
    });
    // Voucher approve: fulfillment MikroTik jalur existing.
    let fulfillment = null;
    if (result.needsFulfillment) {
      try {
        const voucherPaymentSvc = require('../services/voucherPaymentService');
        if (typeof voucherPaymentSvc.fulfillPaidVoucherOrder === 'function') {
          fulfillment = await voucherPaymentSvc.fulfillPaidVoucherOrder(result.entityId);
        } else {
          require('../services/moneyAudit32Service').queueReviewAndAlert(db, {
            kind: 'voucher_fulfill_manual', entityType: 'voucher_order', entityId: result.entityId,
            amount: result.amount, reason: 'Bukti bayar voucher disetujui; fulfillment MikroTik perlu dijalankan.',
            dedupeKey: 'manual-voucher-fulfill:' + result.entityId });
          fulfillment = { queued: true };
        }
      } catch (e) {
        require('../services/moneyAudit32Service').queueReviewAndAlert(db, {
          kind: 'voucher_fulfill_failed', entityType: 'voucher_order', entityId: result.entityId,
          amount: result.amount, reason: 'Fulfillment voucher sesudah approve manual gagal: ' + e.message,
          dedupeKey: 'manual-voucher-fulfill-fail:' + result.entityId });
        fulfillment = { error: e.message };
      }
    }
    const { row, ...safe } = result;
    res.json({ ok: true, ...safe, fulfillment });
  } catch (e) {
    res.status(e.statusCode || 500).json({ ok: false, error: e.message, alreadyDecided: Boolean(e.alreadyDecided) });
  }
});
router.post('/api/money-review/queue/:id/resolve', requireAdminSession, restrictToAdmin, express.json(), (req, res) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) return res.status(400).json({ ok: false, error: 'Alasan penyelesaian review wajib diisi.' });
    // Audit35 R20: resolve + audit trail ID/pelaku/alasan satu transaksi.
    try {
      require('../services/moneyAudit35Service').resolveMoneyReview(db, {
        id: req.params.id, // Audit44 #7
        actor: { type: 'admin', name: req.session.adminUser || 'Admin' }, reason });
    } catch (e) {
      return res.status(e.statusCode || 409).json({ ok: false, error: e.message });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ─── BILLING ───────────────────────────────────────────────────────────────
router.get('/billing', requireAdminSession, requireSidebarMenuAccess('billing'), (req, res) => {
  const timeInfo = getCurrentTimeInfo();
  // Validasi filter: bulan/tahun/status tak valid tidak boleh menghasilkan
  // label "undefined" atau ringkasan yang beda dari daftar.
  const _m = parseInt(req.query.month, 10);
  const filterMonth = (_m >= 1 && _m <= 12) ? _m : '';
  const _y = parseInt(req.query.year, 10);
  const filterYear = (_y >= 2000 && _y <= Math.max(2040, timeInfo.year + 14)) ? _y : timeInfo.year;
  const filterStatus = ['all', 'paid', 'unpaid'].includes(String(req.query.status || 'all')) ? String(req.query.status || 'all') : 'all';
  const search = String(req.query.search || '').slice(0, 100);
  const summary = billingSvc.getInvoiceSummary(filterMonth || null, filterYear);
  const invoices = billingSvc.getAllInvoices({ month: filterMonth, year: filterYear, status: filterStatus, search });
  res.render('admin/billing', {
    title: 'Tagihan', company: company(), activePage: 'billing',
    invoices, summary, filterMonth, filterYear: parseInt(filterYear), filterStatus, search, msg: flashMsg(req),
    currentPeriodIndex: receivablePeriod.currentPeriodIndex(getCurrentDateInTimezone())
  });
});

router.get('/billing/:id/print', requireAdminSession, (req, res) => {
  const inv = billingSvc.getInvoiceById(req.params.id);
  if (!inv) return res.status(404).send('Invoice tidak ditemukan');
  
  const customer = customerSvc.getCustomerById(inv.customer_id);
  if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

  const settings = getSettings();
  res.render('admin/print_invoice', {
    invoice: inv,
    isPaidInvoice: moneyPolicy.isPaidInvoiceStatus(inv.status),
    customer,
    company: settings.company_header || 'GOBESNET',
    settings
  });
});

router.get('/billing/:id/print-thermal', requireAdminSession, (req, res) => {
  const inv = billingSvc.getInvoiceById(req.params.id);
  if (!inv) return res.status(404).send('Invoice tidak ditemukan');
  
  const customer = customerSvc.getCustomerById(inv.customer_id);
  if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

  const settings = getSettings();
  res.render('collector/print_thermal', {
    invoice: inv,
    customer,
    company: settings.company_header || 'GOBESNET',
    settings,
    collectorName: req.session.adminUsername || 'Admin',
    formatDateLocal,
    formatTimeLocal,
    getNowLocal
  });
});

router.get('/billing/:id/pdf', requireAdminSession, async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) return res.status(404).send('Invoice tidak ditemukan');
    
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

    const settings = getSettings();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);
    
    const safeName = (customer.name || 'Pelanggan').replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `Invoice_INV-${String(inv.id).padStart(4, '0')}_${safeName}.pdf`;
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Content-Length': pdfBuffer.length
    });
    return res.send(pdfBuffer);
  } catch (err) {
    logger.error(`[PDF Download] Error: ${err.message}`);
    return res.status(500).send('Gagal generate PDF invoice: ' + err.message);
  }
});

router.post('/billing/:id/send-pdf-wa', requireAdminSession, async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) return res.json({ success: false, message: 'Invoice tidak ditemukan' });
    
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.json({ success: false, message: 'Data pelanggan tidak ditemukan' });
    if (!customer.phone) return res.json({ success: false, message: 'Nomor WhatsApp pelanggan belum terisi' });

    const settings = getSettings();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);

    const mns = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agt','Sep','Okt','Nov','Des'];
    const periodStr = moneyPolicy.periodLabel(inv.period_month, inv.period_year);
    const safeName = (customer.name || 'Pelanggan').replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `Invoice_${inv.id}_${safeName}.pdf`;
    const invStatusText = String(inv.status || '').trim().toLowerCase();
    const statusText = billingSvc.isPaidInvoiceStatus(inv.status) ? 'LUNAS'
      : invStatusText === 'unpaid' ? 'BELUM BAYAR' : 'STATUS BELUM TERBACA';
    
    const caption = `📄 *INVOICE PEMBAYARAN INTERNET*\n\nYth. *${customer.name}*,\nBerikut kami lampirkan dokumen resmi Invoice Pembayaran Internet untuk periode *${periodStr}*.\n\n💰 *Total Tagihan:* ${moneyPolicy.moneyLabel(inv.amount)}\n📌 *Status:* *${statusText}*\n\nTerima kasih telah menggunakan layanan *${settings.company_header || 'GOBESNET'}*!`;

    const { sendWADocumentDetailed, whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (whatsappStatus.connection !== 'open') {
      return res.json({ success: false, message: 'Bot WhatsApp belum terhubung' });
    }

    const pdfScope = 'web-invoice-pdf-wa:' + inv.id + ':' +
      (moneyPolicy.idempotencyKeyOf(req) || ('auto-' + Math.floor(Date.now() / 600000)));
    const pdfClaim = moneyIdemStore.claim(pdfScope, String(customer.phone) + ':' + invStatusText);
    if (pdfClaim.state === 'done') return res.json({ ...pdfClaim.result, duplicate: true });
    if (pdfClaim.state === 'pending') {
      return res.json({ success: false, message: 'Pengiriman PDF tagihan ini sedang diproses. Tunggu, jangan kirim lagi.' });
    }
    if (pdfClaim.state === 'conflict') {
      return res.json({ success: false, message: 'Data tagihan berubah. Muat ulang lalu coba lagi.' });
    }
    moneyIdemStore.beginEffect(pdfScope);
    const docRes = await sendWADocumentDetailed(customer.phone, pdfBuffer, filename, caption, 'application/pdf', { category: 'manual', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'billing', dedupeKey: 'invoice-pdf:' + inv.id });
    if (docRes.sent) {
      const pdfPayload = { success: true, message: `Invoice PDF berhasil dikirim ke WhatsApp ${customer.name} (${customer.phone})` };
      moneyIdemStore.complete(pdfScope, pdfPayload);
      return res.json(pdfPayload);
    } else if (docRes.provenFailed) {
      moneyIdemStore.releaseProvenNoEffect(pdfScope, 'PDF WA terbukti belum terkirim/terantre');
      return res.json({ success: false, message: 'Gagal mengirim dokumen PDF ke WhatsApp' });
    } else {
      // Uncertain: kunci idempotensi TIDAK dilepas, retry tidak
      // mengirim PDF dobel; admin memeriksa chat pelanggan dulu.
      return res.json({ success: false, uncertain: true,
        message: 'Status kirim PDF belum terbukti. Jangan kirim ulang dulu; periksa chat WhatsApp pelanggan.' });
    }
  } catch (err) {
    logger.error(`[Send PDF WA] Error: ${err.message}`);
    return res.json({ success: false, message: 'Gagal kirim PDF: ' + err.message });
  }
});

router.post('/billing/generate', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { month, year } = req.body;
    const count = billingSvc.generateMonthlyInvoices(month, year); // Audit32: parse ketat di service (12abc ditolak)
    req.session._msg = { type: 'success', text: `${count} tagihan baru berhasil digenerate untuk periode ${month}/${year}.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal generate: ' + e.message };
  }
  res.redirect('/admin/billing');
});

router.get('/api/billing/unpaid/:customerId', requireAdmin, (req, res) => {
  try {
    const invoices = billingSvc.getUnpaidInvoicesByCustomerId(req.params.customerId);
    res.json(invoices);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/customers/:id/paid-months', requireAdmin, (req, res) => {
  try {
    const year = parseInt(req.query.year || getCurrentTimeInfo().year);
    const months = billingSvc.getPaidMonthsForCustomerYear(req.params.id, year);
    res.json({ year, months });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/customers/:id/billing-year', requireAdmin, (req, res) => {
  try {
    const year = parseInt(req.query.year || getCurrentTimeInfo().year);
    const summary = billingSvc.getCustomerBillingYearSummary(req.params.id, year);
    res.json(summary);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/billing/pay-bulk', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  let bulkScope41 = null;
  let bulkEffect41 = false;
  try {
    const { invoice_ids, paid_by_name, notes } = req.body;
    // Dedupe ID: tagihan yang sama dipilih dua kali hanya dibayar
    // dan di-WA sekali. Guard atomik markAsPaid (status persis
    // unpaid + nominal sah di transaksi) membuat klik dobel aman
    // walau form lama tidak membawa kunci idempotency.
    const ids = moneyPolicy.dedupePositiveIds(
      Array.isArray(invoice_ids) ? invoice_ids : [invoice_ids]);
    const paidBy = resolvePaidByName(req, paid_by_name);
    if (!ids.length) throw new Error('Tidak ada tagihan yang dipilih');
    if (isCashierOnlySession(req)) {
      const byCustomer = new Map();
      for (const id of ids) {
        const inv = billingSvc.getInvoiceById(id);
        if (!inv) throw new Error('Tagihan #' + id + ' tidak ditemukan. Tidak ada yang dibayar.');
        if (!byCustomer.has(Number(inv.customer_id))) byCustomer.set(Number(inv.customer_id), []);
        byCustomer.get(Number(inv.customer_id)).push(Number(inv.id));
      }
      for (const [cid, sel] of byCustomer) assertCashierOldestFirst(req, cid, sel);
    }

    // Audit32: idempotency + pravalidasi SEMUA sebelum satu pun
    // dilunasi (tidak setengah jalan).
    const bulkIdemKey = moneyPolicy.idempotencyKeyOf(req);
    const bulkScope = bulkIdemKey ? 'web-pay-bulk:' + bulkIdemKey : null;
    bulkScope41 = bulkScope;
    if (bulkScope) {
      const claim = moneyIdemStore.claim(bulkScope, ids.join(',') + ':' + paidBy);
      if (claim.state === 'done' || claim.state === 'pending') {
        req.session._msg = { type: 'warning', text: 'Pembayaran massal ini sudah/sedang diproses; tidak dibayar ulang.' };
        return res.redirect(safeBackRedirect(req, '/admin'));
      }
      if (claim.state === 'conflict') throw new Error('Form pembayaran massal berubah. Muat ulang.');
      moneyIdemStore.beginEffect(bulkScope);
    }
    for (const id of ids) {
      const inv0 = billingSvc.getInvoiceById(id);
      if (!inv0) throw new Error('Tagihan #' + id + ' tidak ditemukan. Tidak ada yang dibayar.');
      const g0 = moneyPolicy.invoicePayableGuard(inv0, { expectedCustomerId: inv0.customer_id });
      if (!g0.ok && !g0.alreadyPaid) throw new Error('Tagihan #' + id + ': ' + g0.message + ' Tidak ada yang dibayar.');
    }
    const paidByCustomer = new Map();
    const touchedCustomerIds = new Set();
    const failedIds = [];
    const alreadyPaidIds = [];
    let paidCount = 0;
    let paidTotal = 0;
    billingSvc.withDeferredPaidEffects(() => db.transaction(() => { for (const id of ids) {
      const inv = billingSvc.getInvoiceById(id);
      if (!inv) throw new Error('Tagihan #' + id + ' tidak ditemukan. Tidak ada yang dibayar.');
      const result = billingSvc.markAsPaid(id, paidBy, notes, {
        type: sessionRole(req) || 'admin', name: paidBy,
        expectedCustomerId: inv.customer_id,
        expectedAmount: moneyPolicy.parsePositiveIntMoney(inv.amount) ?? undefined
      });
      if (result.changes === 1) {
        paidCount++;
        paidTotal += Number(result.invoice?.amount || inv.amount || 0);
        const customerId = Number(inv.customer_id || 0);
        if (customerId > 0) touchedCustomerIds.add(customerId);
        if (!paidByCustomer.has(customerId)) paidByCustomer.set(customerId, []);
        paidByCustomer.get(customerId).push({
          id: inv.id,
          amount: Number(result.invoice?.amount || inv.amount || 0),
          period_month: inv.period_month,
          period_year: inv.period_year
        });
      } else if (result.alreadyPaid || billingSvc.isPaidInvoiceStatus(inv.status)) {
        alreadyPaidIds.push(id);
      } else {
        throw new Error('Tagihan #' + id + ' gagal dilunasi. Tidak ada yang dibayar.');
      }
    } })());
    bulkEffect41 = paidCount > 0;

    const customersSnapshot = customerSvc.getAllCustomers();
    let actFail42 = 0;
    for (const customerId of touchedCustomerIds) {
      const freshCustomer = customersSnapshot.find(c => Number(c.id) === Number(customerId));
      if (freshCustomer && require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(freshCustomer.status) && Number(freshCustomer.due_unpaid_count || 0) === 0) { // Audit44 integrasi
        const act42 = require('../utils/activateResult')
          .interpretActivateResult(
            await customerSvc.activateCustomer(customerId));
        if (!act42.ok) actFail42++;
      }
    }

    // WA hanya untuk baris yang benar-benar berubah pada request ini.
    for (const [customerId, paidInvoices] of paidByCustomer.entries()) {
      if (!paidInvoices || paidInvoices.length === 0) continue;
      const customer = customerSvc.getCustomerById(customerId);
      if (customer && customer.phone) {
        const total = paidInvoices.reduce((a, b) => a + Number(b.amount || 0), 0);
        const periods = paidInvoices
          .map(x => whatsappService.formatIndonesianPeriod(x.period_month, x.period_year))
          .slice(0, 10)
          .join(', ') + (paidInvoices.length > 10 ? `, +${paidInvoices.length - 10} lainnya` : '');
        const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
        await sendPaymentSuccessWA(
          customer.phone,
          customer.name,
          periods,
          Number(total || 0).toLocaleString('id-ID'),
          paidBy,
          {
            customerId: customer.id,
            invoiceId: paidInvoices.map(x => x.id).join(', '),
            username: customer.pppoe_username || customer.id,
            packageName: pkg?.name || customer.package_name || '-',
            paidAt: new Date()
          }
        );
      }
    }

    if (bulkScope) { try { moneyIdemStore.complete(bulkScope, { paidCount, paidTotal }); } catch (_) {} }
    const parts = [`${paidCount} tagihan dilunasi (total Rp ${paidTotal.toLocaleString('id-ID')}).`];
    if (alreadyPaidIds.length) parts.push(`${alreadyPaidIds.length} sudah lunas sebelumnya (#${alreadyPaidIds.join(', #')}), WA tidak dikirim ulang.`);
    if (failedIds.length) parts.push(`Gagal: #${failedIds.join(', #')}.`);
    if (actFail42) parts.push(`Buka isolir ${actFail42} pelanggan belum terbukti di MikroTik/maintenance; periksa Money Review.`);
    req.session._msg = { type: (failedIds.length || actFail42) ? 'warning' : 'success', text: parts.join(' ') };
  } catch (e) {
    // Audit41: pravalidasi/penolakan sebelum satu pun lunas =
    // terbukti tanpa efek, kunci dilepas untuk retry form sama.
    // Sudah ada yang lunas = kunci dipertahankan (tidak dobel).
    if (bulkScope41 && !bulkEffect41) {
      try { moneyIdemStore.releaseProvenNoEffect(bulkScope41,
        'pay-bulk terbukti tanpa efek: ' + e.message); } catch (_) {}
    }
    req.session._msg = { type: 'error', text: 'Gagal bayar massal: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/billing/delete-bulk', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { invoice_ids } = req.body;
    const clean = moneyPolicy.dedupePositiveIds(
      Array.isArray(invoice_ids) ? invoice_ids : [invoice_ids]);
    if (!clean.length) throw new Error('Tidak ada tagihan yang dipilih');
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 3) {
      throw new Error('Alasan hapus massal wajib diisi (minimal 3 karakter). Tidak ada tagihan yang dihapus.');
    }
    const actor = invoiceAdminActor(req);
    // Hitung perubahan NYATA saja: tagihan lunas/tidak ditemukan/
    // status belum terbaca dilewati dan dilaporkan per ID,
    // bukan dihitung berhasil (audit31).
    let deleted = 0;
    const skipped = [];
    for (const id of clean) {
      try {
        const result = billingSvc.deleteInvoice(id, actor, reason);
        if (result && result.changes === 1) deleted++;
        else skipped.push('#' + id + ' (tidak berubah)');
      } catch (e) {
        skipped.push('#' + id + ' (' + e.message + ')');
      }
    }
    const parts = [`${deleted} tagihan berhasil dihapus.`];
    if (skipped.length) {
      parts.push(`${skipped.length} dilewati: ${skipped.slice(0, 10).join('; ')}` +
        (skipped.length > 10 ? `; +${skipped.length - 10} lainnya` : '') + '.');
    }
    req.session._msg = {
      type: deleted === 0 ? 'error' : (skipped.length ? 'warning' : 'success'),
      text: parts.join(' '),
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus massal: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/billing/:id/pay', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  let payScope = null;
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    const paidBy = resolvePaidByName(req, req.body.paid_by_name);
    const wasPaid = billingSvc.isPaidInvoiceStatus(inv.status);
    if (!wasPaid) assertCashierOldestFirst(req, inv.customer_id, [inv.id]);
    // Idempotency form web (satu kunci per dialog).
    const payKey = moneyPolicy.idempotencyKeyOf(req);
    if (payKey && !wasPaid) {
      payScope = 'web-pay:' + payKey;
      const claim = moneyIdemStore.claim(payScope, inv.id + ':' + paidBy);
      if (claim.state === 'done' || claim.state === 'pending') {
        req.session._msg = { type: 'warning', text: 'Pembayaran ini sudah/sedang diproses; tidak dibayar ulang.' };
        return res.redirect(safeBackRedirect(req, '/admin'));
      }
      if (claim.state === 'conflict') throw new Error('Form pembayaran berubah. Muat ulang.');
      moneyIdemStore.beginEffect(payScope);
    }
    // Guard atomik markAsPaid: klik dobel hanya satu yang berubah,
    // WA hanya bila request ini yang melunasi.
    const result = wasPaid ? { changes: 0, alreadyPaid: true }
      : billingSvc.markAsPaid(req.params.id, paidBy, req.body.notes, {
          type: sessionRole(req) || 'admin', name: paidBy,
          expectedCustomerId: inv.customer_id,
          expectedAmount: moneyPolicy.parsePositiveIntMoney(inv.amount) ?? undefined
        });
    if (!result.changes && !result.alreadyPaid) {
      if (payScope) moneyIdemStore.releaseProvenNoEffect(payScope, 'markAsPaid tanpa perubahan');
      throw new Error(result.error || 'Tagihan berubah/status belum terbaca; tidak dilunasi.');
    }
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (result.changes === 1 && customer && customer.phone) {
      const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
      await sendPaymentSuccessWA(
        customer.phone,
        customer.name,
        `${inv.period_month}/${inv.period_year}`,
        Number(result.invoice?.amount || inv.amount || 0).toLocaleString('id-ID'),
        paidBy,
        {
          customerId: customer.id,
          invoiceId: inv.id,
          username: customer.pppoe_username || customer.id,
          packageName: pkg?.name || customer.package_name || '-',
          paidAt: new Date()
        }
      );
    }
    let actWarn42 = '';
    if (customer && require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(customer.status)) { // Audit44 integrasi
      // Anomali 26 Des #4: hanya tunggakan JATUH TEMPO (periode
      // <= bulan berjalan) menahan buka isolir; tagihan bulan
      // depan yang sudah digenerate tidak menahan.
      const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND (period_year*12+period_month) <= (CAST(strftime('%Y', NOW_LOCAL()) AS INTEGER)*12+CAST(strftime('%m', NOW_LOCAL()) AS INTEGER))").get(inv.customer_id)?.cnt || 0;
      if (unpaidCount === 0) {
        actWarn42 = require('../utils/activateResult')
          .activateWarningText(await customerSvc.activateCustomer(inv.customer_id));
      }
    }
    if (payScope) moneyIdemStore.complete(payScope, { ok: true, changes: result.changes });
    req.session._msg = { type: actWarn42 ? 'warning' : 'success', text: (result.changes === 1
      ? 'Tagihan berhasil ditandai lunas.'
      : 'Tagihan ini memang sudah lunas sebelumnya. WA tidak dikirim ulang.') + actWarn42 };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/billing/:id/unpay', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const result = billingSvc.markAsUnpaid(
      req.params.id, invoiceAdminActor(req), String(req.body?.reason || ''));
    req.session._msg = { type: 'success', text: 'Lunas tagihan dibatalkan, status kembali Belum Bayar.' +
      (result && result.reversal
        ? ` Saldo Seller ${result.reversal.agentName || ('#' + result.reversal.agentId)} dikembalikan Rp ${Number(result.reversal.amount).toLocaleString('id-ID')} (ledger reversal #${result.reversal.txId}).`
        : '') };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal batal lunas: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/billing/:id/qris-assign', requireAdminSession, (req, res) => {
  try {
    // Audit39 #2: kode QRIS tidak diubah selama maintenance.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembuatan kode QRIS tagihan');
    const invId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    if (!Number.isFinite(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');

    const force = String(req.query.force || '') === '1';
    const inv = db.prepare('SELECT id, status, amount, qris_amount_unique, customer_id FROM invoices WHERE id=?').get(invId);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    if (String(inv.status || '').trim().toLowerCase() !== 'unpaid') throw new Error('Hanya tagihan BELUM BAYAR yang bisa dibuat kode QRIS.');

    const { uniqueCode, amountUnique } = uniqueCodeService.ensureInvoiceQrisUnique(inv, force);
    req.session._msg = { type: 'success', text: `Kode QRIS dibuat: Rp ${Number(amountUnique).toLocaleString('id-ID')} (kode ${uniqueCode}).` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membuat kode QRIS: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/billing/:id/qris-clear', requireAdminSession, (req, res) => {
  try {
    // Audit39 #2: kode QRIS tidak dihapus selama maintenance.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'penghapusan kode QRIS tagihan');
    const invId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    if (!Number.isSafeInteger(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(invId);
    if (!inv) throw new Error('Tagihan tidak ditemukan.');
    if (String(inv.status || '').trim().toLowerCase() !== 'unpaid')
      throw new Error('Kode QRIS hanya bisa dihapus dari tagihan belum bayar (status: ' + inv.status + ').');
    if (!inv.qris_amount_unique) throw new Error('Tagihan ini tidak punya kode QRIS; tidak ada yang dihapus.');
    // QR tersebar tidak mati: riwayat snapshot asli + karantina.
    // P1 26 Des: preserve gagal (legacy tanpa snapshot) =
    // karantina 45 hari + Money Review, bukan bebas 3 hari;
    // karantina pun gagal = kode tidak dihapus.
    const keptClear = uniqueCodeService.preserveOrQuarantineIssuedQr(
      inv, inv.customer_id, 'invoice-qris-clear');
    if (!keptClear.preserved && !keptClear.quarantined)
      throw new Error('QR lama gagal dicatat riwayat dan gagal dikarantina; kode QRIS tidak dihapus agar nominalnya tidak dipakai pelanggan lain.');
    uniqueCodeService.quarantineUniqueAmount(inv.qris_amount_unique, 'invoice-qris-clear:' + invId);
    const r = db.prepare(`
      UPDATE invoices
      SET qris_unique_code=NULL, qris_amount_unique=NULL, qris_assigned_at=NULL
      WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND qris_amount_unique IS NOT NULL
    `).run(invId);
    if (r.changes !== 1) throw new Error('Tagihan berubah saat kode QRIS dihapus.');
    try { require('../services/auditTrailService').logAuditTrail({
      action: 'QRIS_CLEAR', entity_type: 'invoice', entity_id: String(invId),
      actor_type: sessionRole(req) || 'admin', actor_name: resolvePaidByName(req, 'Admin'),
      details: { previousAmountUnique: inv.qris_amount_unique } }); } catch (_) {}
    req.session._msg = { type: 'success', text: keptClear.preserved
      ? 'Kode QRIS dihapus dari tagihan.'
      : 'Kode QRIS dihapus dari tagihan. QR lama gagal dicatat riwayat, nominalnya dikarantina 45 hari + masuk Money Review agar tidak dipakai pelanggan lain.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menghapus kode QRIS: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/billing/:id/whatsapp', requireAdminSession, async (req, res) => {
  try {
    const waEnabled = require('../utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_enabled', false), false);
    const billingEnabled = require('../utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_billing_to_customer_enabled', true), true);
    if (!waEnabled) throw new Error('Notifikasi WhatsApp sedang dinonaktifkan di Pengaturan.');
    if (!billingEnabled) throw new Error('Notifikasi tagihan WhatsApp ke pelanggan sedang dinonaktifkan.');

    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer || !customer.phone) throw new Error('Nomor WhatsApp pelanggan tidak ditemukan');

    const { sendWA, sendWAImageDetailed, whatsappStatus } = await import('../services/whatsappBot.mjs');
    
    if (whatsappStatus.connection !== 'open') {
      throw new Error('Bot WhatsApp belum terhubung. Silakan cek status WhatsApp di menu Admin.');
    }

    const unpaidAll = billingSvc.getUnpaidInvoicesByCustomerId(customer.id) || [];
    const unpaidInvoices = require('../services/moneyAudit33Service')
      .dueInvoices(unpaidAll, new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' })));
    const summary = whatsappService.formatUnpaidInvoicesSummary(
      (unpaidInvoices && unpaidInvoices.length > 0) ? unpaidInvoices : [inv]
    );
    const totalTagihan = summary.totalAmount > 0 ? summary.totalAmount : Number(inv.amount || 0);
    const rincianBulan = summary.periodText;
    const rincianDetail = summary.isMultiple ? `📋 *Rincian Tunggakan:*\n${summary.breakdownText}\n` : '';

    let qrisAmountUnique = Number(inv.qris_amount_unique || 0) || 0;
    let qrisCode = Number(inv.qris_unique_code || 0) || 0;
    const qrisQrUrl = String(getSetting('qris_static_qr_url', '') || '').trim();
    const qrisPayloadSetting = String(getSetting('qris_static_payload', '') || '');
    const qrisEnabledRaw = getSetting('qris_static_enabled', true);
    const qrisEnabled = require('../utils/backupSchedule').parseBooleanSetting(qrisEnabledRaw, true); // Audit44 #2
    const hasStaticQris = qrisEnabled && (!!qrisQrUrl || !!String(qrisPayloadSetting || '').trim());

    const baseAmount = totalTagihan > 0 ? totalTagihan : Number(inv.amount || 0);

    if (hasStaticQris && String(inv.status || '').trim().toLowerCase() === 'unpaid') {
      const ensured = uniqueCodeService.ensureInvoiceQrisUnique(inv, false);
      qrisAmountUnique = ensured.amountUnique;
      qrisCode = ensured.uniqueCode;
      if (qrisAmountUnique - qrisCode !== baseAmount)
        throw new Error('Nominal QRIS tidak sama total tagihan; WA tidak dikirim');
    }

    const normalizeQrisPayload = (raw) => {
      let s = String(raw || '').replace(/[\r\n\t]+/g, '').trim();
      const idx = s.indexOf('000201');
      if (idx > 0) s = s.slice(idx);
      const lastCrc = s.lastIndexOf('6304');
      if (lastCrc >= 0 && s.length >= lastCrc + 8) {
        s = s.slice(0, lastCrc + 8);
      }
      return s;
    };
    const crc16CcittFalse = (input) => {
      const s = String(input || '');
      let crc = 0xffff;
      for (let i = 0; i < s.length; i++) {
        crc ^= (s.charCodeAt(i) & 0xff) << 8;
        for (let b = 0; b < 8; b++) {
          if (crc & 0x8000) crc = ((crc << 1) ^ 0x1021) & 0xffff;
          else crc = (crc << 1) & 0xffff;
        }
      }
      return crc & 0xffff;
    };
    const parseEmvTlvString = (input) => {
      const raw = String(input || '').replace(/[\r\n\t]+/g, '').trim();
      if (!raw) throw new Error('QRIS payload kosong');
      if (raw.length < 8) throw new Error('QRIS payload terlalu pendek');
      const items = [];
      let i = 0;
      while (i < raw.length) {
        if (i + 4 > raw.length) throw new Error('QRIS payload TLV tidak valid');
        const tag = raw.slice(i, i + 2);
        const lenStr = raw.slice(i + 2, i + 4);
        if (!/^\d{2}$/.test(lenStr)) throw new Error('QRIS payload TLV length tidak valid');
        const len = Number(lenStr);
        const start = i + 4;
        const end = start + len;
        if (end > raw.length) throw new Error('QRIS payload TLV length melebihi data');
        const value = raw.slice(start, end);
        items.push({ tag, value });
        i = end;
      }
      return items;
    };
    const buildEmvTlvString = (items) => {
      const list = Array.isArray(items) ? items : [];
      let out = '';
      for (const it of list) {
        const tag = String(it?.tag || '');
        const value = String(it?.value ?? '');
        const len = value.length;
        if (!/^\d{2}$/.test(tag)) throw new Error('Tag TLV tidak valid');
        if (len > 99) throw new Error('TLV length > 99 tidak didukung');
        out += tag + String(len).padStart(2, '0') + value;
      }
      return out;
    };
    const convertStaticQrisToDynamic = (staticPayload, amount) => {
      const amt = Math.max(0, Math.floor(Number(amount || 0) || 0));
      if (!amt) throw new Error('Nominal QRIS dinamis tidak valid');
      const source = parseEmvTlvString(staticPayload)
        .filter(x => x && x.tag)
        .map(x => ({ tag: String(x.tag), value: String(x.value ?? '') }));
      const managed = new Set(['54', '55', '56', '57', '63']);
      const result = [];
      let amountInserted = false;
      for (const el of source) {
        if (managed.has(el.tag)) continue;
        if (el.tag === '01') {
          result.push({ tag: '01', value: '12' });
          continue;
        }
        if (el.tag === '58' && !amountInserted) {
          result.push({ tag: '54', value: String(amt) });
          amountInserted = true;
        }
        result.push(el);
      }
      if (!amountInserted) result.push({ tag: '54', value: String(amt) });
      const body = buildEmvTlvString(result);
      const partial = body + '6304';
      const crc = crc16CcittFalse(partial).toString(16).toUpperCase().padStart(4, '0');
      return partial + crc;
    };

    let _decodedCache = global.__adminQrisDecodedCache || { file: '', mtimeMs: 0, payload: '' };
    const decodeQrisPayloadFromUploadedQr = async () => {
      const m = String(qrisQrUrl || '').match(/^\/uploads\/qris\/([^/?#]+)$/i);
      if (!m || !m[1]) return '';
      const safeName = path.basename(String(m[1]));
      const filePath = path.join(__dirname, '../public/uploads/qris', safeName);
      let st = null;
      try {
        st = await fs.promises.stat(filePath);
      } catch {
        return '';
      }
      if (_decodedCache.file === safeName && _decodedCache.mtimeMs === st.mtimeMs && _decodedCache.payload) {
        return _decodedCache.payload;
      }
      try {
        const buf = await fs.promises.readFile(filePath);
        const img = await Jimp.read(buf);
        const rgba = new Uint8ClampedArray(img.bitmap.data.buffer, img.bitmap.data.byteOffset, img.bitmap.data.byteLength);
        const source = new RGBLuminanceSource(rgba, img.bitmap.width, img.bitmap.height);
        const bitmap = new BinaryBitmap(new HybridBinarizer(source));
        const reader = new MultiFormatReader();
        const hints = new Map();
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]);
        reader.setHints(hints);
        const decoded = reader.decode(bitmap);
        const text = typeof decoded?.getText === 'function' ? decoded.getText() : String(decoded?.text || '');
        const payload = normalizeQrisPayload(text);
        if (!payload) return '';
        _decodedCache = { file: safeName, mtimeMs: st.mtimeMs, payload };
        global.__adminQrisDecodedCache = _decodedCache;
        return payload;
      } catch {
        return '';
      }
    };

    const resolveQrisStaticPayload = async () => {
      const fromSetting = normalizeQrisPayload(qrisPayloadSetting);
      if (fromSetting) return fromSetting;
      return await decodeQrisPayloadFromUploadedQr();
    };

    // Generate Link Login
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    let baseUrl = String(getSetting('app_url', '') || `${protocol}://${host}`).replace(/\/+$/, '');
    try {
      const parsed = new URL(baseUrl);
      baseUrl = parsed.origin;
    } catch {}
    const loginLink = `${baseUrl}/customer/login`;
    const qrisJpgLink = `${baseUrl}/customer/qris.jpg?amount=${qrisAmountUnique}`;

    const comp = company();
    const defaultAutoBilling = `{{sapaan}}\n\n👤 *Pelanggan:* {{nama}},\n\n{Ini adalah|Berikut} pengingat {sebelum tanggal jatuh tempo|pembayaran tagihan internet} Anda.\n\n📦 *Paket:* {{paket}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS:* Rp {{qris_nominal}}\n📅 *Periode:* {{rincian}}\n\n{Mohon|Silakan} {segera lakukan|lakukan} pembayaran melalui portal pelanggan: {{link}}\n\n{Terima kasih atas perhatian dan kerja samanya.|Terima kasih.}\nSalam,\nAdmin ${comp}`;
    
    const defaultQris = `{{sapaan}}\n\n👤 *Pelanggan:* {{nama}},\n\n{Berikut|Ini adalah} rincian tagihan manual + Kode Bayar QRIS Anda:\n\n📦 *Paket:* {{paket}}\n📅 *Periode:* {{periode}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}\n\n{{qris_qr}}\n\nPortal pelanggan: {{link}}\n\nTerima kasih.`;

    const templateQris = whatsappService.normalizeQrisManualTemplate(db.getAppSetting('whatsapp_billing_qris_message', defaultQris));
    const template = whatsappService.normalizeReminderTemplate(db.getAppSetting('whatsapp_auto_billing_message', defaultAutoBilling));

    const isQrisCase = (qrisAmountUnique > 0 && qrisCode > 0);
    const finalNominal = qrisAmountUnique > 0 ? qrisAmountUnique : totalTagihan;
    const finalNominalStr = Number(finalNominal).toLocaleString('id-ID');
    const totalTagihanStr = Number(totalTagihan).toLocaleString('id-ID');

    const displayPeriode = summary.isMultiple
      ? `${rincianBulan}\n\n${rincianDetail}`.trim()
      : rincianBulan;

    // Audit38 integrasi: nilai fakta (nama/rincian/paket)
    // berisi {{...}}/{A|B}/$& bukan placeholder template.
    const fact38 = (v) => require('../utils/ticketGreeting')
      .protectFactBraces(v ?? '');
    const qrisJpgCaption = isQrisCase
      ? templateQris
          .replace(/\{\{sapaan\}\}|\{sapaan\}/gi, () => fact38(require('../utils/ticketGreeting').sapaanPelanggan(customer.name || '')))
          .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi, () => require('../utils/ticketGreeting').waktuSapaan())
          .replace(/{{nama}}/gi, () => fact38(customer.name || 'Pelanggan'))
          .replace(/{{rincian_detail}}/gi, () => fact38(rincianDetail))
          .replace(/{{periode}}/gi, () => fact38(displayPeriode))
          .replace(/{{rincian}}/gi, () => fact38(displayPeriode))
          .replace(/{{paket}}/gi, () => fact38(inv.package_name || customer.package_name || '-'))
          .replace(/{{qris_nominal}}/gi, () => finalNominalStr)
          .replace(/{{tagihan}}/gi, () => totalTagihanStr)
          .replace(/{{qris_kode}}/gi, () => String(qrisCode).padStart(3, '0'))
          .replace(/{{qris_qr}}/gi, () => 'Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.')
          .replace(/{{link_portal}}/gi, () => loginLink)
          .replace(/{{link}}/gi, () => loginLink)
      : '';

    const formattedMsg = isQrisCase
      ? templateQris
          .replace(/\{\{sapaan\}\}|\{sapaan\}/gi, () => fact38(require('../utils/ticketGreeting').sapaanPelanggan(customer.name || '')))
          .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi, () => require('../utils/ticketGreeting').waktuSapaan())
          .replace(/{{nama}}/gi, () => fact38(customer.name || 'Pelanggan'))
          .replace(/{{rincian_detail}}/gi, () => fact38(rincianDetail))
          .replace(/{{periode}}/gi, () => fact38(displayPeriode))
          .replace(/{{rincian}}/gi, () => fact38(displayPeriode))
          .replace(/{{paket}}/gi, () => fact38(inv.package_name || customer.package_name || '-'))
          .replace(/{{qris_nominal}}/gi, () => finalNominalStr)
          .replace(/{{tagihan}}/gi, () => totalTagihanStr)
          .replace(/{{qris_kode}}/gi, () => String(qrisCode).padStart(3, '0'))
          .replace(/{{qris_qr}}/gi, () => `🔗 Link QRIS JPG: ${qrisJpgLink}`)
          .replace(/{{link_portal}}/gi, () => loginLink)
          .replace(/{{link}}/gi, () => loginLink)
      : template
          .replace(/\{\{sapaan\}\}|\{sapaan\}/gi, () => fact38(require('../utils/ticketGreeting').sapaanPelanggan(customer.name || '')))
          .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi, () => require('../utils/ticketGreeting').waktuSapaan())
          .replace(/{{nama}}/gi, () => fact38(customer.name || 'Pelanggan'))
          .replace(/{{tagihan}}/gi, () => totalTagihanStr)
          .replace(/{{qris_nominal}}/gi, () => finalNominalStr)
          .replace(/{{rincian_detail}}/gi, () => fact38(rincianDetail))
          .replace(/{{periode}}/gi, () => fact38(displayPeriode))
          .replace(/{{rincian}}/gi, () => fact38(displayPeriode))
          .replace(/{{paket}}/gi, () => fact38(inv.package_name || customer.package_name || '-'))
          .replace(/{{qris_kode}}/gi, () => String(qrisCode || 0).padStart(3, '0'))
          .replace(/{{qris_qr}}/gi, () => 'QRIS tersedia di portal pelanggan di bawah ini.')
          .replace(/{{link_portal}}/gi, () => loginLink)
          .replace(/{{link}}/gi, () => loginLink);

    let sent = false;
    let uncertain = false;
    if (isQrisCase) {
      try {
        const payloadNorm = await resolveQrisStaticPayload();
        if (payloadNorm) {
          const jpg = await qrisUtil.buildDynamicQrisJpgBuffer(payloadNorm, qrisAmountUnique, {
            customerName: customer.name,
            invoiceNumber: inv.invoice_number,
            packageName: inv.package_name || customer.package_name || '-'
          });
          const imgRes = await sendWAImageDetailed(customer.phone, jpg, qrisJpgCaption, { category: 'manual', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'billing', dedupeKey: 'billing-wa:' + inv.id });
          sent = imgRes.sent;
          uncertain = !imgRes.sent && !imgRes.provenFailed;
        }
      } catch (e) {
        // Audit 26 #2: gambar uncertain (lempar kode) tidak
        // boleh jatuh ke fallback teks (dobel).
        sent = false;
        uncertain = !!(e && (e.code === 'WA_SEND_UNCERTAIN' || e.uncertain === true));
      }
    }
    if (!sent && !uncertain) {
      sent = await sendWA(customer.phone, formattedMsg, { category: 'manual', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'billing', dedupeKey: 'billing-wa:' + inv.id });
    }
    if (uncertain) throw new Error('Status kirim gambar QRIS belum terbukti; fallback teks dibatalkan agar tidak dobel. Periksa chat pelanggan sebelum kirim ulang.');
    if (!sent) throw new Error('Gagal mengirim pesan melalui WhatsApp Bot.');

    req.session._msg = { type: 'success', text: `Tagihan WhatsApp berhasil dikirim ke ${customer.name}.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal kirim WA: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/billing/:id/delete', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    billingSvc.deleteInvoice(
      req.params.id, invoiceAdminActor(req), String(req.body?.reason || ''));
    req.session._msg = { type: 'success', text: 'Tagihan berhasil dihapus. Snapshot + alasan tercatat di Log Aktivitas.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus tagihan: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

// ─── TICKETS ───────────────────────────────────────────────────────────────
const ticketSvc = require('../services/ticketService');

router.get('/tickets', requireAdminSession, requireSidebarMenuAccess('tickets'), (req, res) => {
  const { status = 'all' } = req.query;
  const tickets = ticketSvc.getAllTickets(status);
  const stats = ticketSvc.getTicketStats();
  const customers = customerSvc.getAllCustomers();
  const techSvc = require('../services/techService');
  const technicians = techSvc.getAllTechnicians().filter(t => techSvc.techIsActive(t.is_active))
    .map(t => ({ ...t, name: adminSvc.cleanPersonName(t.name) }));

  res.render('admin/tickets', {
    title: 'Keluhan Pelanggan', company: company(), activePage: 'tickets',
    tickets, stats, customers, technicians, filterStatus: status, msg: flashMsg(req)
  });
});

// ─── TUGAS TEKNISI (SOP Teknisi WiFi, Imam 2026-12-30) ────────────────────
// Halaman khusus admin mengawal tiket yang sama dengan Keluhan
// Pelanggan. Isi keluhan konsumen tidak diubah dari halaman ini.
// Menu sidebar disembunyikan hanya menyembunyikan menu; halaman
// admin ini tetap bisa dibuka/disimpan langsung (restrictToAdmin).
const techTaskSvc = require('../services/techTaskService');
const techTaskSop = require('../utils/techTaskSop');

function techTaskHumanError(e) {
  const msg = String(e && e.message || e || '');
  if (/FOREIGN KEY/i.test(msg)) {
    return 'Data yang dipilih tidak ditemukan (pelanggan/teknisi mungkin sudah dihapus). Tugas tidak disimpan.';
  }
  if (/SQLITE_|constraint/i.test(msg)) {
    return 'Tugas tidak bisa disimpan karena data bentrok di database. Muat ulang halaman lalu coba lagi.';
  }
  return msg || 'Terjadi kesalahan. Tugas tidak disimpan.';
}
function techTaskTechnicians() {
  const techSvc = require('../services/techService');
  return techSvc.getAllTechnicians()
    .map(t => ({ ...t, name: adminSvc.cleanPersonName(t.name),
      active: techSvc.techIsActive(t.is_active) }));
}
function techTaskFilters(req) {
  return {
    status: String(req.query.status || 'all'),
    technician_id: String(req.query.technician_id || ''),
    priority: String(req.query.priority || ''),
    kind: String(req.query.kind || ''),
    unassigned: String(req.query.unassigned || ''),
    q: String(req.query.q || ''),
    page: String(req.query.page || '1')
  };
}
function techTaskNotifyFailures(req, failures, ticketId) {
  if (!failures.length) return '';
  req.session._techTaskNotifyRetry = Number(ticketId) || null;
  return ' Namun notifikasi gagal diantrekan (' + failures.join('; ') +
    '). Tugas tetap tersimpan; gunakan tombol Kirim Ulang Notifikasi.';
}

router.get('/tech-tasks', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    const filters = techTaskFilters(req);
    const pageData = techTaskSvc.listTechTasksPage(filters);
    const stats = techTaskSvc.techTaskStats();
    const technicians = techTaskTechnicians();
    const viewData = {
      title: 'Tugas Teknisi', company: company(), activePage: 'tech_tasks',
      tasks: pageData.tasks, total: pageData.total, page: pageData.page,
      pages: pageData.pages, perPage: pageData.perPage,
      stats, technicians, filters,
      sopPoints: techTaskSop.SOP_TEKNISI_WIFI,
      taskKinds: techTaskSop.TASK_KINDS, priorities: techTaskSop.PRIORITIES,
      form: req.session._techTaskForm || null,
      notifyRetryId: req.session._techTaskNotifyRetry || null,
      formToken: crypto.randomBytes(12).toString('hex'),
      msg: flashMsg(req)
    };
    delete req.session._techTaskForm;
    if (String(req.query.partial || '') === '1') {
      // Pencarian langsung: hanya daftar + statistik, bukan
      // halaman penuh (sidebar/SOP/form tidak ikut terkirim).
      return res.render('admin/partials/tech_tasks_list', viewData,
        (err, html) => {
          if (err) return res.status(500).json({ success: false, message: 'Daftar tugas gagal dimuat.' });
          return res.json({ success: true, html, total: pageData.total,
            page: pageData.page, pages: pageData.pages, stats });
        });
    }
    return res.render('admin/tech_tasks', viewData);
  } catch (e) {
    if (String(req.query.partial || '') === '1') {
      return res.status(400).json({ success: false, message: techTaskHumanError(e) });
    }
    req.session._msg = { type: 'error', text: 'Gagal membuka Tugas Teknisi: ' + techTaskHumanError(e) };
    return res.redirect('/admin');
  }
});

router.post('/tech-tasks/create', requireAdminSession, restrictToAdmin,
  express.urlencoded({ extended: true }), (req, res) => {
    const body = req.body || {};
    try {
      const task = techTaskSvc.createGeneralTask(body);
      if (task.duplicate) {
        req.session._msg = { type: 'success',
          text: `Tugas #${task.id} sudah dibuat dari kiriman sebelumnya; tidak dibuat dobel.` };
        return res.redirect('/admin/tech-tasks');
      }
      logAdminActivity(req, 'CREATE', 'tickets',
        req.session.adminName || req.session.username || 'Admin',
        { entity_id: task.id,
          message: `Tugas teknisi umum #${task.id} dibuat (${task.category || 'umum'}): ${String(task.subject || '').slice(0, 120)}` });
      const failures = [];
      try {
        const techSvc = require('../services/techService');
        const tech = task.technician_id ? techSvc.getTechById(task.technician_id) : null;
        require('../services/adminNotifyService').notify({
          dedupeKey: `ticket_new:${task.id}`,
          type: 'ticket_new', severity: 'warning', immediate: true,
          title: `🎫 Tugas teknisi baru #${task.id}`,
          body: `Tugas umum: ${task.subject} ${task.message}`.trim(),
          speech: `Tugas teknisi baru nomor ${task.id}. ${task.subject}`,
          payload: { ticketId: task.id, technicianId: task.technician_id,
            ticketPool: !task.technician_id },
          telegramText: `📌 *TUGAS TEKNISI BARU DARI ADMIN*\n\n` +
            `🎫 *ID Tiket:* #${task.id}\n` +
            `🛠️ *Teknisi:* ${tech ? tech.name : 'belum ditugaskan (semua teknisi via aplikasi)'}\n` +
            `📝 *Tugas:* ${task.subject}\n` +
            `💬 *Detail:* ${task.message}\n\n` +
            `Silakan cek di portal teknisi/admin untuk menindaklanjuti.`
        });
      } catch (e) { failures.push('Telegram/aplikasi: ' + techTaskHumanError(e)); }
      try {
        require('../services/techWaNotifyService').notifyTicketNew({
          ticketId: Number(task.id), source: 'Admin' });
      } catch (e) { failures.push('WhatsApp: ' + techTaskHumanError(e)); }
      req.session._msg = { type: failures.length ? 'error' : 'success',
        text: 'Tugas teknisi berhasil dibuat!' +
          (task.scheduledPast ? ' Perhatian: jadwal yang dipilih sudah lewat.' : '') +
          techTaskNotifyFailures(req, failures, task.id) };
    } catch (e) {
      // Isian form dipertahankan agar tidak mengetik ulang.
      req.session._techTaskForm = {
        kind: String(body.kind || ''), subject: String(body.subject || ''),
        message: String(body.message || ''),
        technician_id: String(body.technician_id || ''),
        priority: String(body.priority || 'normal'),
        scheduled_at: String(body.scheduled_at || ''),
        client_request_id: String(body.client_request_id || '')
      };
      logAdminActivity(req, 'CREATE_FAILED', 'tickets',
        req.session.adminName || req.session.username || 'Admin',
        { message: 'Gagal membuat tugas teknisi umum: ' + techTaskHumanError(e) });
      req.session._msg = { type: 'error', text: 'Gagal membuat tugas: ' + techTaskHumanError(e) };
    }
    return res.redirect('/admin/tech-tasks');
  });

router.post('/tech-tasks/:id/update', requireAdminSession, restrictToAdmin,
  express.urlencoded({ extended: true }), (req, res) => {
    try {
      const { before, after, changed, reopening, reopenReason, scheduledPast,
        priorityChanged, scheduleChanged } =
        techTaskSvc.updateTechTask(req.params.id, req.body || {});
      if (!changed) {
        req.session._msg = { type: 'success', text: 'Tidak ada perubahan; penugasan tetap seperti sebelumnya.' };
        return res.redirect(safeBackRedirect(req, '/admin/tech-tasks'));
      }
      logAdminActivity(req, 'UPDATE', 'tickets',
        req.session.adminName || req.session.username || 'Admin',
        { entity_id: after.id,
          message: `Penugasan tugas #${after.id} diperbarui: teknisi ${before.technician_id || '-'}→${after.technician_id || '-'}, prioritas ${before.priority || 'normal'}→${after.priority || 'normal'}, status ${before.status}→${after.status}.` +
            (reopening ? ` Dibuka lagi, alasan: ${reopenReason.slice(0, 200)}.` : '') +
            ' Isi keluhan tidak diubah.' });
      const failures = [];
      const statusChanged = techTaskSop.normalizeStatus(before.status) !==
        techTaskSop.normalizeStatus(after.status);
      const techChanged = Number(before.technician_id || 0) !==
        Number(after.technician_id || 0);
      // Satu simpan = notifikasi seperlunya saja: status berubah
      // tanpa ganti teknisi, atau penugasan baru, atau selesai.
      // Selesai tidak ditambah kabar status terpisah (anti-spam).
      const completedNow = statusChanged &&
        techTaskSop.isDoneStatus(after.status);
      if (statusChanged && !completedNow && !techChanged) {
        try {
          require('../services/techWaNotifyService').notifyTicketStatusChanged({
            ticketId: Number(after.id), fromStatus: before.status,
            toStatus: after.status, actorName: 'Admin' });
        } catch (e) { failures.push('status WhatsApp/Telegram: ' + techTaskHumanError(e)); }
      }
      // Ganti/lepas teknisi: teknisi lama dikabari tepat
      // sekali (versi penugasan yang sama dengan kabar baru).
      let assignVersion = null;
      if (techChanged) {
        try {
          assignVersion = require('../services/techWaNotifyService')
            .claimAssignmentVersion(after.id, before.technician_id, after.technician_id);
          if (before.technician_id) {
            require('../services/techWaNotifyService').notifyTicketUnassigned({
              ticketId: Number(after.id),
              previousTechnicianId: before.technician_id,
              assignmentVersion: assignVersion,
              releasedToPool: !after.technician_id });
          }
        } catch (e) { failures.push('kabar teknisi lama: ' + techTaskHumanError(e)); }
      }
      if (techChanged && after.technician_id) {
        try {
          const techSvc = require('../services/techService');
          const newTech = techSvc.getTechById(after.technician_id);
          require('../services/adminNotifyService').notify({
            dedupeKey: `ticket:assigned:${after.id}:${after.technician_id}:v${assignVersion}`,
            telegramDedupeKey: `ticket:assigned:${after.id}:${after.technician_id}:v${assignVersion}`,
            type: 'ticket_assigned', severity: 'info', immediate: true,
            title: `📌 Tiket #${after.id} ditugaskan ke ${newTech ? newTech.name : 'teknisi'}`,
            body: `${after.customer_name || 'Tugas umum'}: ${after.subject || ''}`,
            speech: `Tiket nomor ${after.id} ditugaskan ke teknisi ${newTech ? newTech.name : ''}.`,
            payload: { ticketId: after.id, technicianId: after.technician_id }
          });
          require('../services/techWaNotifyService').notifyTicketAssigned({
            ticketId: Number(after.id), technicianId: after.technician_id,
            techName: newTech ? newTech.name : '',
            previousTechnicianId: before.technician_id || null,
            assignmentVersion: assignVersion });
        } catch (e) { failures.push('penugasan WhatsApp/Telegram: ' + techTaskHumanError(e)); }
      }
      if (completedNow) {
        try {
          require('../services/techWaNotifyService').notifyTicketCompleted({
            ticket: after, techName: after.technician_name || 'Admin', extra: {} });
        } catch (e) { failures.push('selesai WhatsApp/Telegram: ' + techTaskHumanError(e)); }
      }
      // Prioritas/jadwal berubah: kabari teknisi terkait.
      if ((priorityChanged || scheduleChanged) && after.technician_id &&
          !completedNow) {
        try {
          require('../services/techWaNotifyService')
            .notifyTicketPriorityScheduleChanged({
              ticketId: Number(after.id),
              technicianId: after.technician_id,
              priorityChanged: Boolean(priorityChanged),
              scheduleChanged: Boolean(scheduleChanged),
              fromPriority: before.priority, toPriority: after.priority,
              fromScheduledAt: before.scheduled_at,
              toScheduledAt: after.scheduled_at });
        } catch (e) { failures.push('kabar prioritas/jadwal: ' + techTaskHumanError(e)); }
      }
      if (reopening && after.technician_id) {
        try {
          require('../services/techWaNotifyService').notifyTicketReopened({
            ticketId: Number(after.id),
            technicianId: after.technician_id, reason: reopenReason });
        } catch (e) { failures.push('kabar dibuka lagi: ' + techTaskHumanError(e)); }
      }
      req.session._msg = { type: failures.length ? 'error' : 'success',
        text: 'Penugasan tugas berhasil diperbarui. Isi keluhan konsumen tidak diubah.' +
          (scheduledPast ? ' Perhatian: jadwal yang dipilih sudah lewat.' : '') +
          techTaskNotifyFailures(req, failures, after.id) };
    } catch (e) {
      logAdminActivity(req, 'UPDATE_FAILED', 'tickets',
        req.session.adminName || req.session.username || 'Admin',
        { entity_id: req.params.id,
          message: 'Gagal memperbarui tugas teknisi: ' + techTaskHumanError(e) });
      req.session._msg = { type: 'error', text: 'Gagal memperbarui tugas: ' + techTaskHumanError(e) };
    }
    return res.redirect(safeBackRedirect(req, '/admin/tech-tasks'));
  });

router.post('/tech-tasks/:id/cancel', requireAdminSession, restrictToAdmin,
  express.urlencoded({ extended: true }), (req, res) => {
    try {
      const { before, after, changed } = techTaskSvc.cancelGeneralTask(
        req.params.id, req.body && req.body.reason);
      let cancelNotifyFailure = '';
      if (changed && before && before.technician_id) {
        // Teknisi terdampak dikabari tepat sekali; retry
        // batal yang sama tidak mengabari ulang.
        try {
          require('../services/techWaNotifyService').notifyTicketCancelled({
            ticketId: Number(after.id),
            technicianId: before.technician_id,
            reason: String(req.body.reason || '').trim() });
        } catch (e) { cancelNotifyFailure = techTaskHumanError(e); }
      }
      if (changed) {
        logAdminActivity(req, 'CANCEL', 'tickets',
          req.session.adminName || req.session.username || 'Admin',
          { entity_id: after.id,
            message: `Tugas umum #${after.id} dibatalkan. Alasan: ${String(req.body.reason || '').trim().slice(0, 200)}` });
      }
      req.session._msg = { type: cancelNotifyFailure ? 'error' : 'success',
        text: (changed ? 'Tugas umum dibatalkan; riwayat tetap tersimpan.' : 'Tugas sudah dibatalkan sebelumnya.') +
          (cancelNotifyFailure
            ? ' Kabar ke teknisi gagal diantrekan: ' + cancelNotifyFailure
            : '') };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal membatalkan tugas: ' + techTaskHumanError(e) };
    }
    return res.redirect(safeBackRedirect(req, '/admin/tech-tasks'));
  });

// Kirim ulang notifikasi yang gagal antre; dedupe kunci yang sama
// mencegah dobel bila ternyata sudah terantre.
router.post('/tech-tasks/:id/retry-notify', requireAdminSession, restrictToAdmin,
  express.urlencoded({ extended: true }), (req, res) => {
    try {
      const task = ticketSvc.getTicketById(
        techTaskSop.strictPositiveId(req.params.id, 'Tugas'));
      if (!task) throw new Error('Tugas/tiket tidak ditemukan.');
      if (techTaskSop.normalizeStatus(task.status) === 'cancelled') {
        throw new Error('Tugas sudah dibatalkan; notifikasi tugas baru tidak dikirim lagi.');
      }
      const failures = [];
      try {
        require('../services/adminNotifyService').notify({
          dedupeKey: `ticket_new:${task.id}`,
          type: 'ticket_new', severity: 'warning', immediate: true,
          title: `🎫 Tugas teknisi #${task.id}`,
          body: `${task.customer_name || 'Tugas umum'}: ${task.subject || ''}`,
          speech: `Tugas teknisi nomor ${task.id}. ${task.subject || ''}`,
          payload: { ticketId: task.id, technicianId: task.technician_id,
            ticketPool: !task.technician_id }
        });
      } catch (e) { failures.push('Telegram/aplikasi: ' + techTaskHumanError(e)); }
      try {
        require('../services/techWaNotifyService').notifyTicketNew({
          ticketId: Number(task.id), source: 'Admin (kirim ulang)' });
      } catch (e) { failures.push('WhatsApp: ' + techTaskHumanError(e)); }
      if (!failures.length) delete req.session._techTaskNotifyRetry;
      req.session._msg = { type: failures.length ? 'error' : 'success',
        text: failures.length
          ? 'Notifikasi masih gagal diantrekan: ' + failures.join('; ')
          : 'Notifikasi tugas diantrekan ulang (dedupe mencegah dobel).' };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal kirim ulang notifikasi: ' + techTaskHumanError(e) };
    }
    return res.redirect(safeBackRedirect(req, '/admin/tech-tasks'));
  });

// Arsip chat per tiket: khusus admin utama (kasir tidak ikut), bisa dicari,
// di-snapshot, dan diekspor sebagai transkrip teks.
function requireTicketChatArchiveAdmin(req, res, next) {
  if (req.session?.isCashier && !req.session?.isAdmin) {
    return res.status(403).json({ success: false, message: 'Arsip chat tiket khusus admin.' });
  }
  return next();
}
router.get('/tickets/chat-archives', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
  try {
    res.json({ success: true, data: ticketChatArchives.listTicketChatArchives(db, {
      search: req.query.q || '', limit: req.query.limit
    }) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.get('/tickets/:id/chat-archive', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
  try {
    res.json({ success: true, data: ticketChatArchives.getTicketChatArchive(db, req.params.id, {
      search: req.query.q || '', limit: req.query.limit, offset: req.query.offset
    }) });
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});
router.post('/tickets/:id/chat-archive', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
  try {
    const data = ticketChatArchives.archiveTicketChat(db, req.params.id, {
      archivedBy: req.session?.adminUser || 'Admin'
    });
    res.json({ success: true, message: 'Arsip chat tiket tersimpan.', data });
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});
router.get('/tickets/:id/chat-archive/export', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
  try {
    const archive = ticketChatArchives.getTicketChatArchive(db, req.params.id, { includeAll: true });
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="arsip-chat-tiket-${Number(req.params.id)}.txt"`);
    res.send(ticketChatArchives.formatTranscript(archive));
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});

// ─── CHAT TEKNISI–PELANGGAN: admin melihat semua (kasir ditolak) ───
router.get('/ticket-chats', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('ticket_chats'), (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const { conversations, totalUnread } = ticketChatSvc.listConversationsForAdmin({ q, limit: 100 });
    const wantedId = parseInt(req.query.ticketId, 10) || (conversations[0] ? conversations[0].ticket_id : 0);
    let selected = null;
    let messages = [];
    if (wantedId) {
      const data = ticketChatSvc.listMessages({ role: 'admin', id: 0, name: 'Admin' }, wantedId, { limit: 200 });
      selected = data.ticket;
      messages = data.messages;
      ticketChatSvc.markRead({ role: 'admin', id: 0, name: 'Admin' }, wantedId);
    }
    res.render('admin/ticket_chats', {
      title: 'Chat Teknisi–Pelanggan', company: company(), activePage: 'ticket_chats',
      conversations, totalUnread, selected, messages, q, msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membuka chat: ' + e.message };
    res.redirect('/admin/tickets');
  }
});
router.post('/ticket-chats/:id/messages', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('ticket_chats'),
  express.urlencoded({ extended: true }), (req, res) => {
    const ticketId = parseInt(req.params.id, 10) || 0;
    try {
      ticketChatSvc.postMessage(
        { role: 'admin', id: 0, name: String(req.session.adminName || req.session.username || 'Admin') },
        ticketId, { message: req.body.message });
      req.session._msg = { type: 'success', text: 'Pesan admin terkirim ke pelanggan dan teknisi.' };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal mengirim pesan: ' + e.message };
    }
    res.redirect('/admin/ticket-chats?ticketId=' + ticketId);
  });

router.post('/tickets/create', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { customer_id, subject, message, technician_id, status } = req.body;
    if (!subject || !message) {
      req.session._msg = { type: 'error', text: 'Subjek dan Detail Pesan wajib diisi.' };
      return res.redirect('/admin/tickets');
    }

    // Kosong/0 = tugas umum (customer_id NULL); ID rusak ditolak
    // pesan manusiawi oleh service, bukan FOREIGN KEY mentah.
    const custId = (customer_id === undefined || customer_id === null ||
      String(customer_id).trim() === '' || String(customer_id).trim() === '0')
      ? null : techTaskSop.strictPositiveId(customer_id, 'Pelanggan');
    const techId = techTaskSop.strictPositiveId(technician_id, 'Teknisi');
    const ticketStatus = techTaskSop.normalizeStatus(
      status || (techId ? 'in_progress' : 'open'));
    if (!['open', 'in_progress', 'pending'].includes(ticketStatus)) {
      req.session._msg = { type: 'error', text: 'Tiket baru tidak bisa langsung selesai: teknisi wajib mengerjakan dan mengirim laporan stok dulu (ada bahan terpakai atau tidak pakai bahan).' };
      return res.redirect('/admin/tickets');
    }

    const result = ticketSvc.createTicket(custId, subject, message, {
      technicianId: techId,
      status: ticketStatus
    });

    const ticketId = result.lastInsertRowid;
    req.session._msg = { type: 'success', text: 'Tiket/tugas baru berhasil dibuat!' };

    // Tugas/tiket baru (Imam 23 Des): WA admin + WA pelanggan
    // (bila ada pelanggan) + Telegram + aplikasi.
    try {
      const cust = custId ? customerSvc.getCustomerById(custId) : null;
      const techSvc = require('../services/techService');
      const tech = techId ? techSvc.getTechById(techId) : null;
      require('../services/adminNotifyService').notify({
        dedupeKey: `ticket_new:${ticketId}`,
        type: 'ticket_new', severity: 'warning', immediate: true,
        title: `🎫 Tiket/tugas baru #${ticketId}`,
        body: `${cust ? cust.name : 'Tugas umum'}: ${subject} ${message}`.trim(),
        speech: `Tiket tugas baru nomor ${ticketId}. ${subject}`,
        payload: { ticketId, technicianId: techId },
        telegramText: `📌 *TUGAS TEKNISI BARU DARI ADMIN*\n\n` +
          `🎫 *ID Tiket:* #${ticketId}\n` +
          `👤 *Pelanggan/Objek:* ${cust ? cust.name : 'Tugas Umum / Maintenance Admin'}\n` +
          `📞 *Kontak:* ${cust ? cust.phone : '-'}\n` +
          `📍 *Alamat:* ${cust ? cust.address : '-'}\n` +
          `🛠️ *Teknisi:* ${tech ? tech.name : 'belum ditugaskan (semua teknisi via aplikasi)'}\n` +
          `📝 *Kendala/Tugas:* ${subject}\n` +
          `💬 *Detail Pesan:* ${message}\n\n` +
          `Silakan cek di portal teknisi/admin untuk menindaklanjuti.`
      });
      try {
        require('../services/techWaNotifyService').notifyTicketNew({
          ticketId: Number(ticketId), source: 'Admin' });
      } catch (_) {}
    } catch (tgErr) {
      console.error(`[AdminPortal] Telegram ticket create notification error: ${tgErr.message}`);
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membuat tiket: ' + e.message };
  }
  res.redirect('/admin/tickets');
});

router.post('/tickets/:id/update', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { status, technician_id, subject, message, edit_reason } = req.body;
    const ticketId = req.params.id;
    const oldTicket = ticketSvc.getTicketById(ticketId);
    if (!oldTicket) {
      req.session._msg = { type: 'error', text: 'Tiket tidak ditemukan.' };
      return res.redirect('/admin/tickets');
    }
    // Edit subjek/pesan (form terisi data lama). Bila berubah, alasan
    // wajib dan perubahan dicatat ke Log Aktivitas sesudah tersimpan.
    const contentChanged = subject !== undefined && message !== undefined &&
      (String(subject).trim() !== String(oldTicket.subject || '').trim() ||
       String(message).trim() !== String(oldTicket.message || '').trim());
    if (contentChanged && !String(edit_reason || '').trim()) {
      req.session._msg = { type: 'error', text: 'Alasan mengubah subjek/pesan keluhan wajib diisi.' };
      return res.redirect(safeBackRedirect(req, '/admin'));
    }
    
    if (!String(status || '').trim()) {
      req.session._msg = { type: 'error', text: 'Status tiket wajib dipilih. Status lama tidak diubah.' };
      return res.redirect(safeBackRedirect(req, '/admin'));
    }
    // Tiket batal terminal: tidak dihidupkan dari menu keluhan.
    if (techTaskSop.normalizeStatus(oldTicket.status) === 'cancelled') {
      req.session._msg = { type: 'error',
        text: 'Tiket ini sudah dibatalkan dan tidak bisa dihidupkan atau diubah lagi. Buat tiket baru bila pekerjaan dilanjutkan.' };
      return res.redirect(safeBackRedirect(req, '/admin/tickets'));
    }
    const cashierOnly = isCashierOnlySession(req);
    const canonicalStatus = techTaskSop.normalizeStatus(status);
    if (cashierOnly) {
      if (['resolved', 'closed'].includes(canonicalStatus)) {
        req.session._msg = { type: 'error', text: 'Kasir tidak boleh menyelesaikan/menutup tiket. Minta Admin/teknisi.' };
        return res.redirect(safeBackRedirect(req, '/admin'));
      }
      if (technician_id !== undefined && String(technician_id || '') !== String(oldTicket.technician_id || '')) {
        req.session._msg = { type: 'error', text: 'Kasir tidak boleh mengubah penugasan teknisi.' };
        return res.redirect(safeBackRedirect(req, '/admin'));
      }
      if (contentChanged) {
        req.session._msg = { type: 'error', text: 'Kasir tidak boleh mengubah subjek/pesan keluhan.' };
        return res.redirect(safeBackRedirect(req, '/admin'));
      }
    }
    // technician_id tidak dikirim = penugasan tetap; kosong eksplisit
    // dari admin = lepas penugasan.
    const techId = technician_id === undefined ? undefined
      : techTaskSop.strictPositiveId(technician_id, 'Teknisi');
    if (['resolved', 'closed'].includes(canonicalStatus) && oldTicket &&
        (oldTicket.technician_id || techId) &&
        !techTaskSop.isDoneStatus(oldTicket.status)) {
      const hasStockReport = techStockReports.validTicketStockReport(Number(ticketId));
      if (!hasStockReport) {
        req.session._msg = { type: 'error', text: 'Tiket teknisi belum bisa diselesaikan: laporan stok wajib masuk dulu (ada bahan terpakai atau tidak pakai bahan).' };
        return res.redirect('/admin/tickets');
      }
    }
    if (contentChanged) ticketSvc.updateTicketContent(ticketId, { subject, message });
    ticketSvc.updateTicketStatus(ticketId, canonicalStatus, techId);
    // Buka lagi keluhan selesai: penanda penyelesaian kedua
    // + kabar teknisi pemilik.
    if (techTaskSop.isDoneStatus(oldTicket.status) &&
        !techTaskSop.isDoneStatus(canonicalStatus)) {
      try {
        const reopenedTicket = ticketSvc.getTicketById(ticketId);
        require('../services/techService').markTicketReopened(
          Number(ticketId), 'Dibuka lagi oleh admin',
          reopenedTicket && reopenedTicket.technician_id);
        if (reopenedTicket && reopenedTicket.technician_id) {
          require('../services/techWaNotifyService').notifyTicketReopened({
            ticketId: Number(ticketId),
            technicianId: reopenedTicket.technician_id });
        }
      } catch (_) {}
    }
    if (contentChanged) {
      logAdminActivity(req, 'UPDATE', 'tickets',
        req.session.adminName || req.session.username || 'Admin',
        { message: `Subjek/pesan tiket #${ticketId} diubah dari "${String(oldTicket.subject || '').slice(0, 80)}" menjadi "${String(subject).trim().slice(0, 80)}". Alasan: ${String(edit_reason).trim().slice(0, 150)}` });
    }
    if (techTaskSop.normalizeStatus(oldTicket?.status) !== canonicalStatus &&
        !techTaskSop.isDoneStatus(canonicalStatus)) {
      try { require('../services/techWaNotifyService').notifyTicketStatusChanged({
        ticketId: Number(ticketId), fromStatus: oldTicket?.status, toStatus: canonicalStatus, actorName: 'Admin' }); } catch (_) {}
    }
    req.session._msg = { type: 'success', text: contentChanged ? 'Keluhan berhasil diperbarui (subjek/pesan, status & penugasan).' : 'Status & penugasan keluhan berhasil diperbarui.' };

    // Teknisi lama yang diganti/dilepas ke pool dikabari
    // tepat sekali (versi penugasan sama dengan kabar baru).
    let assignVersion36 = null;
    const prevTechId36 = oldTicket && oldTicket.technician_id
      ? Number(oldTicket.technician_id) : null;
    const nextTechId36 = techId === undefined ? prevTechId36 : (techId || null);
    if (techId !== undefined && prevTechId36 !== nextTechId36) {
      try {
        assignVersion36 = require('../services/techWaNotifyService')
          .claimAssignmentVersion(Number(ticketId), prevTechId36, nextTechId36);
        if (prevTechId36) {
          require('../services/techWaNotifyService').notifyTicketUnassigned({
            ticketId: Number(ticketId),
            previousTechnicianId: prevTechId36,
            assignmentVersion: assignVersion36,
            releasedToPool: !nextTechId36 });
        }
      } catch (_) {}
    }
    // Penugasan teknisi (Imam 23 Des): WA admin + WA pelanggan +
    // Telegram + aplikasi.
    if (techId && techId !== undefined && (!oldTicket || Number(oldTicket.technician_id) !== techId)) {
      try {
        const techSvc = require('../services/techService');
        const newTech = techSvc.getTechById(techId);
        const updatedTicket = ticketSvc.getTicketById(ticketId);
        if (newTech && updatedTicket) {
          // Audit36 #7: satu versi penugasan untuk popup/
          // Telegram/WA; A->B->A versi baru, retry sama dedupe.
          if (!assignVersion36) {
            assignVersion36 = require('../services/techWaNotifyService')
              .claimAssignmentVersion(updatedTicket.id,
                oldTicket ? oldTicket.technician_id : null, techId);
          }
          require('../services/adminNotifyService').notify({
            dedupeKey: `ticket:assigned:${updatedTicket.id}:${techId}:v${assignVersion36}`,
            telegramDedupeKey: `ticket:assigned:${updatedTicket.id}:${techId}:v${assignVersion36}`,
            type: 'ticket_assigned', severity: 'info', immediate: true,
            title: `📌 Tiket #${updatedTicket.id} ditugaskan ke ${newTech.name}`,
            body: `${updatedTicket.customer_name || 'Pelanggan'}: ${updatedTicket.subject || ''}`,
            speech: `Tiket nomor ${updatedTicket.id} ditugaskan ke teknisi ${newTech.name}.`,
            payload: { ticketId: updatedTicket.id, technicianId: techId },
            telegramText: `📌 *PENUGASAN TIKET OLEH ADMIN*\n\n` +
              `🎫 *ID Tiket:* #${updatedTicket.id}\n` +
              `🛠️ *Teknisi:* ${newTech.name}\n` +
              `👤 *Pelanggan/Objek:* ${updatedTicket.customer_name}\n` +
              `📞 *Kontak:* ${updatedTicket.customer_phone || '-'}\n` +
              `📍 *Alamat:* ${updatedTicket.customer_address || '-'}\n` +
              `📝 *Kendala/Tugas:* ${updatedTicket.subject}\n` +
              `💬 *Detail Pesan:* ${updatedTicket.message}\n` +
              `📊 *Status:* ${status}\n\n` +
              `Silakan cek portal teknisi untuk memproses tugas ini.`
          });
          try {
            require('../services/techWaNotifyService').notifyTicketAssigned({
              ticketId: Number(updatedTicket.id), technicianId: techId,
              techName: newTech.name,
              previousTechnicianId: oldTicket ? oldTicket.technician_id : null,
              assignmentVersion: assignVersion36 });
          } catch (_) {}
        }
      } catch (tgErr) {
        console.error(`[AdminPortal] Telegram assign notification error: ${tgErr.message}`);
      }
    }

    // Tiket selesai (Imam 23 Des): WA admin + WA pelanggan/user +
    // Telegram + aplikasi, satu pintu techWaNotify (dedupe+waGuard).
    if (techTaskSop.isDoneStatus(canonicalStatus) && oldTicket &&
        !techTaskSop.isDoneStatus(oldTicket.status)) {
      // Retry tiket sudah selesai juga mengantre WA lagi; dedupe
      // per tiket+completed_at+nomor mencegah dobel.
      try {
        const ticket = ticketSvc.getTicketById(ticketId);
        if (ticket) {
          // Audit 23 #5: goodsConfirmation dimuat techWaNotify
          // dari event tiket tersimpan (jalur admin tanpa input barang).
          require('../services/techWaNotifyService').notifyTicketCompleted({
            ticket, techName: ticket.technician_name || 'Admin', extra: {}
          });
        }
      } catch (tgErr) {
        console.error(`[AdminPortal] Ticket resolved notification error: ${tgErr.message}`);
      }
    }

  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal update keluhan: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/tickets/:id/delete', requireAdminSession, (req, res) => {
  try {
    ticketSvc.deleteTicket(req.params.id);
    req.session._msg = { type: 'success', text: 'Keluhan berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus keluhan: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

async function currentVoucherOmzetForReport() {
  try {
    // Snapshot bersama yang sama dengan Dashboard/NOC/APK: timeout
    // dan label sebagian omzet voucher tidak beda antar laporan.
    const snapshot = await require('../services/dashboardSnapshotService')
      .getDashboardSnapshot();
    return snapshot.voucherSource && snapshot.voucherSource.omzet
      ? snapshot.voucherSource.omzet : null;
  } catch (_) { return null; }
}
function voucherOmzetForReportMonth(year, month, currentOmzet) {
  const now = new Date();
  const curY = now.getFullYear(); const curM = now.getMonth() + 1;
  return voucherReportFinance.reconcileVoucherReportMonth({
    recorded: voucherReportFinance.recordedVoucherMonth(db, year, month),
    currentOmzet,
    isCurrentMonth: year === curY && month === curM,
    isPastMonth: year < curY || (year === curY && month < curM)
  });
}

// ─── REPORTS ───────────────────────────────────────────────────────────────
router.get('/reports', requireAdminSession, requireSidebarMenuAccess('reports'), async (req, res) => {
  const now = new Date();
  const _ry = parseInt(req.query.year, 10);
  const filterYear = (_ry >= 2000 && _ry <= Math.max(2040, now.getFullYear() + 14)) ? _ry : now.getFullYear();
  const _rm = parseInt(req.query.month, 10);
  const filterMonth = (_rm >= 1 && _rm <= 12) ? _rm : (filterYear === now.getFullYear() ? (now.getMonth() + 1) : 1);
  const recentPayments = billingSvc.getRecentPayments(10);
  const topUnpaid = billingSvc.getTopUnpaid(5);
  const customerStats = customerSvc.getCustomerStats();
  const activeCustomers = customerStats.active;

  const yStr = String(filterYear);

  // 12-Month Detailed Breakdown
  const monthlyData = [];
  let cashInYear = 0;
  let expensesYear = 0;
  let revenueYearDirect = 0;
  let agentDepositYear = 0;
  let customCashInYear = 0;
  let voucherYear = 0; // kas voucher publik saja
  let voucherOmzetYear = 0;
  let voucherOmzetPartialLabels = [];
  const currentVoucherOmzet = await currentVoucherOmzetForReport();
  let donationYear = 0;
  let customerTopupYear = 0;
  let qrisUniqueYear = 0;

  for (let m = 1; m <= 12; m++) {
    const loopMStr = String(m).padStart(2, '0');

    // Tagihan menurut periode penagihan bulan m
    const invPeriod = db.prepare(`
      SELECT 
        COUNT(*) as total_invoices,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN 1 ELSE 0 END) as paid_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN 1 ELSE 0 END) as unpaid_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN amount ELSE 0 END) as invoice_revenue,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN amount ELSE 0 END) as unpaid_amount,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END) as other_amount,
        SUM(amount) as total_amount
      FROM invoices 
      WHERE period_year = ? AND period_month = ?
    `).get(filterYear, m);

    // Kas Masuk Riil: SATU definisi bersama web/print/CSV/
    // mingguan (utils/cashInReport), termasuk topup saldo
    // pelanggan + kode unik QRIS statis terbukti (audit31).
    const _range = cashInReport.monthRange(filterYear, m);
    const _cash = cashInReport.cashInComponents(db, _range.start, _range.end);
    const dirPaid = _cash.direct;
    const agTopup = _cash.agent_topup;
    const custTopup = _cash.customer_topup;
    const vPaid = _cash.voucher;
    const voucherOmzet = voucherOmzetForReportMonth(filterYear, m, currentVoucherOmzet);
    const donPaid = _cash.donation;
    const cIn = _cash.manual;
    const qrisUnique = _cash.qris_unique;
    const mIncome = _cash.total;

    // Pengeluaran operasional & gaji pada bulan m
    const expReg = db.prepare(`
      SELECT SUM(amount) as t 
      FROM expenses 
      WHERE strftime('%Y', date) = ? 
        AND strftime('%m', date) = ?
    `).get(yStr, loopMStr)?.t || 0;

    // Modal produk digital historis pada bulan m
    const digiCost = db.prepare(`
      SELECT SUM(digi_price) as t 
      FROM agent_transactions 
      WHERE LOWER(TRIM(COALESCE(type,'')))='pulsa'
        AND LOWER(TRIM(COALESCE(digi_status,'')))='sukses' 
        AND strftime('%Y', created_at) = ? 
        AND strftime('%m', created_at) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const mExpense = expReg + digiCost;
    const mNetProfit = mIncome - mExpense;

    cashInYear += mIncome;
    expensesYear += mExpense;
    revenueYearDirect += dirPaid;
    agentDepositYear += agTopup;
    customCashInYear += cIn;
    voucherYear += vPaid;
    voucherOmzetYear += voucherOmzet.amount;
    if (voucherOmzet.partialLabel) voucherOmzetPartialLabels.push(voucherOmzet.partialLabel);
    donationYear += donPaid;
    customerTopupYear += custTopup;
    qrisUniqueYear += qrisUnique;

    monthlyData.push({
      month: m,
      total_invoices: invPeriod?.total_invoices || 0,
      paid_count: invPeriod?.paid_count || 0,
      unpaid_count: invPeriod?.unpaid_count || 0,
      revenue: invPeriod?.invoice_revenue || 0,
      unpaid_amount: Number(invPeriod?.unpaid_amount || 0),
      other_count: Number(invPeriod?.other_count || 0),
      other_amount: Number(invPeriod?.other_amount || 0),
      total_amount: Number(invPeriod?.total_amount || 0),
      income: mIncome,
      // Audit38 #4: semua komponen total, bukan 7 lama saja.
      cash_components: cashInReport.cashComponentsObject(_cash),
      voucher_omzet: voucherOmzet,
      expense: mExpense,
      net_profit: mNetProfit
    });
  }

  // Total invoice billing revenue for whole year
  const revenueYearAllRow = db.prepare(
    "SELECT SUM(amount) as t FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') AND period_year = ?"
  ).get(filterYear);
  const totalRevenue = Number(revenueYearAllRow?.t || 0) + voucherOmzetYear + donationYear + customCashInYear;

  // Selected Month Figures
  const selectedMonthObj = monthlyData[filterMonth - 1] || { income: 0, expense: 0, net_profit: 0, revenue: 0 };
  const cashInThisMonth = selectedMonthObj.income;
  const expensesMonth = selectedMonthObj.expense;
  const netProfitMonth = selectedMonthObj.net_profit;
  const thisMonth = selectedMonthObj.revenue;

  const netProfitYear = cashInYear - expensesYear;

  // Piutang SEMUA periode (bukan hanya bulan terpilih) — label di layar
  // wajib menyebut cakupan ini, plus angka periode terpilih pembandingnya,
  // agar tidak terkesan jauh dari sisa tagihan bulan berjalan di dashboard.
  const _split = receivablePeriod.getReceivableSplit(db, getCurrentDateInTimezone());
  const pendingAmount = _split.dueAmount;
  const pendingCount = _split.dueCount;
  const pendingFutureAmount = _split.futureAmount;
  const pendingFutureCount = _split.futureCount;
  const pendingAllAmount = _split.allAmount;
  const pendingAllCount = _split.allCount;
  const pendingPeriodRow = db.prepare("SELECT SUM(amount) as t, COUNT(*) as c FROM invoices WHERE LOWER(TRIM(COALESCE(status,'')))='unpaid' AND period_month = ? AND period_year = ?").get(filterMonth, filterYear);
  const pendingPeriodAmount = Number(pendingPeriodRow?.t || 0);
  const pendingPeriodCount = Number(pendingPeriodRow?.c || 0);

  const expensesByCategory = db.prepare("SELECT COALESCE(NULLIF(TRIM(category),''),'Tanpa Kategori') as category, SUM(amount) as total FROM expenses WHERE strftime('%Y', date) = ? GROUP BY 1").all(yStr);
  const digiflazzCostYear = Number(db.prepare("SELECT SUM(digi_price) as t FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,'')))='pulsa' AND LOWER(TRIM(COALESCE(digi_status,'')))='sukses' AND strftime('%Y', created_at) = ?").get(yStr)?.t || 0);
  if (digiflazzCostYear > 0) {
    expensesByCategory.push({ category: 'Modal Produk Digital (riwayat)', total: digiflazzCostYear });
  }
  expensesByCategory.sort((a, b) => b.total - a.total);

  res.render('admin/reports', {
    title: 'Laporan Laba / Rugi', company: company(), activePage: 'reports',
    filterYear, filterMonth, monthlyData, chartData: monthlyData, recentPayments, topUnpaid,
    totalRevenue,
    revenueComponents: { invoicePeriod: Number(revenueYearAllRow?.t || 0), voucherOnline: voucherYear, voucherOmzet: voucherOmzetYear, voucherPartialLabel: [...new Set(voucherOmzetPartialLabels)].join('; ') || null, donation: donationYear, manual: customCashInYear },
    thisMonth,
    pendingAmount,
    pendingCount,
    pendingFutureAmount,
    pendingFutureCount,
    pendingAllAmount,
    pendingAllCount,
    pendingPeriodAmount,
    pendingPeriodCount,
    activeCustomers,
    customerStats,
    agentDepositYear,
    customCashInYear,
    revenueYearDirect,
    voucherYear,
    voucherOmzetYear,
    voucherOmzetPartialLabel: [...new Set(voucherOmzetPartialLabels)].join('; ') || null,
    donationYear,
    // Audit38 #4: tahun = jumlah komponen bulanan (semua
    // komponen), bulan = komponen bulan terpilih; keduanya
    // menjumlah ke cashInYear/cashInThisMonth persis.
    cashComponentsYear: monthlyData.reduce((acc, m) => {
      for (const c of cashInReport.CASH_COMPONENTS)
        acc[c.key] = (acc[c.key] || 0) + Number(m.cash_components?.[c.key] || 0);
      return acc;
    }, {}),
    cashComponentsMonth: selectedMonthObj.cash_components ||
      cashInReport.cashComponentsObject({}),
    weeklyReport: anomalyHealthSvc.getWeeklyReport(getCurrentDateInTimezone()),
    cashInYear,
    cashInThisMonth,
    expensesYear,
    expensesMonth,
    netProfitYear,
    netProfitMonth,
    expensesByCategory
  });
});

router.get('/reports/print', requireAdminSession, requireSidebarMenuAccess('reports'), async (req, res) => {
  const filterYear = parseInt(req.query.year) || new Date().getFullYear();
  const yStr = String(filterYear);
  const settings = getSettingsWithCache();
  const activeCustomers = customerSvc.getCustomerStats().active;

  // Reconciled 12-Month Detailed Breakdown
  const monthlyData = [];
  let cashInYear = 0;
  let expensesYear = 0;
  let voucherOmzetYear = 0;
  let voucherOmzetPartialLabels = [];
  const currentVoucherOmzet = await currentVoucherOmzetForReport();

  for (let m = 1; m <= 12; m++) {
    const loopMStr = String(m).padStart(2, '0');

    const invPeriod = db.prepare(`
      SELECT 
        COUNT(*) as total_invoices,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN 1 ELSE 0 END) as paid_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN 1 ELSE 0 END) as unpaid_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN amount ELSE 0 END) as invoice_revenue,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN amount ELSE 0 END) as unpaid_amount,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END) as other_amount,
        SUM(amount) as total_amount
      FROM invoices 
      WHERE period_year = ? AND period_month = ?
    `).get(filterYear, m);

    // Kas Masuk Riil: definisi bersama yang sama dengan web/
    // CSV/mingguan (utils/cashInReport, audit31).
    const _range = cashInReport.monthRange(filterYear, m);
    const _cash = cashInReport.cashInComponents(db, _range.start, _range.end);
    const dirPaid = _cash.direct;
    const agTopup = _cash.agent_topup;
    const custTopup = _cash.customer_topup;
    const vPaid = _cash.voucher;
    const voucherOmzet = voucherOmzetForReportMonth(filterYear, m, currentVoucherOmzet);
    const donPaid = _cash.donation;
    const cIn = _cash.manual;
    const qrisUnique = _cash.qris_unique;
    const mIncome = _cash.total;

    const expReg = db.prepare(`
      SELECT SUM(amount) as t 
      FROM expenses 
      WHERE strftime('%Y', date) = ? 
        AND strftime('%m', date) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const digiCost = db.prepare(`
      SELECT SUM(digi_price) as t 
      FROM agent_transactions 
      WHERE LOWER(TRIM(COALESCE(type,'')))='pulsa'
        AND LOWER(TRIM(COALESCE(digi_status,'')))='sukses' 
        AND strftime('%Y', created_at) = ? 
        AND strftime('%m', created_at) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const mExpense = expReg + digiCost;
    const mNetProfit = mIncome - mExpense;

    cashInYear += mIncome;
    expensesYear += mExpense;
    voucherOmzetYear += voucherOmzet.amount;
    if (voucherOmzet.partialLabel) voucherOmzetPartialLabels.push(voucherOmzet.partialLabel);

    monthlyData.push({
      month: m,
      total_invoices: invPeriod?.total_invoices || 0,
      paid_count: invPeriod?.paid_count || 0,
      unpaid_count: invPeriod?.unpaid_count || 0,
      revenue: invPeriod?.invoice_revenue || 0,
      unpaid_amount: Number(invPeriod?.unpaid_amount || 0),
      other_count: Number(invPeriod?.other_count || 0),
      other_amount: Number(invPeriod?.other_amount || 0),
      total_amount: Number(invPeriod?.total_amount || 0),
      income: mIncome,
      cash_components: cashInReport.cashComponentsObject(_cash),
      voucher_omzet: voucherOmzet,
      expense: mExpense,
      net_profit: mNetProfit
    });
  }

  const netProfitYear = cashInYear - expensesYear;
  // Audit38 #4: cetak menjumlah semua komponen pusat.
  const cashComponentsYear = monthlyData.reduce((acc, m) => {
    for (const c of cashInReport.CASH_COMPONENTS)
      acc[c.key] = (acc[c.key] || 0) + Number(m.cash_components?.[c.key] || 0);
    return acc;
  }, {});

  // Piutang tertagih = periode berjalan & sebelumnya, sama persis dengan
  // kartu di layar laporan; periode depan dicetak terpisah.
  const _splitPrint = receivablePeriod.getReceivableSplit(db, getCurrentDateInTimezone());
  const pendingAmount = _splitPrint.dueAmount;
  const pendingCount = _splitPrint.dueCount;
  const pendingFutureAmount = _splitPrint.futureAmount;
  const pendingFutureCount = _splitPrint.futureCount;
  const pendingAllAmount = _splitPrint.allAmount;
  const pendingAllCount = _splitPrint.allCount;

  const expensesByCategory = db.prepare("SELECT COALESCE(NULLIF(TRIM(category),''),'Tanpa Kategori') as category, SUM(amount) as total FROM expenses WHERE strftime('%Y', date) = ? GROUP BY 1").all(yStr);
  const digiflazzCostYear = Number(db.prepare("SELECT SUM(digi_price) as t FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,'')))='pulsa' AND LOWER(TRIM(COALESCE(digi_status,'')))='sukses' AND strftime('%Y', created_at) = ?").get(yStr)?.t || 0);
  if (digiflazzCostYear > 0) {
    expensesByCategory.push({ category: 'Modal Produk Digital (riwayat)', total: digiflazzCostYear });
  }
  expensesByCategory.sort((a, b) => b.total - a.total);

  res.render('admin/reports_print', {
    company: company(),
    settings,
    filterYear,
    cashInYear,
    expensesYear,
    netProfitYear,
    pendingAmount,
    pendingCount,
    pendingFutureAmount,
    pendingFutureCount,
    pendingAllAmount,
    pendingAllCount,
    activeCustomers,
    monthlyData,
    voucherOmzetYear,
    voucherOmzetPartialLabel: [...new Set(voucherOmzetPartialLabels)].join('; ') || null,
    cashComponentsYear,
    weeklyReport: anomalyHealthSvc.getWeeklyReport(getCurrentDateInTimezone()),
    expensesByCategory,
    formatDateLocal,
    getNowLocal
  });
});

router.get('/reports/export-csv', requireAdminSession, requireSidebarMenuAccess('reports'), async (req, res) => {
  const filterYear = parseInt(req.query.year) || new Date().getFullYear();
  const _rm = parseInt(req.query.month, 10);
  const filterMonth = (_rm >= 1 && _rm <= 12) ? _rm : null;
  const yStr = filterMonth ? `${filterYear}-${String(filterMonth).padStart(2, '0')}` : String(filterYear);
  const periodLen = yStr.length;

  // Ambil data detail pengeluaran & pemasukan
  const expenses = db.prepare("SELECT date, category, amount, description FROM expenses WHERE substr(date, 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  const cashIn = db.prepare("SELECT date, category, amount, description FROM cash_in WHERE substr(date, 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  // Audit40 #1: detail CSV sama definisi omzet tercatat —
  // order refunded tetap baris penjualan periode asalnya,
  // refund baris negatif harga dasar periode reversal (kode
  // unik QRIS bukan omzet), reversal seller negatif. Total
  // detail = omzet tercatat bersih, bukan bruto.
  const voucherOrders = db.prepare("SELECT COALESCE(paid_at, fulfilled_at, created_at) as date, profile_name AS plan_name, price, buyer_phone FROM public_voucher_orders WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded') /* Audit46 #5 */ AND substr(COALESCE(paid_at, fulfilled_at, created_at), 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  let voucherRefunds40 = [];
  try {
    voucherRefunds40 = db.prepare(`SELECT r.created_at AS date,
        o.profile_name AS plan_name,
        MIN(r.amount, COALESCE(o.price, r.amount)) AS price,
        o.buyer_phone AS buyer_phone
      FROM (SELECT entity_id, MAX(amount) AS amount, MIN(created_at) AS created_at
        FROM money_reversals
        WHERE LOWER(TRIM(COALESCE(kind,'')))='gateway_refund' AND LOWER(TRIM(COALESCE(entity_type,'')))='voucher_order'
          AND LOWER(TRIM(COALESCE(status,'')))='done'
        GROUP BY entity_id) r
      LEFT JOIN public_voucher_orders o ON o.id = CAST(r.entity_id AS INTEGER)
      WHERE substr(r.created_at, 1, ?) = ? ORDER BY r.created_at ASC`)
      .all(periodLen, yStr);
  } catch (_) { voucherRefunds40 = []; }
  const sellerVoucherSales = db.prepare("SELECT created_at as date, profile_name AS plan_name, CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END AS price, agent_id FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,''))) IN ('voucher_sale','voucher_sale_reversal') AND substr(created_at, 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  const currentVoucherOmzet = await currentVoucherOmzetForReport();
  const voucherMonths = filterMonth ? [filterMonth] : [1,2,3,4,5,6,7,8,9,10,11,12];
  const voucherOmzetRows = voucherMonths.map(m => ({ month: m, ...voucherOmzetForReportMonth(filterYear, m, currentVoucherOmzet) }));
  const voucherOmzetTotal = voucherOmzetRows.reduce((a, r) => a + Number(r.amount || 0), 0);
  const voucherOmzetPartial = [...new Set(voucherOmzetRows.map(r => r.partialLabel).filter(Boolean))].join('; ');

  let csvContent = csvCell(`Laporan Keuangan ${company()} - Periode ${yStr}`) + '\n';
  csvContent += 'Catatan: Omzet voucher = Seller tercatat + publik tercatat + aktivasi Mikhmon belum tercatat (bulan berjalan). Kas riil tidak menambah penjualan Seller/aktivasi fisik lagi agar tidak dobel dengan topup/setoran.\n\n';
  // Ringkasan Kas Masuk Riil: definisi bersama yang sama
  // dengan web/print/mingguan (utils/cashInReport, audit31),
  // termasuk topup saldo pelanggan + kode unik QRIS statis
  // terbukti.
  const _cashRange = filterMonth
    ? cashInReport.monthRange(filterYear, filterMonth)
    : cashInReport.yearRange(filterYear);
  const _comp = cashInReport.cashInComponents(db, _cashRange.start, _cashRange.end);
  csvContent += '=== RINGKASAN KAS MASUK RIIL ===\nKomponen,Nominal\n';
  // Audit38 #4: CSV memuat semua komponen; jumlahnya = total.
  for (const row38 of cashInReport.cashComponentRows(_comp))
    csvContent += `${csvCell(row38.label)},${row38.amount}\n`;
  csvContent += `TOTAL KAS MASUK RIIL,${_comp.total}\n\n`;
  csvContent += '=== REKONSILIASI OMZET VOUCHER (bukan tambahan kas) ===\nBulan,Omzet voucher,Seller tercatat,Publik tercatat,Aktivasi Mikhmon belum tercatat,Catatan\n';
  voucherOmzetRows.forEach(r => {
    csvContent += `${filterYear}-${String(r.month).padStart(2, '0')},${r.amount},${r.sellerRecorded?.amount || 0},${r.publicRecorded?.amount || 0},${r.activationUnrecorded?.amount === null || r.activationUnrecorded?.amount === undefined ? 'belum terbaca' : r.activationUnrecorded.amount},${csvCell(r.partialLabel || r.source || '')}\n`;
  });
  csvContent += `TOTAL OMZET VOUCHER,${voucherOmzetTotal},,,,${csvCell(voucherOmzetPartial)}\n\n`;
  
  csvContent += "=== DATA PENGELUARAN ===\nTanggal,Kategori,Nominal,Deskripsi\n";
  let csvExpTotal = 0;
  expenses.forEach(e => {
    csvExpTotal += Number(e.amount) || 0;
    csvContent += `${csvCell(e.date)},${csvCell(e.category || 'Tanpa Kategori')},${Number(e.amount) || 0},${csvCell(e.description || '')}\n`;
  });
  csvContent += `,TOTAL PENGELUARAN,${csvExpTotal},\n`;

  csvContent += "\n=== DATA KAS MASUK TAMBAHAN ===\nTanggal,Sumber/Kategori,Nominal,Deskripsi\n";
  let csvCashTotal = 0;
  cashIn.forEach(c => {
    csvCashTotal += Number(c.amount) || 0;
    csvContent += `${csvCell(c.date)},${csvCell(c.category || 'Tanpa Kategori')},${Number(c.amount) || 0},${csvCell(c.description || '')}\n`;
  });
  csvContent += `,TOTAL KAS MASUK MANUAL,${csvCashTotal},\n`;

  if (voucherOrders.length > 0 || sellerVoucherSales.length > 0 || voucherRefunds40.length > 0) {
    csvContent += "\n=== DATA PENJUALAN VOUCHER TERCATAT ===\nTanggal,Sumber,Paket,Nominal,Keterangan\n";
    let csvVchTotal = 0;
    voucherOrders.forEach(v => {
      csvVchTotal += Number(v.price) || 0;
      csvContent += `${csvCell(v.date)},Publik,${csvCell(v.plan_name || '-')},${Number(v.price) || 0},${csvCell(v.buyer_phone || '')}\n`;
    });
    sellerVoucherSales.forEach(v => {
      csvVchTotal += Number(v.price) || 0;
      csvContent += `${csvCell(v.date)},Seller Voucher,${csvCell(v.plan_name || '-')},${Number(v.price) || 0},${csvCell('Seller #' + (v.agent_id || '-'))}\n`;
    });
    voucherRefunds40.forEach(v => {
      csvVchTotal -= Number(v.price) || 0;
      csvContent += `${csvCell(v.date)},Publik (refund),${csvCell(v.plan_name || '-')},${-(Number(v.price) || 0)},${csvCell(v.buyer_phone || '')}\n`;
    });
    csvContent += `,TOTAL VOUCHER TERCATAT,,${csvVchTotal},Aktivasi Mikhmon belum tercatat ada di rekonsiliasi omzet di atas\n`;
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="Laporan_Keuangan_${yStr}.csv"`);
  res.send(csvContent);
});

// ─── SETTINGS ──────────────────────────────────────────────────────────────
router.get('/sidebar-settings', requireAdminSession, (req, res) => {
  res.render('admin/sidebar_settings', {
    title: 'Pengaturan Sidebar',
    company: company(),
    activePage: 'sidebar_settings',
    msg: flashMsg(req),
    canManageSidebar: Boolean(req.session?.isAdmin),
    menuConfigs: sidebarMenuSvc.getConfigMenus(req.session),
    featureContactPhone: sidebarMenuSvc.getFeatureContactPhone(),
    premiumLock: sidebarMenuSvc.getPremiumLockInfo()
  });
});

router.post('/sidebar-settings', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const activationCode = String(req.body.activation_code || '').trim();
    const menuStates = sidebarMenuSvc.sanitizeMenuStates(req.body.menu_state || {});
    // Kode aktivasi sekali pakai hanya diminta saat membuka menu premium
    // di instalasi baru yang belum aktif lifetime. Mengatur menu inti,
    // menyembunyikan/mengunci lagi, instalasi lama, dan device yang sudah
    // aktif lifetime tidak dimintai kode.
    const change = sidebarMenuSvc.validateMenuStateChange(
      sidebarMenuSvc.getStoredMenuStates(), menuStates);
    let activationSerial = null;
    if (activationCode) {
      // Kode yang dimasukkan selalu ditukar/ditolak secara eksplisit agar
      // kode bekas atau kode device lain tidak terkesan berhasil.
      const redeemed = sidebarMenuSvc.redeemActivationCode(activationCode);
      if (!redeemed.ok) throw new Error(redeemed.message);
      activationSerial = redeemed.serial;
    } else if (change.requiresActivationCode) {
      const info = sidebarMenuSvc.getPremiumLockInfo();
      throw new Error(
        'Menu premium memerlukan kode aktivasi lifetime Rp250.000 untuk 1 device. ' +
        'Kirim bukti donasi + ID instalasi ' + info.installId +
        ' lewat WhatsApp ' + sidebarMenuSvc.getFeatureContactPhone() +
        ' untuk verifikasi manual, lalu masukkan kode sekali pakai khusus device ini.');
    }

    const success = sidebarMenuSvc.saveMenuStates(menuStates);
    if (!success) throw new Error('Gagal menyimpan pengaturan sidebar');

    if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
      auditSvc.logAuditTrail({
        action: 'UPDATE',
        entity_type: 'sidebar_settings',
        entity_id: 'global',
        actor_type: req.session?.isAdmin ? 'admin' : 'cashier',
        actor_id: String(req.session?.adminUser || req.session?.cashierUsername || ''),
        actor_name: req.session?.adminUser || req.session?.cashierName || 'Admin',
        details: { menuStates, activation_serial: activationSerial, premium_activated: Boolean(activationSerial) },
        ip_address: req.ip,
        user_agent: req.get('user-agent')
      });
    }

    req.session._msg = { type: 'success', text: activationSerial ? 'Aktivasi premium lifetime berhasil untuk device ini. Pengaturan sidebar berhasil disimpan.' : 'Pengaturan sidebar berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menyimpan pengaturan sidebar: ' + e.message };
  }
  res.redirect('/admin/sidebar-settings');
});

router.get('/settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), (req, res) => {
  const rawSettings = getSettings();
  const settings = settingsForRender(rawSettings, req);
  // Nilai lama bisa tersimpan sebagai string "false"/"0": normalkan agar
  // pilihan Aktif/Nonaktif di form sama dengan yang dijalankan server.
  settings.auto_backup_enabled = backupSvc.parseBooleanSetting(rawSettings.auto_backup_enabled, true);
  settings.telegram_enabled = backupSvc.parseBooleanSetting(rawSettings.telegram_enabled, false);
  // Audit46 #2: form settings boolean legacy satu definisi
  // server: WA/Telegram grup/welcome/briefing, gateway,
  // QRIS statis/donasi. 'ya'/'aktif'/'1' tampil Aktif,
  // 'tidak'/'false'/'0' tampil Nonaktif (bukan truthy/===true).
  for (const [key46, def46] of [
    ['whatsapp_enabled', false], ['telegram_group_ai_enabled', true],
    ['telegram_welcome_enabled', true], ['morning_briefing_enabled', true],
    ['tripay_enabled', false], ['midtrans_enabled', false],
    ['xendit_enabled', false], ['duitku_enabled', false],
    // OTP portal default AKTIF (BC menjanjikan OTP WhatsApp):
    // setting belum ada = aktif; pilihan admin eksplisit
    // false/'false'/0 tetap Nonaktif, tidak ditimpa.
    ['qris_static_enabled', true], ['login_otp_enabled', true],
    ['portal_banner_enabled', false], ['security_auto_block_enabled', true],
    ['use_builtin_acs', false], ['attendance_geofencing', true],
    ['tech_task_geofence_enabled', true],
    ['hourly_report_enabled', true], ['tech_daily_admin_report_enabled', true],
  ]) settings[key46] = backupSvc.parseBooleanSetting(rawSettings[key46], def46);
  // Pagar area tugas teknisi: bawaan 500 m / konfirmasi 3 menit
  // sama perilaku lama bila admin belum pernah mengatur.
  settings.tech_task_geofence_radius_m =
    require('../services/techGeofenceService').policyFromSettings(rawSettings).radiusM;
  settings.tech_task_geofence_confirm_minutes =
    require('../services/techGeofenceService').policyFromSettings(rawSettings).confirmMinutes;
  settings.donation_qris_enabled =
    String(rawSettings.donation_qris_enabled ?? '').trim().toLowerCase() === 'disabled' ||
    !backupSvc.parseBooleanSetting(rawSettings.donation_qris_enabled, true)
      ? 'disabled' : true;
  settings.whatsapp_ai_enabled =
    String(rawSettings.whatsapp_ai_enabled ?? '').trim().toLowerCase() === 'admin_only' ||
    rawSettings.whatsapp_ai_enabled === undefined || rawSettings.whatsapp_ai_enabled === null
      ? 'admin_only'
      : backupSvc.parseBooleanSetting(rawSettings.whatsapp_ai_enabled, false);
  settings.auto_backup_schedule = String(rawSettings.auto_backup_schedule || backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE);
  settings.whatsapp_broadcast_delay = getBroadcastDelaySeconds();
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  const baseUrl = (settings && settings.app_url ? String(settings.app_url) : `${protocol}://${host}`).replace(/\/+$/, '');
  const paymentWebhookUrl = `${baseUrl}/customer/payment/callback`;
  res.render('admin/settings', {
    title: 'Pengaturan Sistem', company: company(), activePage: 'settings',
    settings, msg: flashMsg(req),
    paymentWebhookUrl,
    telegramNotifyStatus: (() => { try { return require('../utils/telegramGuard').status(); } catch (_) { return null; } })(),
    // Semua secret (token/API key/payload QRIS/password admin)
    // tampil utuh khusus admin utama lewat settings di atas.
    operationalPasswordDisplay: {
      genieacs_password: String(rawSettings.genieacs_password || ''),
      mikrotik_password: String(rawSettings.mikrotik_password || '')
    },
    secretSaved: secretSavedFlags(rawSettings),
    qrisStaticPayloadSaved: Boolean(String(rawSettings.qris_static_payload || '').trim()),
    donationQrisPayloadSaved: Boolean(String(rawSettings.donation_qris_payload || '').trim())
  });
});


// Pengaturan -> MikroTik: penandaan interface hanya di aplikasi.
// Admin saja; tidak mengubah port/interface MikroTik.
router.get('/api/settings/mikrotik-interfaces', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getMikrotikInterfaceSetup();
    return res.json({ ok: true, ...data });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Data interface MikroTik belum terbaca: ' + e.message });
  }
});
router.post('/api/settings/mikrotik-interface-role', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), express.json(), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const nocService = require('../services/nocService');
    const data = Array.isArray(req.body && req.body.assignments)
      ? await nocService.setMikrotikInterfaceRoles(req.body.routerId, req.body.assignments)
      : await nocService.setMikrotikInterfaceRole(
        req.body && req.body.routerId,
        req.body && req.body.interfaceName,
        req.body && req.body.role
      );
    return res.json({ ok: true, message: 'Pilihan interface tersimpan. Berlaku langsung tanpa restart.', ...data });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
});

// Konfigurasi webhook MacroDroid TIDAK ditanam di HTML dan
// secret TIDAK pernah di URL/query (pre-auth payment-notif
// menolak secret query karena masuk log URL/riwayat). Tombol
// salin mengambil konfigurasi dari endpoint admin
// terautentikasi ini sesaat sebelum menyalin; respons
// no-store. MacroDroid: URL bersih di kolom URL, secret di
// header x-webhook-token (atau field secret_key di body JSON).
router.get('/api/settings/macro-webhook-url', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = String(getSetting('webhook_secret', '') || '').trim() || String(process.env.MY_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    return res.status(404).json({ ok: false, error: 'Secret webhook belum dikonfigurasi di server.' });
  }
  const settings = getSettings();
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const base = String(settings.public_base_url || settings.app_url || `${protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const url = base + '/api/webhook/v1/payment-notif';
  const bodyTemplate = {
    service: 'DANA',
    content: '{notification}',
    secret_key: secret
  };
  const instructions = [
    'MacroDroid HTTP Request (POST):',
    'URL: ' + url,
    'Header: x-webhook-token: ' + secret,
    'Content-Type: application/json',
    'Body JSON: ' + JSON.stringify(bodyTemplate),
    'Ganti {notification} dengan variabel isi notifikasi MacroDroid dan service dengan nama e-wallet/bank. JANGAN taruh secret di URL/query.'
  ].join('\n');
  return res.json({
    ok: true,
    method: 'POST',
    url,
    headers: { 'x-webhook-token': secret, 'Content-Type': 'application/json' },
    bodyTemplate,
    instructions,
    clipboardText: instructions
  });
});

router.get('/ewallet-logs', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('ewallet_logs'), (req, res) => {
  const rawSettings = getSettings();
  const settings = settingsForRender(rawSettings, req);
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  const baseUrl = (settings && settings.app_url ? String(settings.app_url) : `${protocol}://${host}`).replace(/\/+$/, '');
  const paymentWebhookUrl = `${baseUrl}/customer/payment/callback`;
  res.render('admin/settings', {
    title: 'Log Notifikasi E-Wallet', company: company(), activePage: 'ewallet_logs',
    settings, msg: flashMsg(req),
    secretSaved: secretSavedFlags(rawSettings),
    paymentWebhookUrl,
    viewMode: 'ewallet_logs'
  });
});

router.post('/settings/qris-upload', requireAdminSession, restrictToAdmin, qrisUpload.single('qris_file'), async (req, res) => {
  let writtenPath = '';
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'upload QRIS');
    // Audit34 S23: upload QRIS wajib konfirmasi tujuan pembayaran
    // sebelum file/settings berubah apa pun.
    if (!['1', 'true', 'on', 'yes'].includes(String(req.body?.confirm_money_settings || '').trim().toLowerCase()))
      throw new Error('Upload QRIS wajib konfirmasi tujuan pembayaran: centang konfirmasi pengaturan pembayaran lalu upload lagi. QRIS lama tidak diubah.');
    const f = req.file;
    if (!f || !f.buffer || !f.originalname) throw new Error('File QRIS tidak ditemukan');
    // Isi gambar diverifikasi magic bytes + decode, bukan ekstensi/mime klaim.
    const detected = detectUploadedImage(f.buffer);
    if (!detected) throw new Error('Isi file bukan gambar PNG/JPG/WebP yang valid. File tidak disimpan.');
    try { await Jimp.read(f.buffer); } catch (_) {
      throw new Error('Gambar QRIS tidak terbaca utuh. File tidak disimpan.');
    }
    // Payload divalidasi SEBELUM file ditulis ke publik.
    const payloadFromClient = String(req.body?.qris_payload || '').trim();
    let payload = '';
    if (payloadFromClient) {
      payload = validQrisPayload(payloadFromClient);
      if (!payload) throw new Error('Payload QRIS dari form tidak sah (TLV/CRC). File tidak disimpan, QRIS lama tetap.');
      const decodedCheck = await extractQrTextFromImageBuffer(f.buffer).catch(() => '');
      const decodedPayload = decodedCheck ? validQrisPayload(decodedCheck) : '';
      if (!decodedPayload || decodedPayload !== payload)
        throw new Error('Payload form tidak sama dengan QR pada gambar; upload ditolak, QRIS lama tetap.');
    } else {
      const decoded = await extractQrTextFromImageBuffer(f.buffer).catch(() => '');
      if (decoded) {
        payload = validQrisPayload(decoded);
        if (!payload) throw new Error('QR pada gambar terbaca tetapi bukan payload QRIS sah (TLV/CRC). File tidak disimpan, QRIS lama tetap.');
      }
    }
    if (payload && /Boku Labs|ID1026517082354|tipzy/i.test(payload)) {
      throw new Error('Payload QRIS ini terdeteksi sebagai QRIS penyerang / tidak diizinkan. File tidak disimpan.');
    }
    const dir = path.join(__dirname, '../public/uploads/qris');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const name = `qris-${Date.now()}-${crypto.randomBytes(16).toString('hex')}${detected.ext}`;
    writtenPath = path.join(dir, name);
    fs.writeFileSync(writtenPath, f.buffer);
    const url = `/uploads/qris/${name}`;
    // Audit32: payload tidak terbaca = upload DITOLAK, gambar baru
    // tidak diaktifkan dengan payload lama (merchant bisa beda).
    if (!payload) throw new Error('Payload QRIS pada gambar tidak terbaca; upload ditolak dan QRIS lama tetap aktif. Gunakan gambar QRIS yang jelas.');
    const oldQrisPayloadForLog = getSetting('qris_static_payload', '');
    const ok = saveSettings({ qris_static_qr_url: url, qris_static_enabled: true, qris_static_payload: payload });
    if (!ok) throw new Error('Gagal menyimpan pengaturan QRIS');
    try { require('../services/auditTrailService').logAuditTrail({
      action: 'QRIS_UPLOAD', entity_type: 'settings', entity_id: 'qris_static',
      actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
      details: { url, changes: { qris_static_payload: {
        oldValue: oldQrisPayloadForLog || null, newValue: payload } } } }); } catch (_) {}
    req.session._msg = { type: 'success', text: 'QRIS berhasil di-upload. Payload QRIS terbukti sah dan tersimpan.' };
  } catch (e) {
    if (writtenPath) { try { fs.unlinkSync(writtenPath); } catch (_) {} }
    req.session._msg = { type: 'error', text: 'Gagal upload QRIS: ' + (e?.message || e) };
  }
  res.redirect('/admin/settings');
});

router.post('/settings/logo-upload', requireAdminSession, restrictToAdmin, qrisUpload.single('logo_file'), async (req, res) => {
  const written = [];
  const backups = new Map(); // path -> Buffer lama | null (belum ada)
  try {
    const f = req.file;
    if (!f || !f.buffer || !f.originalname) throw new Error('File logo tidak ditemukan');
    const detected = detectUploadedImage(f.buffer);
    if (!detected) throw new Error('Isi file bukan gambar PNG/JPG/WebP yang valid. Logo lama tetap.');
    let img;
    try { img = await Jimp.read(f.buffer); } catch (_) {
      throw new Error('Gambar logo tidak terbaca utuh. Logo lama tetap.');
    }
    const dir = path.join(__dirname, '../public/img');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Simpan sesuai format terdeteksi + salinan PNG untuk cetakan
    // lama yang menunjuk logo.png.
    const mainPath = path.join(dir, 'logo' + detected.ext);
    const pngPath = path.join(dir, 'logo.png');
    // Salinan PNG dibuat dulu; logo lama dicadangkan di memori
    // sebelum satu pun file ditimpa.
    const pngBuf = detected.ext !== '.png'
      ? await img.getBuffer('image/png') : null;
    for (const pth of [mainPath, pngPath]) {
      if (!backups.has(pth)) {
        backups.set(pth, fs.existsSync(pth) ? fs.readFileSync(pth) : null);
      }
    }
    fs.writeFileSync(mainPath, f.buffer); written.push(mainPath);
    if (pngBuf) { fs.writeFileSync(pngPath, pngBuf); written.push(pngPath); }
    const ok = saveSettings({ company_logo: '/img/logo' + detected.ext });
    if (!ok) throw new Error('Gagal menyimpan pengaturan logo');
    req.session._msg = { type: 'success', text: 'Logo aplikasi berhasil diperbarui (' + detected.mime + ')!' };
  } catch (e) {
    // Gagal sesudah tulis: pulihkan logo lama persis, atau hapus
    // file baru bila sebelumnya memang belum ada.
    for (const pth of written) {
      try {
        const old = backups.get(pth);
        if (old) fs.writeFileSync(pth, old);
        else fs.unlinkSync(pth);
      } catch (_) {}
    }
    req.session._msg = { type: 'error', text: 'Gagal upload logo: ' + (e?.message || e) };
  }
  res.redirect('/admin/settings');
});

// Halaman Digiflazz dihapus Imam 2026-12-21 karena tidak digunakan.
// Data historis dipertahankan; permukaan admin wajib 404 jujur.
router.all(['/digiflazz', '/digiflazz/*'], requireAdminSession, restrictToAdmin, (req, res) => {
  return res.status(404).send('Halaman Digiflazz sudah dihapus dan tidak digunakan lagi.');
});

// Nama PM2 + port health-check mengikuti proses yang BENAR-BENAR jalan:
// - PM2 mengisi process.env.name dengan nama app aktual (mis. billing-rtrw)
//   dan pm_id bila proses di bawah PM2. Settings contoh lama
//   "gobesnet-billing" tidak boleh mengalahkan nama aktual itu.
// - Port listen berasal dari server_port settings (app-customer.js tidak
//   memakai env PORT), dan port aktual socket request ini adalah bukti
//   paling kuat; global.appSettings.port sudah diperbarui sesudah listen
//   (termasuk fallback port+1000).
function resolveUpdateRuntime(req) {
  const underPm2 = process.env.pm_id !== undefined;
  const actualName = underPm2 ? String(process.env.name || '').trim() : '';
  const configured = String(getSetting('pm2_app_name', '') || '').trim();
  const pm2AppName = actualName
    || (configured && configured !== 'gobesnet-billing' ? configured : 'billing-rtrw');
  const socketPort = Number(req && req.socket && req.socket.localPort) || 0;
  const runningPort = Number(global.appSettings && global.appSettings.port) || 0;
  const configuredPort = Number(getSetting('server_port', 3001)) || 0;
  const port = socketPort || runningPort || configuredPort || 3001;
  return { pm2AppName, port };
}

function noStoreUpdate(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
}

router.get('/update', requireAdminSession, requireSidebarMenuAccess('update'), restrictToAdmin, (req, res) => {
  noStoreUpdate(res);
  const repoRoot = path.resolve(__dirname, '..');
  if (!req.session._gobesnetUpdateToken) {
    req.session._gobesnetUpdateToken = crypto.randomBytes(24).toString('hex');
  }
  res.render('admin/update', {
    title: 'Update Aplikasi',
    company: company(),
    activePage: 'update',
    msg: flashMsg(req),
    gobesnetToken: req.session._gobesnetUpdateToken,
    gobesnetLast: gobesnetUpdate.getLastResult(repoRoot),
    gobesnetInstalled: gobesnetUpdate.getInstalledManifest(repoRoot)
  });
});

// Update GobesNet satu tombol: khusus admin utama (restrictToAdmin = isAdmin,
// kasir/teknisi/seller ditolak). Cek GitHub Imam, backup, pasang file permanen,
// restart PM2, health check, rollback otomatis. Data tidak disentuh.
router.get('/update/gobesnet/check', requireAdminSession, restrictToAdmin, async (req, res) => {
  noStoreUpdate(res);
  try {
    const check = await gobesnetUpdate.checkForUpdate({
      pm2AppName: resolveUpdateRuntime(req).pm2AppName
    });
    const { manifest, manifestBuffer, ...safe } = check;
    res.json(safe);
  } catch (e) {
    // Pesan service sudah rinci (sumber + HTTP/jaringan per mirror);
    // jangan diganti pesan generik.
    logger.error('[GobesNetUpdate] Gagal cek: ' + (e?.message || e));
    res.status(502).json({
      ok: false, code: e?.code || 'GOBESNET_CHECK_FAILED',
      error: 'Gagal cek GitHub GobesNet: ' + String(e?.message || e || 'penyebab tidak diketahui')
    });
  }
});

router.get('/update/gobesnet/status', requireAdminSession, restrictToAdmin, (req, res) => {
  noStoreUpdate(res);
  // getLastResult merekonsiliasi status restarting basi (helper mati).
  res.json({ ok: true, last: gobesnetUpdate.getLastResult(path.resolve(__dirname, '..')) });
});

const _updateFailureLogSeen = new Map(); // pesan -> ts, anti-spam Log Aktivitas
router.post('/update/gobesnet/run', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), async (req, res) => {
  noStoreUpdate(res);
  const token = String(req.body?.token || '');
  const current = String(req.session._gobesnetUpdateToken || '');
  const tokenOk = current.length > 0 && token.length === current.length &&
    crypto.timingSafeEqual(Buffer.from(token), Buffer.from(current));
  // Token selalu dirotasi dan token BARU dikembalikan ke halaman, sukses
  // maupun gagal. Dulu token dirotasi sebelum update jalan tanpa memberi
  // tahu halaman, jadi sesudah update gagal (mis. ukuran tidak cocok)
  // pencet ulang selalu ditolak "token tidak valid" sampai reload manual.
  req.session._gobesnetUpdateToken = crypto.randomBytes(24).toString('hex');
  const gobesnetToken = req.session._gobesnetUpdateToken;
  if (!tokenOk) {
    return res.status(403).json({ ok: false, gobesnetToken, error: 'Token update diperbarui, pencet Ya sekali lagi' });
  }
  try {
    const runtime = resolveUpdateRuntime(req);
    const result = await gobesnetUpdate.runUpdate({
      pm2AppName: runtime.pm2AppName,
      port: runtime.port
    });
    logger.info('[GobesNetUpdate] ' + result.status + ' versi ' + (result.version || '-') +
      ' oleh admin ' + (req.session.adminUser || 'admin'));
    logAdminActivity(req, 'UPDATE', 'gobesnet_update', req.session.adminUser || 'admin', {
      message: 'Update GobesNet: ' + String(result.status || '-') +
        (result.version ? ' (versi ' + result.version + ')' : ''),
      status: String(result.status || '-'),
      version: result.version || null
    });
    res.json({ ...result, gobesnetToken });
  } catch (e) {
    logger.error('[GobesNetUpdate] Gagal: ' + (e?.message || e));
    const _failMsg = String((e.result && e.result.error) || e?.message || e || 'penyebab tidak diketahui').slice(0, 300);
    const _failSeenAt = _updateFailureLogSeen.get(_failMsg) || 0;
    if (Date.now() - _failSeenAt < 15 * 60 * 1000) {
      // Kegagalan identik berulang (mis. hash sama) tidak memenuhi
      // Log Aktivitas; satu catatan per 15 menit sudah cukup.
    } else logAdminActivity(req, 'UPDATE', 'gobesnet_update', req.session.adminUser || 'admin', {
      message: 'Update GobesNet gagal: ' + _failMsg,
      status: String((e.result && e.result.status) || 'failed'),
      version: (e.result && e.result.version) || null
    });
    _updateFailureLogSeen.set(_failMsg, Date.now());
    res.status(500).json({
      ...(e.result || {}), ok: false,
      code: e?.code || (e.result && e.result.code) || 'GOBESNET_UPDATE_FAILED',
      error: String((e.result && e.result.error) || e?.message || e || 'penyebab tidak diketahui'),
      gobesnetToken
    });
  }
});

router.post('/api/telegram/sync', requireAdminSession, async (req, res) => {
  try {
    const { initTelegram } = require('../services/telegramBot');
    initTelegram();
    res.json({ success: true, message: 'Bot Telegram berhasil disinkronkan.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const SETTINGS_FORM_ALLOWLIST = new Set([
  'admin_api_key', 'admin_password', 'admin_username', 'ai_provider', 'attendance_geofencing', 'attendance_radius', 'auto_backup_enabled', 'auto_backup_schedule', 'bank_account_holder', 'bank_account_number', 'bank_name', 'company_address', 'company_email', 'company_header', 'company_manager', 'company_phone', 'custom_ai_api_key', 'custom_ai_base_url', 'custom_ai_model', 'deepseek_api_key', 'deepseek_model', 'default_gateway', 'default_router_id', 'donation_qris_enabled', 'donation_qris_payload', 'donation_qris_qr_url', 'duitku_api_key', 'duitku_enabled', 'duitku_merchant_code', 'duitku_mode', 'footer_info', 'fonnte_webhook_secret', 'gemini_api_key', 'genieacs_password', 'genieacs_url', 'genieacs_username', 'groq_api_key', 'groq_model', 'hotspot_dns', 'login_otp_enabled', 'midtrans_enabled', 'midtrans_mode', 'meta_app_secret', 'midtrans_server_key', 'mikrotik_host', 'mikrotik_password', 'mikrotik_port', 'mikrotik_user', 'morning_briefing_enabled', 'hourly_report_enabled', 'webhook_secret', 'digiflazz_webhook_secret', 'meta_verify_token', 'meta_access_token', 'fonnte_token', 'multi_router_mode', 'noc_capacity_rx_mbps', 'noc_capacity_tx_mbps', 'noc_tv_ips', 'office_lat', 'office_lng', 'openai_api_key', 'openai_model', 'openrouter_api_key', 'openrouter_model', 'operational_hours', 'portal_banner_enabled', 'portal_banner_text', 'portal_banner_type', 'portal_hero_badge', 'portal_hero_subtitle', 'portal_hero_title', 'portal_network_status', 'portal_network_status_text', 'portal_stat_1_label', 'portal_stat_1_val', 'portal_stat_2_label', 'portal_stat_2_val', 'portal_stat_3_label', 'portal_stat_3_val', 'portal_stat_4_label', 'portal_stat_4_val', 'public_base_url', 'qris_static_enabled', 'qris_static_payload', 'qris_static_qr_url', 'security_admin_threshold', 'security_auto_block_enabled', 'security_hotspot_threshold', 'server_port', 'social_facebook', 'social_instagram', 'social_maps_url', 'social_tiktok', 'tech_daily_admin_report_enabled', 'tech_daily_admin_report_time', 'tech_task_geofence_enabled', 'tech_task_geofence_radius_m', 'tech_task_geofence_confirm_minutes', 'telegram_admin_id', 'telegram_bot_token', 'telegram_enabled', 'telegram_group_ai_enabled', 'telegram_notify_bruteforce_enabled', 'telegram_notify_outage_enabled', 'telegram_welcome_enabled', 'telegram_welcome_msg', 'timezone', 'tripay_api_key', 'tripay_enabled', 'tripay_merchant_code', 'tripay_mode', 'tripay_private_key', 'use_builtin_acs', 'whatsapp_admin_numbers', 'whatsapp_ai_enabled', 'whatsapp_broadcast_delay', 'whatsapp_enabled', 'xendit_api_key', 'xendit_callback_token', 'xendit_enabled'
]);
router.post('/settings', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    // Audit36 #8: POST settings ditahan selama maintenance
    // restore, secret/token/nomor admin tidak berubah di tengah.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'perubahan pengaturan');
    // Allowlist: field tak dikenal dibuang, field absen tidak
    // disentuh (nilai lama dipertahankan oleh saveSettings).
    const rawBody = { ...(req.body || {}) };
    const droppedSettingKeys = Object.keys(rawBody)
      .filter(k => k !== 'confirm_money_settings' &&
        !SETTINGS_FORM_ALLOWLIST.has(k));
    for (const k of droppedSettingKeys) delete rawBody[k];
    const newSettings = stripEmptySecrets(rawBody, SECRET_SETTING_KEYS);
    // Password admin baru selalu disimpan ter-hash; kosong/__HAPUS__
    // tidak boleh mengunci Imam keluar.
    if (newSettings.admin_password !== undefined) {
      const pw = String(newSettings.admin_password || '');
      if (!pw) delete newSettings.admin_password;
      else if (!moneyPolicy.isHashedPassword(pw)) {
        newSettings.admin_password = moneyPolicy.hashPasswordScrypt(pw);
      }
    }
    if (newSettings.admin_username !== undefined &&
        !String(newSettings.admin_username || '').trim()) {
      delete newSettings.admin_username;
    }
    // Payload QRIS hanya jalur sah + validasi EMV/CRC; tidak sah =
    // ditolak, pengaturan lama tidak diubah sama sekali.
    for (const payloadKey of ['qris_static_payload', 'donation_qris_payload']) {
      if (newSettings[payloadKey]) {
        const valid = validQrisPayload(newSettings[payloadKey]);
        if (!valid) throw new Error(payloadKey + ' tidak terbaca sebagai payload QRIS sah (TLV/CRC). Pengaturan lama tidak diubah.');
        newSettings[payloadKey] = valid;
      }
    }
    if (newSettings.server_port !== undefined && String(newSettings.server_port).trim() !== '') {
      const port = Number(newSettings.server_port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('server_port harus angka 1-65535. Pengaturan lama tidak diubah.');
      }
    }
    if (newSettings.genieacs_url !== undefined &&
        String(newSettings.genieacs_url || '').trim() !== '') {
      const acsUrl = String(newSettings.genieacs_url).trim();
      // "local" bukan ACS eksternal dan tidak menghidupkan bawaan;
      // bawaan diatur toggle use_builtin_acs (audit putaran 21).
      if (!/^https?:\/\//i.test(acsUrl)) {
        throw new Error('genieacs_url harus URL http:// atau https:// ACS eksternal (nilai "local" ditolak; ACS bawaan diatur toggle use_builtin_acs). Pengaturan lama tidak diubah.');
      }
      newSettings.genieacs_url = acsUrl;
    }
    if (newSettings.whatsapp_enabled !== undefined) {
      newSettings.whatsapp_enabled = requireSettingBool('whatsapp_enabled', newSettings.whatsapp_enabled);
    }

    if (newSettings.qris_static_enabled !== undefined) {
      newSettings.qris_static_enabled = requireSettingBool('qris_static_enabled', newSettings.qris_static_enabled);
    }
    if (newSettings.donation_qris_enabled !== undefined) {
      newSettings.donation_qris_enabled = requireSettingBool(
        'donation_qris_enabled', newSettings.donation_qris_enabled);
    }
    
    if (newSettings.tripay_enabled !== undefined) {
      newSettings.tripay_enabled = requireSettingBool('tripay_enabled', newSettings.tripay_enabled);
    }
    
    if (newSettings.midtrans_enabled !== undefined) {
      newSettings.midtrans_enabled = requireSettingBool('midtrans_enabled', newSettings.midtrans_enabled);
    }

    if (newSettings.xendit_enabled !== undefined) {
      newSettings.xendit_enabled = requireSettingBool('xendit_enabled', newSettings.xendit_enabled);
    }

    if (newSettings.duitku_enabled !== undefined) {
      newSettings.duitku_enabled = requireSettingBool('duitku_enabled', newSettings.duitku_enabled);
    }

    if (newSettings.default_gateway !== undefined) {
      newSettings.default_gateway = String(newSettings.default_gateway || '').trim().toLowerCase();
      if (!['qris_static', 'tripay', 'midtrans', 'xendit', 'duitku'].includes(newSettings.default_gateway))
        throw new Error('default_gateway tidak dikenal: ' + newSettings.default_gateway + '. Pengaturan lama tidak diubah.');
    }

    if (typeof newSettings.whatsapp_admin_numbers === 'string') {
      newSettings.whatsapp_admin_numbers = newSettings.whatsapp_admin_numbers.split(',').map(n => n.trim()).filter(Boolean);
    }
    // whatsapp_tech_numbers removed - now automatically fetched from technicians table
    if (newSettings.hotspot_dns !== undefined) {
      const rawHotspot = String(newSettings.hotspot_dns || '').trim();
      newSettings.hotspot_dns = normalizeHost(rawHotspot);
      if (rawHotspot && !newSettings.hotspot_dns) newSettings.hotspot_dns = '';
    }
    if (newSettings.server_port) newSettings.server_port = parseInt(newSettings.server_port);
    if (newSettings.mikrotik_port) newSettings.mikrotik_port = parseInt(newSettings.mikrotik_port);
    for (const capacityKey of ['noc_capacity_rx_mbps', 'noc_capacity_tx_mbps']) {
      if (newSettings[capacityKey] !== undefined) {
        const capacityValue = Number(newSettings[capacityKey]);
        newSettings[capacityKey] = Number.isFinite(capacityValue) && capacityValue > 0
          ? Math.min(100000, Math.round(capacityValue)) : '';
      }
    }
    if (newSettings.noc_tv_ips !== undefined) {
      // Allowlist IP TV NOC: IP persis saja (tanpa CIDR/range),
      // disimpan string koma. Kosong = preset TV Imam + loopback.
      const rawTvIps = Array.isArray(newSettings.noc_tv_ips)
        ? newSettings.noc_tv_ips : String(newSettings.noc_tv_ips || '').split(/[\s,;]+/);
      const tvIps = [];
      for (const item of rawTvIps) {
        const ip = String(item || '').trim().toLowerCase().replace(/^::ffff:/, '');
        const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
        if (m && m.slice(1).every((n) => Number(n) <= 255) && !tvIps.includes(ip)) tvIps.push(ip);
      }
      newSettings.noc_tv_ips = tvIps.join(', ');
    }
    if (newSettings.whatsapp_broadcast_delay !== undefined && newSettings.whatsapp_broadcast_delay !== '')
      newSettings.whatsapp_broadcast_delay = normalizeBroadcastDelaySeconds(newSettings.whatsapp_broadcast_delay);
    
    // Boolean absen dipertahankan lama, tidak dipaksa false.
    // Audit33 integrasi: kunci SECRET (webhook_secret, token Meta/
    // Fonnte, dll) TIDAK boleh ikut daftar boolean ini — nilainya
    // string rahasia, mengonversinya jadi true/false merusak secret.
    for (const boolKey of ['login_otp_enabled', 'telegram_group_ai_enabled',
      'telegram_welcome_enabled', 'telegram_notify_outage_enabled',
      'telegram_notify_bruteforce_enabled', 'morning_briefing_enabled',
      'hourly_report_enabled',
      'security_auto_block_enabled', 'use_builtin_acs', 'portal_banner_enabled']) {
      if (newSettings[boolKey] !== undefined) {
        newSettings[boolKey] = requireSettingBool(boolKey, newSettings[boolKey]);
      }
    }
    if (newSettings.telegram_enabled !== undefined) {
      newSettings.telegram_enabled = requireSettingBool(
        'telegram_enabled', newSettings.telegram_enabled);
    }
    if (newSettings.tech_daily_admin_report_enabled !== undefined) {
      newSettings.tech_daily_admin_report_enabled = requireSettingBool(
        'tech_daily_admin_report_enabled',
        newSettings.tech_daily_admin_report_enabled);
    }
    if (newSettings.attendance_geofencing !== undefined) {
      newSettings.attendance_geofencing = requireSettingBool(
        'attendance_geofencing', newSettings.attendance_geofencing);
    }
    if (newSettings.tech_task_geofence_enabled !== undefined) {
      newSettings.tech_task_geofence_enabled = requireSettingBool(
        'tech_task_geofence_enabled', newSettings.tech_task_geofence_enabled);
    }
    for (const [geoKey, geoMin, geoMax, geoLabel] of [
      ['tech_task_geofence_radius_m', 50, 5000, 'Radius Area Tugas teknisi'],
      ['tech_task_geofence_confirm_minutes', 1, 60, 'Lama konfirmasi keluar area tugas']
    ]) {
      if (newSettings[geoKey] !== undefined) {
        const rawGeo = String(newSettings[geoKey]).trim();
        const geoVal = /^\d+$/.test(rawGeo) ? Number(rawGeo) : NaN;
        if (!Number.isInteger(geoVal) || geoVal < geoMin || geoVal > geoMax) {
          throw new Error(geoLabel + ' harus angka bulat ' + geoMin + '-' + geoMax +
            '. Pengaturan lama tidak diubah.');
        }
        newSettings[geoKey] = geoVal;
      }
    }
    if (newSettings.tech_daily_admin_report_time !== undefined &&
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(newSettings.tech_daily_admin_report_time))) {
      newSettings.tech_daily_admin_report_time = '17:10';
    }
    if (newSettings.security_admin_threshold !== undefined) {
      newSettings.security_admin_threshold = Math.max(parseInt(newSettings.security_admin_threshold, 10) || 5, 2);
    }
    if (newSettings.security_hotspot_threshold !== undefined) {
      newSettings.security_hotspot_threshold = Math.max(parseInt(newSettings.security_hotspot_threshold, 10) || 5, 2);
    }
    if (newSettings.whatsapp_ai_enabled !== undefined) {
      newSettings.whatsapp_ai_enabled = requireSettingBool(
        'whatsapp_ai_enabled', newSettings.whatsapp_ai_enabled);
    }
    if (newSettings.timezone !== undefined) {
      // Audit41: timezone tidak valid ditolak (sama API), bukan
      // tersimpan lalu menggeser jam isolir/broadcast/backup.
      const tz41 = String(newSettings.timezone || '').trim();
      if (!tz41) throw new Error('timezone wajib diisi. Pengaturan lama tidak diubah.');
      try { new Intl.DateTimeFormat('en-US', { timeZone: tz41 }).format(new Date()); }
      catch (_) { throw new Error('timezone tidak valid: ' + tz41 + '. Pengaturan lama tidak diubah.'); }
      newSettings.timezone = tz41;
    }
    if (newSettings.auto_backup_enabled !== undefined) newSettings.auto_backup_enabled = requireSettingBool('auto_backup_enabled', newSettings.auto_backup_enabled);
    let backupScheduleWarning = '';
    if (newSettings.auto_backup_schedule !== undefined) {
      const wantedSchedule = String(newSettings.auto_backup_schedule || '').trim();
      if (backupSvc.isValidCronSchedule(wantedSchedule)) {
        newSettings.auto_backup_schedule = wantedSchedule;
      } else {
        const previousSchedule = String(getSetting('auto_backup_schedule', backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE) || '').trim();
        newSettings.auto_backup_schedule = backupSvc.isValidCronSchedule(previousSchedule)
          ? previousSchedule : backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE;
        backupScheduleWarning = ` Jadwal backup "${wantedSchedule || '(kosong)'}" tidak valid, tetap memakai ${newSettings.auto_backup_schedule} (${backupSvc.describeCronSchedule(newSettings.auto_backup_schedule)}).`;
      }
    }

    // AI Provider & API Settings
    if (newSettings.ai_provider) newSettings.ai_provider = String(newSettings.ai_provider).trim().toLowerCase();
    if (newSettings.gemini_api_key) newSettings.gemini_api_key = String(newSettings.gemini_api_key).trim();
    if (newSettings.openai_api_key) newSettings.openai_api_key = String(newSettings.openai_api_key).trim();
    if (newSettings.openai_model) newSettings.openai_model = String(newSettings.openai_model).trim();
    if (newSettings.deepseek_api_key) newSettings.deepseek_api_key = String(newSettings.deepseek_api_key).trim();
    if (newSettings.deepseek_model) newSettings.deepseek_model = String(newSettings.deepseek_model).trim();
    if (newSettings.groq_api_key) newSettings.groq_api_key = String(newSettings.groq_api_key).trim();
    if (newSettings.groq_model) newSettings.groq_model = String(newSettings.groq_model).trim();
    if (newSettings.openrouter_api_key) newSettings.openrouter_api_key = String(newSettings.openrouter_api_key).trim();
    if (newSettings.openrouter_model) newSettings.openrouter_model = String(newSettings.openrouter_model).trim();
    if (newSettings.custom_ai_api_key) newSettings.custom_ai_api_key = String(newSettings.custom_ai_api_key).trim();
    if (newSettings.custom_ai_base_url) newSettings.custom_ai_base_url = String(newSettings.custom_ai_base_url).trim();
    if (newSettings.custom_ai_model) newSettings.custom_ai_model = String(newSettings.custom_ai_model).trim();

    // Multi-Router Mode settings (Audit43 #6: asing ditolak,
    // bukan tersimpan lalu dibaca bukan-active diam-diam)
    if (newSettings.multi_router_mode !== undefined) {
      newSettings.multi_router_mode = requireSettingBool(
        'multi_router_mode', newSettings.multi_router_mode);
    }
    if (newSettings.default_router_id !== undefined) {
      // Audit44 #3: default router hantu/rusak ditolak, tidak
      // dipotong parseInt lalu di-auto-assign ke pelanggan.
      const rawDefault44 = newSettings.default_router_id;
      if (rawDefault44 === null || rawDefault44 === '' || rawDefault44 === 0 || rawDefault44 === '0') {
        newSettings.default_router_id = null;
      } else {
        const parsedDefault44 = customerSvc.strictPositiveId(rawDefault44);
        if (parsedDefault44 === null ||
            !db.prepare('SELECT id FROM routers WHERE id=?').get(parsedDefault44)) {
          throw new Error('Router default tidak ditemukan. Pilih router yang ada; pengaturan lama tidak diubah.');
        }
        newSettings.default_router_id = parsedDefault44;
      }
    }

    // ✅ NEW: Jika switching dari disabled ke active, auto-assign default router ke pelanggan NULL
    const oldMode = require('../utils/moneyStatus')
      .normalizeBooleanSetting('multi_router_mode',
        getSetting('multi_router_mode', 'disabled')).value;
    // Audit34 S23: auto-assign multi-router TIDAK dijalankan
    // sebelum konfirmasi; hanya ditandai, dieksekusi sesudah
    // konfirmasi + saveSettings sukses di bawah.
    const pendingMultiRouterAssign = oldMode === 'disabled' && newSettings.multi_router_mode === 'active';
    if (false && pendingMultiRouterAssign) {
      const defaultRouterId = newSettings.default_router_id;
      if (defaultRouterId && defaultRouterId > 0) {
        // Auto-assign default router to customers with NULL router_id
        const result = db.prepare(
          "UPDATE customers SET router_id = ? WHERE router_id IS NULL AND (pppoe_username != '' OR hotspot_username != '' OR static_ip != '')"
        ).run(defaultRouterId);
        logger.info(`[Settings] Auto-assigned router ${defaultRouterId} to ${result.changes} customers with NULL router_id`);
      } else {
        // Jika tidak ada default router, cari router pertama yang aktif
        const router = db.prepare(`SELECT id FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')} ORDER BY id ASC LIMIT 1`).get();
        if (router) {
          const result = db.prepare(
            "UPDATE customers SET router_id = ? WHERE router_id IS NULL AND (pppoe_username != '' OR hotspot_username != '' OR static_ip != '')"
          ).run(router.id);
          logger.info(`[Settings] Auto-assigned router ${router.id} to ${result.changes} customers with NULL router_id`);
        }
      }
    }

    // Audit32: perubahan gateway/QRIS/bank wajib konfirmasi +
    // audit (nama kunci saja, nilai rahasia tidak dicatat).
    // Audit33 S6: secret gateway/webhook ikut wajib konfirmasi.
    const moneySettingKeys = ['default_gateway', 'qris_static_enabled', 'qris_static_payload',
      'qris_static_qr_url', 'donation_qris_enabled', 'donation_qris_payload', 'donation_qris_qr_url',
      'tripay_enabled', 'tripay_merchant_code', 'tripay_mode', 'midtrans_enabled', 'midtrans_mode',
      'xendit_enabled', 'duitku_enabled', 'duitku_merchant_code', 'duitku_mode',
      'bank_name', 'bank_account_number', 'bank_account_holder',
      'multi_router_mode', 'default_router_id',
      ...require('../services/moneyAudit35Service').SENSITIVE_SETTING_KEYS35];
    const changedMoneyKeys = [...new Set(moneySettingKeys)].filter(k =>
      newSettings[k] !== undefined &&
      require('../services/moneyAudit35Service').changedSensitiveSettings35(
        { [k]: newSettings[k] }, { [k]: getSetting(k, '') }).length > 0 ||
      (newSettings[k] !== undefined && !require('../services/moneyAudit35Service')
        .SENSITIVE_SETTING_KEYS35.includes(k) &&
        String(newSettings[k]) !== String(getSetting(k, ''))));
    if (changedMoneyKeys.length &&
        !['1', 'true', 'on', 'yes'].includes(String(req.body.confirm_money_settings || '').trim().toLowerCase())) {
      throw new Error('Perubahan pengaturan pembayaran (' + changedMoneyKeys.join(', ') +
        ') wajib konfirmasi: centang konfirmasi pengaturan pembayaran lalu simpan lagi. Pengaturan lama tidak diubah.');
    }
    const oldSettingsForLog = getSettings();
    const success = saveSettings(newSettings);
    if (success && pendingMultiRouterAssign) {
      const defaultRouterId = newSettings.default_router_id ||
        (db.prepare(`SELECT id FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')} ORDER BY id ASC LIMIT 1`).get() || {}).id;
      if (defaultRouterId && defaultRouterId > 0) {
        const result = db.prepare(
          "UPDATE customers SET router_id = ? WHERE router_id IS NULL AND (pppoe_username != '' OR hotspot_username != '' OR static_ip != '')"
        ).run(defaultRouterId);
        logger.info(`[Settings] Auto-assigned router ${defaultRouterId} to ${result.changes} customers (sesudah konfirmasi)`);
      }
    }
    if (success && changedMoneyKeys.length) {
      try { require('../services/auditTrailService').logAuditTrail({
        action: 'MONEY_SETTINGS_CHANGE', entity_type: 'settings', entity_id: 'payment',
        actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
        details: { changedKeys: changedMoneyKeys,
          changes: settingsChangesFull(oldSettingsForLog, newSettings, changedMoneyKeys) } }); } catch (_) {}
    }
    if (success) {
      logSettingsSecretChangeFull(req, 'settings',
        settingsChangesFull(oldSettingsForLog, newSettings, SECRET_SETTING_KEYS));
    }
    if (success) {
      // Ganti password/username admin mencabut sesi admin LAIN
      // (sidiknya beda di guard); sesi yang baru saja mengganti
      // dicap ulang agar tidak menendang dirinya sendiri (audit19).
      if (newSettings.admin_password !== undefined ||
          newSettings.admin_username !== undefined) {
        if (newSettings.admin_username !== undefined) {
          req.session.adminUser = String(newSettings.admin_username).trim();
        }
        stampSessionCredential(req.session, 'admin');
      }
      // Re-init services if needed
      if (newSettings.telegram_enabled !== undefined) {
        require('../services/telegramBot').initTelegram();
      }
      try { backupSvc.scheduleAutoBackup(); } catch (e) { logger.warn('[Backup] pasang ulang jadwal: ' + e.message); }
      // Mematikan ACS bawaan membatalkan task pending-nya saat itu
      // juga, agar tidak terkirim belakangan (audit putaran 21).
      let acsCancelNote = '';
      if (newSettings.use_builtin_acs === false) {
        try {
          const cancelled = require('../services/acsServerService').cancelPendingBuiltinTasks();
          if (cancelled) acsCancelNote = ` ${cancelled} task ACS bawaan pending dibatalkan.`;
        } catch (e) { logger.warn('[ACS] batalkan task saat bawaan mati gagal: ' + e.message); }
      }
      req.session._msg = { type: backupScheduleWarning ? 'warning' : 'success',
        text: 'Pengaturan berhasil disimpan.' + backupScheduleWarning + acsCancelNote +
          (droppedSettingKeys.length ? ' Field tak dikenal dibuang: ' + droppedSettingKeys.join(', ') + '.' : '') };
    } else {
      req.session._msg = { type: 'error', text: 'Gagal menyimpan pengaturan' };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/settings');
});

// ─── BACKUP & RECOVERY ──────────────────────────────────────────────────────
router.get('/backup', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), (req, res) => {
  const result = backupSvc.listBackups();
  res.render('admin/backup', {
    title: 'Backup & Pemulihan',
    company: company(),
    activePage: 'backup',
    msg: flashMsg(req),
    backups: result.backups || [],
    total: result.total || 0,
    databaseCount: result.databaseCount || 0,
    settingsCount: result.settingsCount || 0,
    totalSize: result.totalSize || 0,
    updateCount: result.updateCount || 0,
    updateSize: result.updateSize || 0,
    lastBackup: result.lastBackup || null,
    lastDatabaseBackup: result.lastDatabaseBackup || null,
    autoBackup: backupSvc.getAutoBackupStatus(),
    maintenance: (() => { try {
      return require('../services/moneyAudit34Service').maintenanceState(db);
    } catch (_) { return { active: false }; } })(),
    getSetting
  });
});

router.post('/backup/auto-enable', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const currentSchedule = String(getSetting('auto_backup_schedule', backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE) || '').trim();
    const schedule = (backupSvc.isValidCronSchedule(currentSchedule) && currentSchedule !== '0 2 * * *')
      ? currentSchedule : backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE;
    if (!saveSettings({ auto_backup_enabled: true, auto_backup_schedule: schedule })) {
      throw new Error('Gagal menyimpan pengaturan backup otomatis.');
    }
    const status = backupSvc.scheduleAutoBackup({ catchUp: false });
    // Langsung buat backup lokal agar status basi pulih sekarang juga;
    // Telegram tidak dipaksa — kiriman mengikuti jadwal normal bila aktif.
    const result = await backupSvc.backupAll();
    req.session._msg = result.success
      ? { type: 'success', text: `Backup otomatis aktif (${status.scheduleLabel}, ${status.timezone}). Backup lokal baru dibuat: ${result.fileName}. Telegram tidak dikirim pada langkah ini.` }
      : { type: 'warning', text: `Backup otomatis aktif (${status.scheduleLabel}, ${status.timezone}), tetapi backup lokal sekarang gagal: ${result.error || 'penyebab tidak diketahui'}` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mengaktifkan backup otomatis: ' + e.message };
  }
  res.redirect('/admin/backup');
});

router.get('/backup/download/:fileName', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), (req, res) => {
  try {
    const rawFileName = req.params.fileName;
    const fileName = path.basename(rawFileName);
    const backupDir = path.join(__dirname, '../backups');
    const filePath = path.join(backupDir, fileName);

    if (!backupSvc.classifyBackupFile(fileName) || !fs.existsSync(filePath) ||
        !fs.statSync(filePath).isFile()) {
      req.session._msg = { type: 'error', text: 'File backup tidak ditemukan atau bukan file backup terklasifikasi.' };
      return res.redirect('/admin/backup');
    }

    res.download(filePath, fileName, (err) => {
      if (err && !res.headersSent) {
        logger.error(`[Backup] Error downloading file ${fileName}:`, err);
        req.session._msg = { type: 'error', text: 'Gagal mendownload file backup.' };
        res.redirect('/admin/backup');
      }
    });
  } catch (e) {
    logger.error('[Backup] Download error:', e);
    req.session._msg = { type: 'error', text: 'Gagal mendownload backup: ' + e.message };
    res.redirect('/admin/backup');
  }
});

router.post('/backup/create', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { type } = req.body;
    let result;

    if (type === 'all') {
      result = await backupSvc.backupAll();
    } else if (type === 'database') {
      result = await backupSvc.backupDatabase();
    } else if (type === 'settings') {
      result = backupSvc.backupSettings();
    } else {
      req.session._msg = { type: 'error', text: 'Tipe backup tidak valid' };
      return res.redirect('/admin/backup');
    }

    if (result && result.success) {
      if (type !== 'all') { try { backupSvc.rotateLocalBackups({ protect: [result.fileName] }); } catch (_) {} }
      const fileNames = (type === 'all')
        ? `${result.database?.fileName} & ${result.settings?.fileName}`
        : result.fileName;
      req.session._msg = { type: 'success', text: `Backup berhasil dibuat: ${fileNames}` };
    } else {
      req.session._msg = { type: 'error', text: `Gagal backup: ${result?.error || 'Error tidak diketahui'}` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

// Ringkasan hasil restore settings: field yang benar-benar
// berubah + field yang tidak diambil dari backup (terlindungi/
// sensitif/tak dikenal), nama field saja tanpa nilai.
function restoreSettingsSummary(result) {
  const list = (keys) => {
    const arr = [...new Set(keys || [])];
    return arr.length > 60
      ? arr.slice(0, 60).join(', ') + `, dan ${arr.length - 60} lainnya`
      : arr.join(', ');
  };
  const changed = result.changedKeys || [];
  const dropped = [...(result.droppedProtectedKeys || []),
    ...(result.droppedSensitiveKeys || []), ...(result.droppedUnknownKeys || [])];
  return (changed.length ? ` Field berubah: ${list(changed)}.` : ' Tidak ada field yang berubah.') +
    (dropped.length ? ` Field terlindungi/sensitif/tak dikenal tidak diambil dari backup: ${list(dropped)}.` : '');
}

router.post('/backup/restore', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { fileName, type } = req.body;
    let result;

    if (type === 'database') {
      result = await backupSvc.restoreDatabase(fileName);
    } else if (type === 'settings') {
      result = backupSvc.restoreSettings(fileName);
    } else if (type === 'uploads') {
      result = backupSvc.restoreUploadsFromTar(fileName);
    } else {
      req.session._msg = { type: 'error', text: 'Tipe restore tidak valid' };
      return res.redirect('/admin/backup');
    }

    if (result && result.success) {
      const reloadInfo = type === 'uploads'
        ? ` ${result.restored || 0} file uploads dipulihkan; ${result.skippedProtected || 0} file payment/qris sengaja tidak ditimpa.`
        : (result.isPm2 ? ' Layanan aplikasi sedang dimuat ulang oleh PM2...' : ' Silakan restart aplikasi jika perlu.');
      req.session._msg = { type: 'success', text: `Restore berhasil dari: ${fileName}.${reloadInfo}` +
        (type === 'settings' ? restoreSettingsSummary(result) : '') };
    } else {
      req.session._msg = { type: 'error', text: `Gagal restore: ${result?.error || 'Error tidak diketahui'}` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

router.post('/backup/upload-restore', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), backupUpload.single('backupFile'), async (req, res) => {
  try {
    const file = req.file;
    if (!file || !file.buffer || !file.originalname) {
      throw new Error('File backup tidak ditemukan.');
    }

    const originalName = path.basename(file.originalname);
    const ext = path.extname(originalName).toLowerCase();
    const timestamp = Date.now();
    const backupDir = path.join(__dirname, '../backups');

    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    let result;
    let savedFileName = '';
    let savedPath = '';

    if (ext === '.enc') {
      // Arsip backup Telegram terenkripsi: server mendekripsi
      // dengan kunci yang sama (env/session_secret), database +
      // settings dikeluarkan ke daftar backup untuk dipulihkan
      // lewat tombol Restore, uploads dipulihkan, sesi WA tidak
      // dipulihkan otomatis.
      if (!backupSvc.isEncryptedBackupData(file.buffer)) {
        throw new Error('Isi file bukan arsip backup terenkripsi Gobes Net yang valid. Restore dibatalkan.');
      }
      savedFileName = `uploaded_backup_${timestamp}_${originalName}`;
      savedPath = path.join(backupDir, savedFileName);
      fs.writeFileSync(savedPath, file.buffer);
      result = await backupSvc.restoreEncryptedBackup(savedFileName);
    } else if (originalName.toLowerCase().endsWith('.tar.gz') ||
        originalName.toLowerCase().endsWith('.tgz') || ext === '.tar') {
      const isGzip = file.buffer[0] === 0x1f && file.buffer[1] === 0x8b;
      const isTar = file.buffer.length > 262 &&
        file.buffer.toString('ascii', 257, 262) === 'ustar';
      if ((originalName.toLowerCase().endsWith('.tar.gz') ||
           originalName.toLowerCase().endsWith('.tgz')) && !isGzip) {
        throw new Error('Isi file bukan arsip gzip yang valid. Restore dibatalkan.');
      }
      if (ext === '.tar' && !isTar) {
        throw new Error('Isi file bukan arsip tar yang valid. Restore dibatalkan.');
      }
      savedFileName = `uploaded_uploads_${timestamp}_${originalName}`;
      savedPath = path.join(backupDir, savedFileName);
      fs.writeFileSync(savedPath, file.buffer);
      // Hanya public/uploads yang dipulihkan dari tar; database,
      // settings, sesi WA, payment_proofs, dan qris tidak disentuh.
      result = backupSvc.restoreUploadsFromTar(savedFileName);
    } else if (ext === '.db' || ext === '.sqlite') {
      if (file.buffer.toString('utf8', 0, 16) !== 'SQLite format 3\0') {
        throw new Error('Isi file bukan database SQLite yang valid. Restore dibatalkan.');
      }
      savedFileName = `uploaded_db_${timestamp}_${originalName}`;
      savedPath = path.join(backupDir, savedFileName);
      fs.writeFileSync(savedPath, file.buffer);
      result = await backupSvc.restoreDatabase(savedFileName);
    } else if (ext === '.json') {
      // JSON diverifikasi sebelum file ditulis.
      let parsedSettings;
      try {
        parsedSettings = JSON.parse(file.buffer.toString('utf8'));
      } catch (jsonErr) {
        throw new Error('Format JSON file settings tidak valid: ' + jsonErr.message);
      }
      if (!parsedSettings || typeof parsedSettings !== 'object' || Array.isArray(parsedSettings)) {
        throw new Error('File settings harus objek JSON. Restore dibatalkan.');
      }
      savedFileName = `uploaded_settings_${timestamp}_${originalName}`;
      savedPath = path.join(backupDir, savedFileName);
      fs.writeFileSync(savedPath, file.buffer);
      result = backupSvc.restoreSettings(savedFileName);
    } else {
      throw new Error('Format file tidak didukung. Harap upload file .enc (backup Telegram terenkripsi), .db (database), .json (settings), atau .tar.gz (uploads).');
    }

    if (result && result.success) {
      // Arsip tar/enc unggahan hanya kendaraan restore, jangan
      // menumpuk disk; database/settings hasil dekripsi tetap
      // terdaftar dan dilindungi rotasi.
      if ((savedFileName.startsWith('uploaded_uploads_') ||
           savedFileName.startsWith('uploaded_backup_')) && savedPath) {
        try { fs.unlinkSync(savedPath); } catch (_) {}
        if (result.encryptedRestore) {
          try { backupSvc.rotateLocalBackups({ protect: [result.databaseFile, result.settingsFile].filter(Boolean) }); } catch (_) {}
        }
      } else {
        try { backupSvc.rotateLocalBackups({ protect: [savedFileName, result.preRestoreBackup].filter(Boolean) }); } catch (_) {}
      }
      const reloadInfo = result.isPm2 ? ' Layanan aplikasi sedang dimuat ulang oleh PM2.' : '';
      req.session._msg = {
        type: 'success',
        text: result.encryptedRestore
          ? `File backup "${originalName}" berhasil dibuka. ${result.message || ''}`
          : result.restored !== undefined
          ? `File backup "${originalName}" berhasil di-upload: ${result.restored} file uploads dipulihkan, ${result.skippedProtected || 0} file payment/qris sengaja tidak ditimpa. Database/settings tidak disentuh.`
          : `File backup "${originalName}" berhasil di-upload dan di-restore! Backup keselamatan sebelum restore telah dibuat (${result.preRestoreBackup || '-'}).${reloadInfo}` +
            (result.changedKeys ? restoreSettingsSummary(result) : '')
      };
    } else {
      if (savedPath) { try { fs.unlinkSync(savedPath); } catch (_) {} }
      req.session._msg = { type: 'error', text: `Gagal restore: ${result ? result.error : 'Error tidak diketahui'} File upload yang gagal tidak disimpan.` };
    }
  } catch (e) {
    logger.error('[Backup] Upload & restore error:', e);
    req.session._msg = { type: 'error', text: 'Gagal upload & restore: ' + e.message };
  }
  res.redirect('/admin/backup');
});

router.post('/backup/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const rawFileName = req.body.fileName;
    const fileName = path.basename(rawFileName || '');
    if (!fileName) throw new Error('Nama file backup tidak valid');

    const backupDir = path.join(__dirname, '../backups');
    const backupFilePath = path.join(backupDir, fileName);

    if (!backupSvc.classifyBackupFile(fileName) || !fs.existsSync(backupFilePath) || !fs.statSync(backupFilePath).isFile()) {
      req.session._msg = { type: 'error', text: 'File backup tidak ditemukan atau bukan file backup.' };
      return res.redirect('/admin/backup');
    }

    fs.unlinkSync(backupFilePath);
    logger.info(`[Backup] Backup deleted: ${fileName}`);
    req.session._msg = { type: 'success', text: `Backup berhasil dihapus: ${fileName}` };
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal menghapus: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

router.post('/backup/cleanup', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { retentionDays } = req.body;
    const result = backupSvc.cleanupOldBackups(parseInt(retentionDays) || 3);

    if (result.success) {
      req.session._msg = { type: 'success', text: `Cleanup selesai: ${result.deletedCount} backup lama dihapus` };
    } else {
      req.session._msg = { type: 'error', text: `Gagal cleanup: ${result.error}` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

// ─── INVENTORY / WAREHOUSE ──────────────────────────────────────────────────
router.get('/inventory', requireAdminSession, requireSidebarMenuAccess('inventory'), (req, res) => {
  const selectedCat = req.query.category_id ? Number(req.query.category_id) : null;
  const items = inventorySvc.getAllItems(req.query.q, selectedCat);
  const categories = inventorySvc.getAllCategories();
  const logs = inventorySvc.getInventoryLogs({
    limit: 150,
    search: req.query.log_q || '',
    type: req.query.log_type || null,
    itemId: req.query.log_item_id || null
  });
  const stats = inventorySvc.getInventoryStats();
  let techStockReportRows = [];
  let techStockPendingCount = 0;
  let techStockHoldingsByTech = [];
  let techStockTransferRows = [];
  try {
    techStockReportRows = techStockReports.listTechStockReports({
      status: req.query.report_status || '', limit: 150
    });
    techStockPendingCount = techStockReports.pendingTechStockReportCount();
    techStockHoldingsByTech = techStockHoldings.summaryByTechnician();
    techStockTransferRows = techStockTransfers.listTransfers({ limit: 100 });
  } catch (e) {
    logger.warn('[Inventory] laporan stok teknisi: ' + e.message);
  }

  let customers = [];
  try {
    customers = db.prepare('SELECT id, name, pppoe_username as pppoe_user, phone FROM customers ORDER BY name ASC').all() || [];
  } catch (e) {
    customers = [];
  }

  let technicians = [];
  try {
    technicians = db.prepare("SELECT id, name, phone FROM technicians WHERE LOWER(TRIM(COALESCE(is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t') ORDER BY name ASC").all() || []; // Audit45 #4
  } catch (e) {
    technicians = [];
  }

  res.render('admin/inventory', {
    title: 'Manajemen Inventaris & Stok Gudang',
    company: company(),
    activePage: 'inventory',
    msg: flashMsg(req),
    items,
    categories,
    logs,
    stats,
    customers,
    technicians,
    techStockReports: techStockReportRows,
    techStockPendingCount,
    techStockHoldingsByTech,
    techStockTransfers: techStockTransferRows,
    // v194: nilai stok + template + riwayat khusus admin utama;
    // kasir tidak melihat nilai/riwayat.
    isAdminUtama: Boolean(req.session?.isAdmin),
    stockValue: req.session?.isAdmin
      ? gudangV194.stockValue({ role: 'admin', name: 'Admin' }) : null,
    installTemplate: gudangV194.installTemplate(),
    changeHistory: req.session?.isAdmin
      ? gudangV194.listChangeHistory({ role: 'admin' }, { limit: 50 }) : [],
    query: req.query
  });
});

// JSON API Detail Barang untuk Modal & Kartu Stok
router.get('/api/inventory/item/:id', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    const detail = inventorySvc.getItemDetail(req.params.id);
    if (!detail) return res.status(404).json({ success: false, message: 'Barang tidak ditemukan' });
    res.json({ success: true, data: detail });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// JSON API List Serial Number Available untuk Dropdown Modal
router.get('/api/inventory/serials/:itemId', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    const serials = inventorySvc.getAvailableSerialNumbers(req.params.itemId);
    res.json({ success: true, data: serials });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Kategori: Tambah
router.post('/inventory/category/add', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.createCategory(req.body);
    req.session._msg = { type: 'success', text: 'Kategori barang berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menambah kategori: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=categories');
});

// Kategori: Edit
router.post('/inventory/category/edit/:id', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.updateCategory(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Kategori barang berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui kategori: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=categories');
});

// Kategori: Hapus
router.post('/inventory/category/delete/:id', requireAdminSession, (req, res) => {
  try {
    inventorySvc.deleteCategory(req.params.id);
    req.session._msg = { type: 'success', text: 'Kategori berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menghapus kategori: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=categories');
});

// Master Barang: Tambah
router.post('/inventory/item/add', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.createItem(req.body);
    req.session._msg = { type: 'success', text: 'Data barang baru berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menambah barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Master Barang: Edit
router.post('/inventory/item/edit/:id', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.updateItem(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data barang berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Master Barang: Hapus
router.post('/inventory/item/delete/:id', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    if (String(req.body?.reason || '').trim().length >= 3) {
      gudangV194.deleteItemAdmin(req.params.id, { ...req.body,
        actor: { role: 'admin',
          name: req.session.adminUser || 'Admin' } });
    } else {
      inventorySvc.deleteItem(req.params.id);
    }
    req.session._msg = { type: 'success', text: 'Data barang berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menghapus barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 1. Stok Masuk (IN)
router.post('/inventory/stock/add', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.addStock(req.body, actor);
    req.session._msg = { 
      type: 'success', 
      text: `Stok berhasil ditambahkan! Sisa stok tersedia saat ini: ${result.display || result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menambah stok: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 2. Pengeluaran Barang (OUT / ISSUE)
router.post('/inventory/stock/out', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.issueStock(req.body, actor);
    req.session._msg = { 
      type: 'success', 
      text: `Pengeluaran barang berhasil dicatat! (-${result.qtyDeducted}). Sisa stok di gudang: ${result.display || result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mengeluarkan barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 3. Penyesuaian Stok (STOCK OPNAME / ADJUST)
router.post('/inventory/stock/adjust', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.adjustStock(req.body, actor);
    const diffSign = result.diff > 0 ? '+' : '';
    req.session._msg = { 
      type: 'success', 
      text: result.message || `Penyesuaian stok berhasil! Selisih: ${diffSign}${result.diff}. Sisa stok fisik sekarang: ${result.display || result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal penyesuaian stok: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 4. Pengembalian Barang (RETURN / COPOTAN)
router.post('/inventory/stock/return', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.returnStock(req.body, actor);
    req.session._msg = { 
      type: 'success', 
      text: `Pengembalian barang berhasil dicatat! Sisa stok tersedia di gudang: ${result.display || result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mencatat pengembalian: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Edit/hapus baris stok: admin utama bebas kapan saja + alasan + riwayat.
router.post('/inventory/stock/:id/edit', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const result = gudangV194.updateStockBatch(req.params.id, { ...req.body,
      actor: { role: 'admin', name: req.session.adminUser || 'Admin' } });
    req.session._msg = { type: 'success',
      text: 'Stok diperbarui, sisa dihitung ulang: ' + (result.display || result.remaining_stock) };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal edit stok: ' + e.message };
  }
  res.redirect('/admin/inventory');
});
router.post('/inventory/stock/:id/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    gudangV194.deleteStockBatch(req.params.id, { ...req.body,
      actor: { role: 'admin', name: req.session.adminUser || 'Admin' } });
    req.session._msg = { type: 'success', text: 'Baris stok dihapus, sisa dihitung ulang.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus stok: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Verifikasi laporan stok teknisi: khusus admin utama. Menolak laporan
// pending mengembalikan stok dari alokasi asal tepat sekali (service).
router.post('/inventory/tech-stock-reports/:id/verify', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), (req, res) => {
  const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
  try {
    const result = techStockReports.verifyTechStockReport(req.params.id, {
      decision: req.body.decision,
      note: req.body.note || '',
      actor
    });
    const restoredText = result.status === 'rejected'
      ? ` Stok dikembalikan: ${(result.restored || []).length} alokasi` +
        ((result.unrestored || []).length ? `, ${(result.unrestored || []).length} perlu penyesuaian manual.` : '.')
      : '';
    req.session._msg = {
      type: 'success',
      text: `Laporan stok teknisi #${result.id} ${result.status === 'verified' ? 'diverifikasi' : 'ditolak'}.${restoredText}`
    };
    logAdminActivity(req, 'verify_tech_stock_report', 'inventory', actor,
      `Laporan #${result.id} ${result.status}; teknisi ${result.technician_name || result.technician_id || '-'}`);
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal verifikasi laporan stok: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=tech-stock');
});

// Serah terima stok bawaan per teknisi (admin utama): gudang <-> teknisi.
// Hanya memindahkan kepemilikan; total stok tidak berubah.
function adminTechHoldingTransfer(direction) {
  return (req, res) => {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    try {
      const input = {
        technicianId: req.body.technician_id,
        itemId: req.body.item_id,
        quantity: req.body.quantity,
        serialNumber: req.body.serial_number || '',
        note: req.body.note || '',
        actor
      };
      const result = direction === 'issue'
        ? techStockHoldings.issueToTechnician(input)
        : techStockHoldings.returnFromTechnician(input);
      req.session._msg = {
        type: 'success',
        text: direction === 'issue'
          ? `${result.quantity} ${result.unit} ${result.item_name} diserahkan ke ${result.technician_name}. Bawaan sekarang ${result.holding_quantity}, gudang ${result.gudang_available}.`
          : `${result.quantity} ${result.unit} ${result.item_name} kembali ke gudang dari ${result.technician_name}. Bawaan sekarang ${result.holding_quantity}, gudang ${result.gudang_available}.`
      };
      logAdminActivity(req, direction === 'issue' ? 'tech_stock_issue' : 'tech_stock_return',
        'inventory', actor,
        `${result.item_name} x${result.quantity} ${direction === 'issue' ? 'ke' : 'dari'} ${result.technician_name}`);
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal serah terima stok teknisi: ' + e.message };
    }
    res.redirect('/admin/inventory?tab=tech-holdings');
  };
}
router.post('/inventory/tech-holdings/issue', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), adminTechHoldingTransfer('issue'));
router.post('/inventory/tech-holdings/return', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), adminTechHoldingTransfer('return'));

// Batalkan serah terima antar teknisi yang masih pending (admin).
router.post('/inventory/tech-stock-transfers/:id/cancel', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), (req, res) => {
  const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
  try {
    const transfer = techStockTransfers.decideTransfer(req.params.id, {
      decision: 'cancelled', isAdmin: true, note: String(req.body.note || '').trim()
    });
    // Audit39 #2: pembatalan Admin juga memberi tahu pengirim
    // + penerima (payload aman sama jalur teknisi); retry
    // idempoten tidak notify ulang.
    if (!transfer.duplicate) {
      try {
        const itemsText = (transfer.items || [])
          .map(i => `${i.item_name || 'Barang'} x${i.quantity} ${i.unit || 'pcs'}`).join(', ');
        require('../services/adminNotifyService').notify({
          dedupeKey: `stock_transfer:${transfer.id}:cancelled`,
          type: 'stock_transfer', severity: 'info',
          title: '🚫 Serah terima stok dibatalkan',
          body: `${transfer.from_technician_name || 'Teknisi'} -> ${transfer.to_technician_name || 'Teknisi'}: ${itemsText}.` +
            (transfer.decision_note ? ` Catatan: ${transfer.decision_note}` : ''),
          speech: 'Serah terima stok dibatalkan.',
          payload: { stockTransferId: transfer.id,
            fromTechnicianId: transfer.from_technician_id,
            toTechnicianId: transfer.to_technician_id }
        });
      } catch (_) {}
    }
    req.session._msg = { type: 'success',
      text: `Serah terima #${transfer.id} dibatalkan; stok tetap bawaan ${transfer.from_technician_name || 'pengirim'}.` };
    logAdminActivity(req, 'cancel_tech_stock_transfer', 'inventory', actor,
      `Serah terima #${transfer.id} ${transfer.from_technician_name || ''} -> ${transfer.to_technician_name || ''} dibatalkan`);
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membatalkan serah terima: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=tech-holdings');
});

router.get('/audit-logs', requireAdminSession, requireSidebarMenuAccess('audit_logs'), restrictToAdmin, (req, res) => {
  const { page, pageSize, offset } = moneyPolicy.parsePageParams(req.query, { defaultPageSize: 50, maxPageSize: 200 });
  const filters = {
    action: req.query.action || null,
    entity_type: req.query.entity_type || null,
    limit: pageSize, offset
  };
  const totalFiltered=auditSvc.countAuditTrail?auditSvc.countAuditTrail(filters):0;
  const logs = auditSvc.getAuditTrail(filters);
  const stats = auditSvc.getAuditStats();

  res.render('admin/audit_logs', {
    title: 'Audit Trail / Log Aktivitas',
    company: company(),
    activePage: 'audit_logs',
    logs,
    stats,
    filters, page, pageSize, totalFiltered,
    totalPages: Math.max(1,Math.ceil(totalFiltered/pageSize)),
    meta: { ...moneyPolicy.paginationMeta(totalFiltered, logs.length),
      page, pageSize, totalPages: Math.max(1,Math.ceil(totalFiltered/pageSize)) }
  });
});

// ─── MONITORING ──────────────────────────────────────────────────────────────
router.get('/monitoring', requireAdminSession, requireSidebarMenuAccess('monitoring'), restrictToAdmin, async (req, res) => {
  const hostHealthStatus = monitoringSvc.getHealthStatus();
  const performanceSummary = monitoringSvc.getPerformanceSummary();
  const anomalyHealth = anomalyHealthSvc.getAnomalies();
  const healthChecks = anomalyHealthSvc.getHealthChecks(hostHealthStatus);
  // Badge besar wajib ikut anomali/cek kritis (backup basi, tiket kritis),
  // bukan hanya CPU/RAM/disk host.
  const healthStatus = anomalyHealthSvc.combineHealthStatus(
    hostHealthStatus, anomalyHealth.anomalies, healthChecks);
  const dependencies = await diagnosticsSvc.checkDependencies();
  const recentErrors = diagnosticsSvc.getRecentErrors(10);
  const settings = settingsForRender(getSettings()); // secret tidak dikirim ke view

  res.render('admin/monitoring', {
      title: 'Monitoring Sistem',
      company: company(),
      activePage: 'monitoring',
      healthStatus,
      performanceSummary,
      anomalies: anomalyHealth.anomalies,
      backupHealth: anomalyHealth.backup,
      healthChecks,
      dependencies,
      recentErrors,
      settings // Pass settings to view
    });
});

router.get('/api/health', requireAdmin, (req, res) => {
  const healthStatus = monitoringSvc.getHealthStatus();
  res.json(healthStatus);
});

router.post('/api/self-heal/run', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const selfHealingSvc = require('../services/selfHealingService');
    const result = await selfHealingSvc.autoRepair((typeof req.session?.adminUser === 'string' ? req.session.adminUser : req.session?.adminUser?.name) || 'Web Admin');
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/self-heal/diagnose', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const selfHealingSvc = require('../services/selfHealingService');
    const result = await selfHealingSvc.diagnose();
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── AI SECURITY WATCHDOG API ─────────────────────────────────────────────
router.get('/api/security/status', requireAdminSession, async (req, res) => {
  try {
    const detailed = await securityWatchdog.getDetailedSecurityStatus();
    res.json({
      success: true,
      data: {
        ...detailed,
        activeBlockedIps: detailed.appBlockedIps || []
      }
    });
  } catch (err) {
    // Audit36 #1: status tidak terbaca jujur partial/unknown,
    // bukan sukses kosong yang terlihat aman.
    res.status(503).json({ success: false, partial: true,
      message: 'Status keamanan belum terbaca: ' + err.message,
      data: { status: 'unknown', partial: true, complete: false,
        appBlockedIps: [], mikrotikBlockedIps: [], mikrotikBlockedMacs: [] } });
  }
});

router.post('/api/security/unblock', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const target = String(req.body.target || req.body.ip || '').trim();
    // Audit44 integrasi: routerId '1abc'/true tidak terpotong
    // jadi router 1 (salah router = blokir dibuka di tempat lain).
    const routerIdRaw44 = req.body.routerId;
    const routerId = (routerIdRaw44 === undefined ||
      routerIdRaw44 === null || String(routerIdRaw44).trim() === '')
      ? null
      : require('../utils/moneyStatus').strictPositiveId44(routerIdRaw44);
    if (routerIdRaw44 !== undefined && routerIdRaw44 !== null &&
        String(routerIdRaw44).trim() !== '' && routerId === null) {
      return res.status(400).json({ success: false,
        message: 'Router tujuan tidak sah; blokir tidak dibuka.' });
    }
    if (!target) return res.status(400).json({ success: false, message: 'IP atau MAC diperlukan' });

    const mtRes = await securityWatchdog.unblockMikrotikTarget({ target, routerId });
    if (mtRes && mtRes.success) {
      return res.json({ success: true, found: Boolean(mtRes.found),
        message: mtRes.message || 'Blokir berhasil dibuka di MikroTik & Portal',
        details: mtRes.unblockedDetails || [] });
    }
    // MikroTik gagal/tertahan: jangan mengaku berhasil hanya
    // karena blokir portal aplikasi ikut terbuka (parsial).
    res.status(503).json({ success: false, partial: Boolean(mtRes && mtRes.partial),
      held: Boolean(mtRes && mtRes.held),
      message: (mtRes && mtRes.message) || 'Buka blokir gagal di MikroTik; belum terbuka penuh.',
      details: (mtRes && mtRes.unblockedDetails) || [],
      failedRouters: (mtRes && mtRes.failedRouters) || [] });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal membuka blokir: ' + err.message });
  }
});

router.post('/api/security/test-alert', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const testIp = req.body.ip || '192.168.1.99';
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'admin', ip: testIp, success: false });
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'root', ip: testIp, success: false });
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'user', ip: testIp, success: false });
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'administrator', ip: testIp, success: false });
    const result = await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'support', ip: testIp, success: false });
    res.json({ success: true, message: 'Simulasi brute-force berhasil dikirim ke Soundbox dan sistem peringatan', result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/metrics', requireAdmin, (req, res) => {
  const metrics = monitoringSvc.getAllMetrics();
  res.json(metrics);
});

router.get('/api/metrics/history', requireAdmin, (req, res) => {
  const limit = parseInt(req.query.limit) || 10;
  const history = monitoringSvc.getMetricsHistory(limit);
  res.json(history);
});

// ─── GENIEACS SETTINGS API ──────────────────────────────────────────────────
router.post('/api/genieacs/settings', requireAdmin, async (req, res) => {
  try {
    const { genieacs_timeout, genieacs_rxpower_threshold, genieacs_monitoring_interval, genieacs_monitoring_enabled } = req.body;
    
    // Validate input
    if (genieacs_timeout < 5000 || genieacs_timeout > 120000) {
      return res.json({ success: false, message: 'Timeout harus antara 5000-120000 ms' });
    }
    if (genieacs_rxpower_threshold < -40 || genieacs_rxpower_threshold > -15) {
      return res.json({ success: false, message: 'RX Power threshold harus antara -40 sampai -15 dBm' });
    }
    if (genieacs_monitoring_interval < 1 || genieacs_monitoring_interval > 24) {
      return res.json({ success: false, message: 'Monitoring interval harus antara 1-24 jam' });
    }

    // Update settings
    const currentSettings = getSettings();
    currentSettings.genieacs_timeout = parseInt(genieacs_timeout);
    currentSettings.genieacs_rxpower_threshold = parseFloat(genieacs_rxpower_threshold);
    currentSettings.genieacs_monitoring_interval = parseInt(genieacs_monitoring_interval);
    currentSettings.genieacs_monitoring_enabled = Boolean(genieacs_monitoring_enabled);

    // Save to file
    const fs = require('fs');
    const path = require('path');
    const settingsPath = path.join(__dirname, '../settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2), 'utf8');

    // Log audit
    try {
      if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
        auditSvc.logAuditTrail({
          action: 'UPDATE',
          entity_type: 'genieacs_settings',
          entity_id: 'settings.json',
          actor_type: req.session.isAdmin ? 'admin' : 'cashier',
          actor_id: req.session.adminUser || req.session.cashierUsername || 'admin',
          actor_name: req.session.adminUser || req.session.cashierName || 'Admin',
          details: {
            timeout: genieacs_timeout,
            rxpower_threshold: genieacs_rxpower_threshold,
            monitoring_interval: genieacs_monitoring_interval,
            monitoring_enabled: genieacs_monitoring_enabled
          },
          ip_address: req.ip || req.connection.remoteAddress,
          user_agent: req.headers['user-agent']
        });
      } else {
        logger.warn('[API] auditSvc.logAuditTrail is not available');
      }
    } catch (auditError) {
      logger.error('[API] Error logging audit trail:', auditError);
    }

    res.json({ 
      success: true, 
      message: 'Pengaturan ACS berhasil disimpan. Restart aplikasi untuk menerapkan perubahan timeout.' 
    });
  } catch (error) {
    logger.error('[API] Error saving GenieACS settings:', error);
    res.json({ success: false, message: 'Error: ' + error.message });
  }
});

router.get('/api/genieacs/test', requireAdmin, async (req, res) => {
  try {
    // Uji SEMUA sumber ACS terkonfigurasi (bawaan/eksternal/tambahan),
    // sama seperti dashboard & NOC. Dulu hanya genieacs_url yang dicek:
    // bila ACS nyata terdaftar sebagai server tambahan, tes ini bilang
    // "belum dikonfigurasi" padahal 227 modem online.
    const result = await customerDevice.listAllDevices(999999);
    if (!result.ok) {
      return res.json({ success: false, message: result.message || 'ACS belum terbaca', deviceCount: 0 });
    }
    res.json({
      success: true,
      message: 'Koneksi ke ACS berhasil!' +
        (result.partial ? ` (sebagian sumber tidak terjangkau: ${(result.failedServers || []).join(', ')})` : ''),
      deviceCount: result.devices.length,
      partial: !!result.partial,
      failedServers: result.failedServers || []
    });
  } catch (error) {
    logger.error('[API] Error testing ACS connection:', error);
    res.json({ success: false, message: 'Koneksi gagal: ' + error.message });
  }
});

// ─── API ROUTES (existing) ──────────────────────────────────────────────────
router.get('/api/stats', requireAdmin, async (req, res) => {
  // Dashboard ONU: utamakan ACS. Bila ACS gagal/kosong (mis. Default ACS
  // 404), pakai data OLT asli. Bila dua-duanya belum terbaca, jawab
  // total:null + error jujur — JANGAN 0, karena 0 terbaca seolah memang
  // tidak ada ONU padahal sumbernya yang gagal.
  let acsError = null;
  let acsHealth = null;
  let acsSnap = null;
  // RX + alert ACS selalu dari snapshot bersama yang sama dengan
  // NOC (dashboardSnapshotService.getAcsSnapshot), di jalur mana
  // pun kartu total/online berasal. Jalur fallback tidak menghitung
  // RX sendiri lagi: definisinya dulu beda (semua umur inform,
  // kritis ikut lemah, onus_weak OLT) sehingga Dashboard != NOC.
  const acsRxFields = () => ({
    warning: acsSnap ? acsSnap.warning : null,
    weak: acsSnap ? acsSnap.weak : null,
    critical: acsSnap ? acsSnap.critical : null,
    staleWeak: acsSnap ? acsSnap.staleWeak : null,
    staleCritical: acsSnap ? acsSnap.staleCritical : null,
    losCount: acsSnap ? acsSnap.losCount : null,
    losFresh: acsSnap ? acsSnap.losFresh : null,
    losStale: acsSnap ? acsSnap.losStale : null,
    rxKnown: acsSnap ? acsSnap.rxKnown : null,
    rxUnknown: acsSnap ? acsSnap.rxUnknown : null,
    rxTotal: acsSnap ? acsSnap.total : null,
    weakThresholdDbm: acsSnap ? acsSnap.weakThresholdDbm : -25,
    criticalThresholdDbm: acsSnap ? acsSnap.criticalThresholdDbm : -27,
    acsAlerts: acsSnap ? acsSnap.alerts : [],
    acsHealth
  });
  const cleanLabel = (v) => {
    const t = String(v ?? '').trim();
    return /^(?:-|n\/a|null|undefined)$/i.test(t) ? '' : t;
  };
  const shapeOffline = (x) => ({
    // Nama wajib manusiawi: pelanggan/AP/secret, atau jujur
    // "Belum cocok akun PPPoE" — bukan N/A, kosong, atau serial mentah.
    name: cleanLabel(x.displayLabel || x.label) || cleanLabel(x.customerName) ||
      cleanLabel(x.secretName) || 'Belum cocok akun PPPoE',
    serialNumber: cleanLabel(x.serial || x.serialNumber) || '-',
    detail: x.detail || (x.offlineMinutes !== null && x.offlineMinutes !== undefined
      ? `Offline ${x.offlineMinutes} menit` : null),
    lastInform: x.lastInform || null,
    matched: x.matched === true,
    category: x.category || null,
    customerName: cleanLabel(x.customerName) || null,
    secretName: cleanLabel(x.secretName) || null
  });
  // Sumber pertama harus sama persis dengan NOC/Monitoring. Dulu Dashboard
  // memakai jalur customerDevice sendiri; bila jalur itu 404/timeout dan
  // fallback OLT dingin melewati batas tunggu, kartu tampil belum terbaca
  // padahal NOC membaca 227 ONT dari ACS yang sama.
  try {
    acsSnap = await require('../services/dashboardSnapshotService')
      .getAcsSnapshot();
    const nocAcs = acsSnap;
    if (nocAcs) {
      const { longestOffline, alerts, ...summary } = nocAcs;
      acsHealth = summary;
    }
    // Total > 0 tampil juga saat ACS terputus tetapi data terakhir
    // retained (available:false + stale): banner acs-offline +
    // acs-stale menyebutnya, bukan jatuh ke fallback tanpa label.
    if (nocAcs && Number(nocAcs.total) > 0) {
      let oltTotal = null, oltCachedAt = null, oltStale = false;
      let oltCompareStatus = 'unread', oltCompareErrors = 0;
      try {
        const olt = await Promise.race([
          oltSvc.getAllOltsStats(true),
          new Promise((resolve) => setTimeout(() => resolve(null), 1500))
        ]);
        if (olt && Number.isFinite(Number(olt.onus_total)) && olt.onus_total !== null) {
          oltTotal = Number(olt.onus_total);
          oltCachedAt = olt.cached_at || null;
          oltStale = Boolean(olt.stale);
          oltCompareErrors = Array.isArray(olt.errors) ? olt.errors.length : 0;
          oltCompareStatus = (olt.error || oltCompareErrors > 0) ? 'partial' : 'ok';
        }
      } catch (_) {}
      const total = Number(nocAcs.total) || 0;
      const online = Number(nocAcs.online) || 0;
      return res.json({
        ok: true, source: 'ACS',
        sourceDetail: 'ACS yang sama dengan NOC/Monitoring',
        total, online, offline: Math.max(0, total - online),
        // warning = lemah segar + kritis segar (RX <=-25) dari
        // snapshot yang sama dengan alert rx-weak/rx-critical NOC.
        ...acsRxFields(),
        acsTotal: total, oltTotal,
        acsPartial: Boolean(nocAcs.partial),
        acsFailedServers: nocAcs.failedServers || [],
        oltCachedAt, oltStale, oltCompareStatus, oltCompareErrors,
        oltCacheAgeMs: oltCachedAt ? Math.max(0, Date.now() - new Date(oltCachedAt).getTime()) : null,
        stale: Boolean(nocAcs.stale),
        ageMs: nocAcs.ageMs ?? null,
        cached_at: nocAcs.lastSuccessAt || nocAcs.lastUpdated || null,
        offlineDevices: (Array.isArray(nocAcs.longestOffline) ? nocAcs.longestOffline : [])
          .slice(0, 5).map(shapeOffline),
        lastUpdate: getNowLocalISO()
      });
    }
    if (nocAcs && nocAcs.configured && !nocAcs.available && !nocAcs.pending) {
      acsError = 'ACS NOC belum terhubung';
    }
  } catch (e) {
    acsError = e.message;
  }
  try {
    const result = await customerDevice.listAllDevices(999999);
    if (!result.ok) {
      acsError = result.message || 'ACS belum terbaca';
    } else if (result.devices.length > 0) {
      const mikrotikService = require('../services/mikrotikService');
      const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap().catch(() => new Map());
      let online = 0, offline = 0;
      // RX tidak dihitung di jalur ini (definisinya dulu beda dari
      // NOC); kartu RX memakai snapshot ACS bersama via acsRxFields.
      const offlineDevices = [];
      result.devices.forEach(d => {
        const rawUser = customerDevice.extractPppoeUser(d);
        const pppoeUser = String(rawUser || '').trim();
        const isPppoeActive = pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-' && activeSessionsMap.has(pppoeUser.toLowerCase());
        const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id, isPppoeActive) || {};
        if (String(mapped.status || 'offline').toLowerCase() === 'online') online++;
        else {
          offline++;
          offlineDevices.push({
            label: cleanLabel(Array.isArray(d._tags) && d._tags[0]),
            tags: Array.isArray(d._tags) ? d._tags.map(cleanLabel).filter(Boolean) : [],
            pppoeUsername: cleanLabel(pppoeUser),
            serial: cleanLabel(mapped.serialNumber),
            lastInform: d._lastInform || null
          });
        }
      });
      offlineDevices.sort((a, b) => String(b.lastInform || '').localeCompare(String(a.lastInform || '')));
      // Pembanding total OLT (cache hangat = seketika; dingin = dibiarkan
      // menghangat di latar, dashboard tidak ditahan walk SNMP penuh).
      // Selisih OLT vs ACS wajar: OLT menghitung semua ONU di PON, ACS
      // hanya modem yang sudah inform TR-069.
      let oltTotal = null, oltCachedAt = null, oltStale = false;
      let oltCompareStatus = 'unread'; // ok | partial | unread
      let oltCompareErrors = 0;
      try {
        const olt = await Promise.race([
          oltSvc.getAllOltsStats(true),
          new Promise((resolve) => setTimeout(() => resolve(null), 2500))
        ]);
        if (olt && olt.onus_total !== null && olt.onus_total !== undefined
            && Number.isFinite(Number(olt.onus_total))) {
          oltTotal = Number(olt.onus_total);
          oltCachedAt = olt.cached_at || null;
          oltStale = Boolean(olt.stale);
          oltCompareErrors = Array.isArray(olt.errors) ? olt.errors.length : 0;
          oltCompareStatus = (olt.error || oltCompareErrors > 0) ? 'partial' : 'ok';
        }
      } catch (_) {}
      return res.json({
        ok: true, source: 'ACS',
        total: result.devices.length, online, offline,
        ...acsRxFields(),
        acsTotal: result.devices.length, oltTotal,
        acsPartial: !!result.partial, acsFailedServers: result.failedServers || [],
        oltCachedAt, oltStale, oltCompareStatus, oltCompareErrors,
        oltCacheAgeMs: oltCachedAt ? Math.max(0, Date.now() - new Date(oltCachedAt).getTime()) : null,
        stale: Boolean(acsSnap && acsSnap.stale),
        ageMs: acsSnap ? acsSnap.ageMs : null,
        offlineDevices: (() => {
          try {
            const nocService = require('../services/nocService');
            return nocService.enrichOntAlerts(offlineDevices.slice(0, 5)).map(shapeOffline);
          } catch (_) { return offlineDevices.slice(0, 5).map(shapeOffline); }
        })(),
        lastUpdate: getNowLocalISO()
      });
    } else {
      acsError = 'ACS tidak mengembalikan perangkat';
    }
  } catch (e) {
    acsError = e.message;
  }

  try {
    const olt = await Promise.race([
      oltSvc.getAllOltsStats(true),
      new Promise((resolve) => setTimeout(() => resolve(null), 8000))
    ]);
    if (olt && Number(olt.onus_total) > 0) {
      const offlineRaw = (Array.isArray(olt.onus) ? olt.onus : [])
        .filter((o) => o && o.online === false)
        .slice(0, 5)
        .map((o) => ({
          label: cleanLabel(o.customer_name) || cleanLabel(o.name),
          customerName: cleanLabel(o.customer_name),
          pppoeUsername: cleanLabel(o.pppoe_username || o.secret_name),
          tags: [cleanLabel(o.name)].filter(Boolean),
          serial: cleanLabel(o.sn || o.mac),
          macAddress: cleanLabel(o.mac),
          detail: 'PON ' + (o.pon_port ?? '-') + ' ONU ' + (o.onu_id ?? '-') +
            (o.offline_reason ? ' · ' + o.offline_reason : ''),
          lastInform: null
        }));
      let offlineDevices;
      try {
        const nocService = require('../services/nocService');
        offlineDevices = nocService.enrichOntAlerts(offlineRaw).map((x, i) => ({
          ...shapeOffline(x), detail: offlineRaw[i].detail
        }));
      } catch (_) { offlineDevices = offlineRaw.map(shapeOffline); }
      const _onus = Array.isArray(olt.onus) ? olt.onus : [];
      const _rxKnown = _onus.filter(o => {
        const n = Number(o && (o.rx_dbm !== undefined && o.rx_dbm !== null ? o.rx_dbm : parseFloat(o.rx)));
        return Number.isFinite(n) && n > -50 && n < 0;
      }).length;
      const _los = _onus.filter(o => /los/i.test(String((o && (o.offline_reason || o.status_raw || o.rx)) || ''))).length;
      return res.json({
        ok: true, source: 'OLT',
        total: Number(olt.onus_total) || 0,
        online: Number(olt.onus_online) || 0,
        offline: Number(olt.onus_offline) || 0,
        // Kartu RX tetap snapshot ACS/NOC; angka OLT (onus_weak =
        // semua RX <=-25 tanpa kesegaran inform) hanya info
        // pembanding berlabel sendiri, tidak dicampur ke kartu.
        ...acsRxFields(),
        oltWeak: (olt.onus_weak === null || olt.onus_weak === undefined) ? null : Number(olt.onus_weak),
        oltRxKnown: _onus.length ? _rxKnown : null,
        oltLosCount: _los,
        acsTotal: acsSnap ? acsSnap.total : null,
        oltTotal: Number(olt.onus_total) || 0,
        offlineDevices,
        cached_at: olt.cached_at || null,
        cache_age_ms: olt.cache_age_ms ?? null,
        ageMs: olt.cache_age_ms ?? null,
        stale: Boolean(olt.stale) || Boolean(acsSnap && acsSnap.stale),
        oltErrors: Array.isArray(olt.errors) ? olt.errors : [],
        acsError,
        lastUpdate: getNowLocalISO()
      });
    }
    if (olt && olt.error) acsError = (acsError ? acsError + '; ' : '') + 'OLT: ' + olt.error;
  } catch (e) {
    acsError = (acsError ? acsError + '; ' : '') + 'OLT: ' + e.message;
  }

  return res.status(502).json({
    ok: false, source: null,
    total: null, online: null, offline: null,
    ...acsRxFields(),
    error: 'Data ONU belum terbaca dari ACS maupun OLT' + (acsError ? ' (' + acsError + ')' : ''),
    lastUpdate: getNowLocalISO()
  });
});

router.get('/api/devices', requireAdmin, async (req, res) => {
  try {
    const { search, status, limit = 999999, offset = 0 } = req.query;
    const result = await customerDevice.listAllDevices(999999);
    if (!result.ok || !Array.isArray(result.devices) || result.devices.length === 0) {
      // Fallback monitoring: ACS belum terbaca/kosong -> tampilkan ONU
      // asli dari OLT (baca saja), jangan tabel kosong/error padahal
      // data OLT ada. Kartu ringkasan tetap milik /api/stats.
      try {
        const olt = await Promise.race([
          oltSvc.getAllOltsStats(true),
          new Promise((resolve) => setTimeout(() => resolve(null), 15000))
        ]);
        const onus = olt && Array.isArray(olt.onus) ? olt.onus : [];
        if (onus.length > 0) {
          let devices = onus.map((o) => ({
            id: 'olt:' + (o.olt_id ?? '-') + ':' + (o.index ?? o.id ?? '-'),
            tags: [o.customer_name || o.name || o.sn || o.mac || '-'],
            serialNumber: String(o.sn || o.mac || '-'),
            lastInform: null, lastInformLabel: '-', lastInformAgo: '-',
            lastSync: olt.cached_at || '', lastSyncLabel: '-', lastSyncAgo: '-',
            syncInProgress: false, syncPendingCount: 0,
            syncStatusLabel: olt.stale ? 'OLT (cache)' : 'OLT',
            status: o.online === true || String(o.status || '').toLowerCase() === 'online' ? 'online' : 'offline',
            pppoeIP: '-', pppoeUsername: String(o.customer_name || '-'),
            rxPower: String(o.rx || '-'), uptime: String(o.uptime || '-'),
            model: String(o.olt_name || 'OLT'), softwareVersion: '-',
            userConnected: '-', ssid: '-',
            acs_server_id: 'olt', acs_server_name: 'OLT',
            source: 'OLT', olt_id: o.olt_id ?? null, olt_name: o.olt_name || null,
            pon_port: o.pon_port ?? null, onu_id: o.onu_id ?? null,
            offline_reason: o.offline_reason || null
          }));
          if (search) {
            const q = String(search).toLowerCase();
            devices = devices.filter((d) => JSON.stringify(d).toLowerCase().includes(q));
          }
          if (status && status !== 'all') devices = devices.filter((d) => d.status === status);
          const total = devices.length;
          const paginated = devices.slice(parseInt(offset), parseInt(offset) + parseInt(limit));
          return res.json({
            devices: paginated, total, limit: parseInt(limit), offset: parseInt(offset),
            source: 'OLT', cached_at: olt.cached_at || null,
            cache_age_ms: olt.cache_age_ms ?? null, stale: Boolean(olt.stale),
            acsError: result.ok ? 'ACS tidak mengembalikan perangkat' : (result.message || 'ACS belum terbaca')
          });
        }
      } catch (_) { /* jatuh ke error ACS di bawah */ }
      if (!result.ok) return res.json({ error: result.message });
      return res.json({ devices: [], total: 0, limit: parseInt(limit), offset: parseInt(offset), source: 'ACS' });
    }
    const mikrotikService = require('../services/mikrotikService');
    const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap().catch(() => new Map());

    let devices = result.devices.map(d => {
      const rawUser = customerDevice.extractPppoeUser(d);
      const pppoeUser = String(rawUser || '').trim();
      const isPppoeActive = pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-' && activeSessionsMap.has(pppoeUser.toLowerCase());
      const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id, isPppoeActive) || {};
      const tagsArr = Array.isArray(d._tags) ? d._tags.filter(Boolean).map(String) : [];
      return {
        id: String(d._id || ''),
        tags: tagsArr,
        serialNumber: String(mapped.serialNumber || '-'),
        lastInform: d._lastInform,
        lastInformLabel: String(mapped.lastInform || '-'),
        lastInformAgo: String(mapped.lastInformAgo || '-'),
        lastSync: d._updatedAt || mapped.lastSyncRaw || d._lastInform || '',
        lastSyncLabel: String(mapped.lastSync || '-'),
        lastSyncAgo: String(mapped.lastSyncAgo || '-'),
        syncInProgress: !!mapped.syncInProgress,
        syncPendingCount: Number(mapped.syncPendingCount || 0),
        syncStatusLabel: String(mapped.syncStatusLabel || 'Idle'),
        status: String(mapped.status || 'unknown').toLowerCase(),
        pppoeIP: String(mapped.pppoeIP || '-'),
        pppoeUsername: String(mapped.pppoeUsername || '-'),
        rxPower: String(mapped.rxPower || '-'),
        uptime: String(mapped.uptime || '-'),
        model: String(mapped.model || '-'),
        softwareVersion: String(mapped.softwareVersion || '-'),
        userConnected: mapped.totalAssociations ?? '-',
        ssid: String(mapped.ssid || '-'),
        acs_server_id: d._acs_server_id || 'legacy',
        acs_server_name: d._acs_server_name || 'Default ACS'
      };
    });
    if (search) { 
      const s = search.toLowerCase();
      const billingCustomers = customerSvc.getAllCustomers(s);
      const matchingTags = new Set(billingCustomers.map(c => c.genieacs_tag?.toLowerCase()).filter(Boolean));
      const matchingPppoes = new Set(billingCustomers.map(c => c.pppoe_username?.toLowerCase()).filter(Boolean));

      devices = devices.filter(d => 
        String(d.id || '').toLowerCase().includes(s) ||
        (Array.isArray(d.tags) && d.tags.some(t => String(t || '').toLowerCase().includes(s) || matchingTags.has(String(t || '').toLowerCase()))) || 
        String(d.serialNumber || '').toLowerCase().includes(s) || 
        String(d.pppoeIP || '').toLowerCase().includes(s) ||
        (String(d.pppoeUsername || '') !== 'N/A' && String(d.pppoeUsername || '').toLowerCase().includes(s)) ||
        matchingPppoes.has(String(d.pppoeUsername || '').toLowerCase())
      ); 
    }
    if (status && status !== 'all') devices = devices.filter(d => d.status === status);
    const total = devices.length;
    const paginated = devices.slice(parseInt(offset), parseInt(offset) + parseInt(limit));
    res.json({ devices: paginated, total, limit: parseInt(limit), offset: parseInt(offset) });
  } catch (e) {
    res.status(500).json({ error: 'Failed to get devices', detail: e.message });
  }
});

router.get('/api/device/:tag', requireAdmin, async (req, res) => {
  try {
    const data = await customerDevice.getCustomerDeviceData(req.params.tag);
    if (!data || data.status === 'Tidak ditemukan') return res.status(404).json({ error: 'Device not found' });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Failed to get device details' });
  }
});

router.post('/api/device/:tag/ssid', requireAdmin, express.json(), async (req, res) => {
  const ssid = String(req.body.ssid || '').trim();
  if (!ssid) return res.status(400).json({ error: 'SSID required' });
  const result = await customerDevice.updateSSID(req.params.tag, ssid);
  const ok = result.ok === true;
  if (ok || result.partial) {
    try {
      const tag = req.params.tag;
      const cust = customerSvc.findCustomerByAny(tag);
      if (cust && cust.phone) {
        const now = getNowLocal();
        const msg = `📶 *PERUBAHAN SSID WIFI*\n\n` +
          `👤 *Pelanggan:* ${cust.name}\n` +
          `🕒 *Waktu:* ${now}\n\n` +
          `SSID WiFi Anda sudah diperbarui menjadi:\n` +
          `📡 *${ssid}*\n\n` +
          `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
          (result.ssid5g ? `Nama WiFi 5GHz: *${result.ssid5g}*\n` : '') +
          `⚠️ Jangan bagikan info ini ke orang lain.` +
          customerDevice.wifiPartialNote(result);
        await trySendWhatsapp(cust.phone, msg, { category: 'notification', dedupeKey: customerDevice.wifiChangeDedupeKey('ssid', cust.id, ssid, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
      }
    } catch (e) { logger.error('[Admin] Gagal kirim notif SSID via WA: ' + (e.message || e)); }
  }
  res.json({ success: ok, partial: result.partial === true, ssid5g: result.ssid5g, appliedBands: result.appliedBands, failedBands: result.failedBands, message: result.message });
});

router.post('/api/device/:tag/password', requireAdmin, express.json(), async (req, res) => {
  // Audit 29 #7: kanonis dulu, baru validasi/modem/WA.
  const password = customerDevice.normalizeWifiPassword(req.body.password);
  if (password.length < 8 || password.length > 63) return res.status(400).json({ error: 'Password wajib 8-63 karakter (spasi di awal/akhir tidak dihitung)' });
  const result = await customerDevice.updatePassword(req.params.tag, password);
  const ok = result.ok === true;
  if (ok || result.partial) {
    try {
      const tag = req.params.tag;
      const cust = customerSvc.findCustomerByAny(tag);
      if (cust && cust.phone) {
        const now = getNowLocal();
        const msg = `🔑 *PERUBAHAN PASSWORD WIFI*\n\n` +
          `👤 *Pelanggan:* ${cust.name}\n` +
          `🕒 *Waktu:* ${now}\n\n` +
          `Password WiFi Anda sudah diperbarui menjadi:\n` +
          `🔐 *${password}*\n\n` +
          `Silakan gunakan password baru untuk terhubung.\n` +
          `⚠️ Jangan bagikan password ini ke orang lain.` +
          customerDevice.wifiPartialNote(result);
        await trySendWhatsapp(cust.phone, msg, { category: 'alert', dedupeKey: customerDevice.wifiChangeDedupeKey('password', cust.id, password, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
      }
    } catch (e) { logger.error('[Admin] Gagal kirim notif Password via WA: ' + (e.message || e)); }
  }
  res.json({ success: ok, partial: result.partial === true, appliedBands: result.appliedBands, failedBands: result.failedBands, message: result.message });
});

router.post('/api/device/:tag/reboot', requireAdmin, async (req, res) => {
  const result = await customerDevice.requestReboot(req.params.tag);
  res.json(result);
});

router.post('/api/bulk/ssid', requireAdmin, express.json(), async (req, res) => {
  const { tags } = req.body;
  const ssid = customerDevice.normalizeWifiSsid(req.body.ssid);
  if (!Array.isArray(tags) || !ssid) return res.status(400).json({ error: 'Tags and SSID required' });
  const results = [];
  for (const tag of tags) {
    try {
      const result = await customerDevice.updateSSID(tag, ssid);
      const success = result.ok === true;
      results.push({ tag, success, partial: result.partial === true, ssid5g: result.ssid5g, appliedBands: result.appliedBands, failedBands: result.failedBands, message: result.message });
      if (success || result.partial) {
        try {
          const cust = customerSvc.findCustomerByAny(tag);
          if (cust && cust.phone) {
            const now = getNowLocal();
            const msg = `📶 *PERUBAHAN SSID WIFI*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `SSID WiFi Anda sudah diperbarui menjadi:\n` +
              `📡 *${ssid}*\n\n` +
              `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
              (result.ssid5g ? `Nama WiFi 5GHz: *${result.ssid5g}*\n` : '') +
              `⚠️ Jangan bagikan info ini ke orang lain.` +
              customerDevice.wifiPartialNote(result);
            await trySendWhatsapp(cust.phone, msg, { category: 'broadcast', dedupeKey: customerDevice.wifiChangeDedupeKey('ssid', cust.id, ssid, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
          }
        } catch (e) { /* ignore per-customer WA notification errors */ }
      }
    }
    catch (e) { results.push({ tag, success: false, error: e.message }); }
  }
  res.json({ results, total: tags.length, success: results.filter(r => r.success).length, partial: results.filter(r => r.partial).length });
});

router.get('/api/mikrotik/profiles', requireAdmin, async (req, res) => {
  try {
    const profiles = await mikrotikService.getPppoeProfiles(roleRouterIdOrDefault(req.query.routerId, 'pppoe'));
    res.json(profiles);
  } catch (e) {
    res.status(503).json({ error: 'MikroTik belum terhubung: ' + e.message });
  }
});

router.get('/api/mikrotik/users', requireAdmin, async (req, res) => {
  return handleMikrotikPppoeUsers(req, res, req.query.routerId);
});

// ─── MIKROTIK MONITORING ───────────────────────────────────────────────────
router.get('/mikrotik', requireAdminSession, requireSidebarMenuAccess('mikrotik'), (req, res) => {
  const dbRouters = withoutPassword(mikrotikService.getAllRouters());
  const settings = getSettings();
  const settingsRouter = {
    id: 'settings_json',
    name: settings.mikrotik_host ? `MikroTik (settings.json - ${settings.mikrotik_host})` : 'MikroTik (settings.json)',
    host: settings.mikrotik_host || '',
    user: settings.mikrotik_user || '',
    port: settings.mikrotik_port || 8728,
    is_active: true
  };
  
  const labels = roleRouterLabels();
  const routers = dbRouters.length > 0 ? [...dbRouters] : [settingsRouter];
  // PPPoE nyata bisa berasal dari settings.json sementara tabel routers
  // hanya berisi MikroTik Voucher. Entri settings wajib tampil di
  // dropdown dan terpilih sebagai default; tanpa ini halaman jatuh ke
  // router DB pertama (Voucher) tetapi berlabel PPPoE.
  if (labels.pppoeRouter && String(labels.pppoeRouter.id) === 'settings_json' &&
      !routers.some(r => String(r.id) === 'settings_json')) {
    routers.unshift({
      ...settingsRouter,
      id: 'settings_json',
      name: labels.pppoeRouter.name || settings.mikrotik_name || 'MikroTik PPPoE'
    });
  }
  // Dropdown halaman ini = router PPPoE (secret/sesi PPPoE). Data
  // Hotspot selalu dari router Voucher nyata dan dilabeli begitu;
  // keduanya tidak dicampur dan tidak ada pilihan "Semua Router"
  // yang diam-diam berarti router pertama/settings lama.
  // Default = PPPoE nyata (mis. Rumahan); pilihan eksplisit dihormati;
  // sesi lama halaman lain tidak menggeser default peran halaman ini.
  const { selectedRouterId: pageSelectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'pppoe');
  const activeRouterId = pageSelectedRouterId
    ?? (routers[0] ? routers[0].id : '');
  const pppoeRouter = routers.find(r => String(r.id) === String(activeRouterId)) || labels.pppoeRouter;

  res.render('admin/mikrotik', {
    title: 'Monitoring MikroTik', company: company(), activePage: 'mikrotik',
    routers, activeRouterId, selectedRouterId: explicitAll ? null : (activeRouterId || null), explicitAll,
    // pppoeRouter = router terpilih sumber data PPPoE halaman ini
    // (label mengikuti pilihan); pppoeRoleRouter = PPPoE nyata untuk
    // suffix peran di dropdown.
    pppoeRouter: pppoeRouter ? { id: pppoeRouter.id, name: pppoeRouter.name || null } : null,
    pppoeRoleRouter: labels.pppoeRouter,
    voucherRouter: labels.voucherRouter,
    // Sidebar = dropdown halaman ini persis (termasuk entri
    // settings_json bila ada), bukan pilihan halaman lain/Semua.
    allActiveRouters: routers,
    sidebarSelectedRouterId: activeRouterId || null,
    sidebarRouterPage: '/admin/mikrotik',
    sidebarRouterAllOption: false,
    msg: flashMsg(req)
  });
});

// NOC display admin: wajib sesi admin/kasir dan gerbang premium yang sama
// dengan /noc publik, supaya URL admin tidak melewati kunci aktivasi.
function nocPremiumLocked() {
  try { return !sidebarMenuSvc.isMenuStateVisible('noc_wallboard'); } catch (_) { return true; }
}
function rejectLockedNocAdmin(req, res) {
  if (!nocPremiumLocked()) return false;
  const info = sidebarMenuSvc.getPremiumLockInfo();
  const message = `Menu premium "NOC Wallboard" terkunci. Aktivasi lifetime Rp250.000 sekali donasi untuk 1 device, verifikasi manual lewat WhatsApp ${sidebarMenuSvc.getFeatureContactPhone()} dengan ID instalasi ${info.installId}. Kode sekali pakai khusus device ini.`;
  if (String(req.path || '').includes('/api/')) {
    res.status(403).json({ ok: false, success: false, locked: true, error: message });
  } else {
    res.status(403).send(message);
  }
  return true;
}

router.get('/mikrotik/display', requireAdminSession, (req, res) => {
  if (rejectLockedNocAdmin(req, res)) return;
  const nocService = require('../services/nocService');
  // Sama seperti /noc: wallboard harus tetap 200 walau MikroTik/DB belum siap.
  let allRouters = [{ id: 'settings_json', name: 'MikroTik PPPoE' }];
  let settings = {};
  try {
    const found = nocService.getNocRouters();
    if (Array.isArray(found) && found.length > 0) allRouters = found;
  } catch (e) {
    logger.error('[NOC Display] getNocRouters error:', e.message);
  }
  try {
    settings = getSettings() || {};
  } catch (e) {
    logger.error('[NOC Display] getSettings error:', e.message);
  }

  res.render('admin/mikrotik_display', {
    title: 'MikroTik NOC Display',
    company: company(),
    routers: (allRouters || []).map((r) => ({ id: r.id, name: r.name, role: r.role || null })),
    msg: flashMsg(req),
    settings: {},
    isPublicNoc: false,
    // Halaman ini wajib sesi admin/kasir: suara+popup notifikasi
    // web (pembayaran lunas nama+nominal, kritis) ikut dimuat.
    nocNotifyEnabled: true,
    nocApiUrl: '/admin/api/mikrotik/monitoring-display-data',
    lang: req.session?.lang || 'id'
  });
});


// Jam batch: skema lama server live memakai DEFAULT CURRENT_TIMESTAMP
// (UTC), instalasi baru NOW_LOCAL (zona setting). Tampilan WIB mengikuti
// asal timestamp skema itu, bukan asal memberi label WIB pada jam UTC.
let batchCreatedIsUtcCache = null;
function formatBatchCreatedWib(value) {
  if (!value) return '-';
  const raw = String(value).trim();
  if (batchCreatedIsUtcCache === null) {
    try {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='voucher_batches'").get();
      batchCreatedIsUtcCache = /CURRENT_TIMESTAMP/i.test(String((row && row.sql) || ''));
    } catch (_) { batchCreatedIsUtcCache = false; }
  }
  if (batchCreatedIsUtcCache && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
    return formatDateWib(new Date(raw.replace(' ', 'T') + 'Z'));
  }
  return formatDateWib(raw);
}

router.get('/vouchers', requireAdminSession, requireSidebarMenuAccess('vouchers'), async (req, res) => {
  const annotated = annotateVoucherRouters(withoutPassword(mikrotikService.getAllRouters()));
  const routers = annotated.routers;
  // Default Manajemen Voucher = router Voucher/Hotspot nyata, supaya
  // profile hotspot langsung terisi. Dulu default "-- Default --"
  // (routerId kosong) menanya router PPPoE/settings lama -> profile
  // kosong. Pilihan eksplisit ?router_id= dihormati; sesi dari halaman
  // lain (mis. Monitoring PPPoE) tidak menggeser default ini.
  // ?router_id=all benar-benar semua router (dulu NaN -> default
  // Voucher, batch di router lain/legacy tak pernah tampil).
  const { selectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'voucher');
  let voucherSellers = [];
  try {
    voucherSellers = db.prepare(
      `SELECT id, name, username FROM agents WHERE ${moneyStatus42.moneyBooleanSql('is_active', { nullAs: true })} ORDER BY name ASC` /* Audit45 #2 */
    ).all();
  } catch (_) {}
  // QR contoh pratinjau cetak: payload sama seperti cetak asli
  // (URL login hotspot + kode contoh), bukan kode saja. Alamat dari
  // setting; bila kosong dicoba dns-name MikroTik router voucher.
  const allSettings = getSettings();
  let previewHotspotHost = hostFromSettings(allSettings);
  if (!previewHotspotHost) {
    try {
      const resolved = await resolveHotspotHost({ settings: allSettings, routerId: annotated.info.voucherRouter ? annotated.info.voucherRouter.id : null, mikrotikService });
      previewHotspotHost = resolved.host || '';
    } catch (_) {}
  }
  let previewQrLogin = '';
  try { previewQrLogin = await QRCode.toDataURL(qrPayload(previewHotspotHost, '12345678', '12345678'), { width: 160, margin: 1 }); } catch (_) {}
  res.render('admin/vouchers', {
    title: 'Manajemen Voucher', company: company(), activePage: 'vouchers',
    previewQrLogin, previewHotspotHost,
    previewLoginUrl: loginUrl(previewHotspotHost, '12345678', '12345678'),
    routers, selectedRouterId, explicitAll, voucherSellers, ...roleRouterLabels(),
    voucherRouters: annotated.info.voucherRouters,
    pppoeRouters: annotated.info.pppoeRouters,
    defaultVoucherRouterId: annotated.info.voucherRouter ? annotated.info.voucherRouter.id : null,
    msg: flashMsg(req), settings: settingsForRender(getSettings()),
    sidebarSelectedRouterId: explicitAll ? null : selectedRouterId,
    sidebarRouterPage: '/admin/vouchers'
  });
});

// Templat khusus tidak boleh kosong: bagian atas, baris voucher,
// dan bagian bawah yang kosong diisi templat bawaan Sederhana
// (sama dengan pilihan templat di halaman Voucher), supaya editor
// dan hasil cetak selalu terisi.
const DEFAULT_VOUCHER_TEMPLATE = {
  header: `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.card{border:1.5px solid %color%;border-radius:10px;padding:8px 8px 32px;min-height:110px;position:relative;break-inside:avoid}
.hd{font-weight:800;font-size:11px}
.code{color:%color%;font-weight:900;font-size:22px;letter-spacing:1px;margin-top:6px;font-family:Consolas,monospace;line-height:1.15;overflow-wrap:anywhere;word-break:break-all;max-width:100%}
.meta{font-size:10px;color:#334155;margin-top:4px;overflow-wrap:anywhere}
.wa{position:absolute;left:8px;right:8px;bottom:6px;text-align:center;font-size:8.5px;color:#334155;line-height:1.3;overflow-wrap:anywhere}
.rowflex{display:flex;gap:8px;align-items:flex-start}.txt{flex:1;min-width:0}.qrcol{flex:none;width:70px;text-align:center}.qrcol img{display:block;width:64px;height:64px;margin:0 auto}.host{font-size:7.5px;font-weight:700;color:#334155;overflow-wrap:anywhere;line-height:1.2;margin-top:2px}
</style>
<div class="grid">`,
  row: `<div class="card"><div class="rowflex"><div class="txt">
  <div class="hd">%company%</div>
  <div class="meta">%profile% • %validityText% • %currency% %priceText%</div>
  <div class="code">%username%</div>
  <div class="meta">%password%</div>
  <div class="meta">Simpan voucher sebelum masa aktif habis, jika hilang tidak ada garansi. Scan QR untuk langsung login.</div>
  </div><div class="qrcol">%qrcode%<div class="host">%hotspot_host%</div></div></div>
  <div class="wa">WA: %phone% • Created by Cyber 004</div>
</div>`,
  footer: `</div>`
};
function voucherTemplateWithDefaults(header, row, footer) {
  // Baris templat khusus lama bawaan (tanpa QR/keterangan) dinaikkan ke
  // bawaan baru; templat buatan admin sendiri tidak diubah.
  const rowText = String(row || '');
  const isOldDefaultRow = rowText.includes('%username%') && rowText.includes('%password%')
    && !rowText.includes('%qrcode%') && !rowText.includes('Scan QR')
    && rowText.includes('class="card"') && rowText.includes('WA: %phone%')
    && rowText.trim().split('\n').length <= 8;
  return {
    header: String(header || '').trim() ? String(header) : DEFAULT_VOUCHER_TEMPLATE.header,
    row: (String(row || '').trim() && !isOldDefaultRow) ? String(row) : DEFAULT_VOUCHER_TEMPLATE.row,
    footer: String(footer || '').trim() ? String(footer) : DEFAULT_VOUCHER_TEMPLATE.footer
  };
}

router.get('/api/vouchers/template', requireAdminSession, (req, res) => {
  const settings = getSettings();
  const tpl = voucherTemplateWithDefaults(
    settings.voucher_print_template_header,
    settings.voucher_print_template_row,
    settings.voucher_print_template_footer
  );
  res.json({
    use_template: !!settings.voucher_print_use_template,
    default_style: String(settings.voucher_print_default_style || ''),
    header: tpl.header,
    row: tpl.row,
    footer: tpl.footer
  });
});

router.post('/api/vouchers/template', requireAdminSession, restrictToAdmin, express.json({ limit: '1mb' }), (req, res) => {
  try {
    const useTemplate = !!req.body.use_template;
    const rawDefaultStyle = String(req.body.default_style || '').trim().toLowerCase();
    const defaultStyle = ['cards','mks','simple','minimal','template'].includes(rawDefaultStyle) ? rawDefaultStyle : 'mks';
    const tpl = voucherTemplateWithDefaults(req.body.header, req.body.row, req.body.footer);
    const header = tpl.header;
    const row = tpl.row;
    const footer = tpl.footer;
    saveSettings({
      voucher_print_use_template: useTemplate,
      voucher_print_default_style: defaultStyle,
      voucher_print_template_header: header,
      voucher_print_template_row: row,
      voucher_print_template_footer: footer
    });
    res.json({ success: true, use_template: useTemplate, default_style: defaultStyle });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/webhook/payment-notif/logs', requireAdminSession, (req, res) => {
  try {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
    const service = String(req.query.service || '').trim();
    const q = String(req.query.q || '').trim();
    const statusRaw = String(req.query.status || 'pembayaran').trim();
    const status = ['semua','pembayaran','tercocok','belum_cocok','bukan_pembayaran'].includes(statusRaw) ? statusRaw : 'pembayaran';

    const where = [];
    const params = [];
    if (status !== 'semua') where.push(ewalletLog.STATUS_SQL[status]);
    if (service) {
      where.push('service LIKE ?');
      params.push(`%${service}%`);
    }
    if (q) {
      where.push('(content LIKE ? OR service LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }

    const sql = `
      SELECT id, created_at, service, content, parsed_amount, parsed_ok, matched_invoice_id, matched_voucher_order_id, matched_donation_order_id, matched_topup_request_id, ip
      FROM webhook_payment_notifs
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY id DESC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...params, limit);

    const counts = {};
    for (const key of ['pembayaran','tercocok','belum_cocok','bukan_pembayaran']) {
      try {
        counts[key] = Number(db.prepare(`SELECT COUNT(*) AS c FROM webhook_payment_notifs WHERE ${ewalletLog.STATUS_SQL[key]}`).get().c || 0);
      } catch (_) { counts[key] = null; }
    }
    try { counts.semua = Number(db.prepare('SELECT COUNT(*) AS c FROM webhook_payment_notifs').get().c || 0); }
    catch (_) { counts.semua = null; }
    // Convert created_at to local timezone
    // Imam 2026-12-27: admin utama utuh; kasir tetap tersamar
    // (isi OTP + IP), kolom content mentah tidak dikirim ke kasir.
    const _ewAdmin = Boolean(req.session && req.session.isAdmin);
    const rowsWithLocalTime = ewalletLog.dedupeEwalletRows(rows).map(row => {
      const decorated = ewalletLog.decorateEwalletLog({
        ...row,
        created_at: row.created_at ? formatDateLocal(row.created_at) : null,
        created_at_display: row.created_at ? formatDateWib(row.created_at) : '-'
      }, { maskSensitive: !_ewAdmin });
      if (!_ewAdmin) {
        decorated.content = ewalletLog.redactEwalletContent(row);
        if (decorated.ip) decorated.ip = String(decorated.ip).replace(/^(\d+\.\d+)\..*$/, '$1.••••');
      }
      return decorated;
    });

    res.json({ ok: true, status, counts, rows: rowsWithLocalTime });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/webhook/payment-notif/clear', requireAdminSession, restrictToAdmin, express.json(), (req, res) => {
  try {
    // Audit41: hapus log e-wallet wajib konfirmasi + maintenance
    // lolos + audit. Baris yang menjadi BUKTI pembayaran (matched
    // atau dirujuk qris_paid_notif_id) TIDAK dihapus: menghapusnya
    // membuat kas kode unik periode lama turun retroaktif.
    if (!['1', 'true', 'on', 'yes'].includes(
        String(req.body?.confirm_money_settings || '').trim().toLowerCase())) {
      return res.status(409).json({ ok: false, confirmRequired: true,
        error: 'Hapus log e-wallet wajib konfirmasi (confirm_money_settings=1). Log lama tidak diubah.' });
    }
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'hapus log e-wallet');
    const cols41 = (t) => {
      try { return db.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name); }
      catch (_) { return []; }
    };
    const proofRefs41 = [];
    for (const t of ['invoices', 'customer_topup_requests',
        'public_voucher_orders', 'public_donation_orders',
        'agent_topup_requests']) {
      if (cols41(t).includes('qris_paid_notif_id'))
        proofRefs41.push(`id IN (SELECT qris_paid_notif_id FROM ${t} WHERE qris_paid_notif_id IS NOT NULL)`);
    }
    const notifCols41 = cols41('webhook_payment_notifs');
    for (const c of ['matched_invoice_id', 'matched_voucher_order_id',
        'matched_donation_order_id', 'matched_topup_request_id']) {
      if (notifCols41.includes(c)) proofRefs41.push(`${c} IS NOT NULL`);
    }
    const keepSql41 = proofRefs41.length
      ? ' WHERE NOT (' + proofRefs41.join(' OR ') + ')' : '';
    let deleted41 = 0; let kept41 = 0;
    db.transaction(() => {
      kept41 = proofRefs41.length
        ? Number(db.prepare('SELECT COUNT(*) c FROM webhook_payment_notifs WHERE (' +
            proofRefs41.join(' OR ') + ')').get()?.c || 0) : 0;
      deleted41 = db.prepare('DELETE FROM webhook_payment_notifs' + keepSql41).run().changes;
      const logged = require('../services/moneyAudit35Service').logMoneyAudit(db, {
        action: 'EWALLET_LOG_CLEAR', entity_type: 'webhook_payment_notifs',
        entity_id: 'all', actor_type: 'admin',
        actor_name: req.session.adminUser || 'Admin',
        details: { deleted: deleted41, keptProof: kept41 } });
      if (!logged) throw new Error('Audit hapus log e-wallet gagal; penghapusan dibatalkan.');
    })();
    res.json({ ok: true, deleted: deleted41, keptProof: kept41,
      message: kept41
        ? deleted41 + ' log dihapus; ' + kept41 + ' log bukti pembayaran dipertahankan agar kas lama tidak berubah.'
        : deleted41 + ' log dihapus.' });
  } catch (e) {
    res.status(e.maintenance ? 503 : 500)
      .json({ ok: false, maintenance: Boolean(e.maintenance), error: e.message });
  }
});

// Guard anti cetak/CSV dobel batch voucher.
// - Status siap yang ada tetap patokan: hanya voucher siap
//   (filterPrintableVouchers) yang keluar, sisanya disaring
//   dan dinyatakan jumlahnya.
// - Batch yang masih dibuat (creating/pending) DITOLAK — contoh
//   minta 500 baru jadi 200 lalu cetak, sesudah selesai 500
//   cetak lagi membuat 200 pertama tercetak dua kali.
// - Batch partial berhenti di peringatan dan hanya lanjut bila
//   admin mengonfirmasi (confirm_partial=1).
// - Penanda sudah-dicetak (printed_at/print_count, kolom aditif
//   utils/voucherPrintMark) mulai sekarang: voucher lama tanpa
//   penanda TIDAK diblokir dan tidak dianggap belum tercetak;
//   keluaran pertama menandainya, keluaran berikutnya atas
//   voucher berpenanda wajib konfirmasi eksplisit
//   (confirm_reprint=1 untuk semua, atau only_unprinted=1 untuk
//   hanya yang belum ditandai — mis. sesudah Buat Ulang Gagal).
//   Penandaan atomik tepat sebelum keluaran dikirim, hanya
//   voucher yang ikut keluaran.
function voucherBatchPrintGuard(req, res, batch, allVouchers, kind) {
  const status = String(batch.status || '').trim().toLowerCase();
  const printFilter = moneyPolicy.filterPrintableVouchers(
    allVouchers.map(v => ({ ...v, username: v.code })));
  const ready = printFilter.printable.length;
  const skipped = printFilter.skipped;
  const totalRows = allVouchers.length;
  const qtyTotal = Number(batch.qty_total) > 0
    ? Math.floor(Number(batch.qty_total)) : totalRows;
  const truthyQuery = (v) => ['1', 'true', 'yes', 'on'].includes(
    String(v || '').trim().toLowerCase());
  const confirmReprint = truthyQuery(req.query.confirm_reprint);
  const onlyUnprinted = truthyQuery(req.query.only_unprinted);
  const printPlan = planVoucherPrint(printFilter.printable,
    { confirmReprint, onlyUnprinted });
  res.setHeader('X-Voucher-Batch-Status', status || 'tidak-tercatat');
  res.setHeader('X-Voucher-Ready-Count', String(ready));
  res.setHeader('X-Voucher-Skipped-Count', String(skipped));
  res.setHeader('X-Voucher-Total-Count', String(qtyTotal));
  res.setHeader('X-Voucher-Print-Marked-Count', String(printPlan.markedCount));
  res.setHeader('X-Voucher-Print-Unmarked-Count', String(printPlan.unmarkedCount));
  res.setHeader('X-Voucher-Output-Count', String(printPlan.selected.length));
  const counts = { printFilter, ready, skipped, totalRows, qtyTotal, status,
    printPlan, confirmReprint, onlyUnprinted };
  if (status === 'creating' || status === 'pending') {
    res.status(409).send(
      `${kind} ditolak: batch #${batch.id} masih dibuat ` +
      `(siap ${ready} dari ${qtyTotal} voucher diminta, ` +
      `${totalRows} baris terbuat, ${skipped} belum siap/gagal). ` +
      `Kalau ${kind.toLowerCase()} sekarang lalu ${kind.toLowerCase()} lagi ` +
      `sesudah batch selesai, ${ready} voucher pertama akan tercetak dua kali. ` +
      `Tunggu sampai status batch Selesai/Siap, lalu ${kind.toLowerCase()} sekali saja.`);
    return { ...counts, blocked: true };
  }
  const confirmed = ['1', 'true', 'yes', 'on'].includes(
    String(req.query.confirm_partial || '').trim().toLowerCase());
  if (status === 'partial' && !confirmed) {
    const style = kind === 'Cetak' && req.query.style
      ? `&style=${encodeURIComponent(String(req.query.style))}` : '';
    const href = `/admin/vouchers/batches/${batch.id}/` +
      `${kind === 'CSV' ? 'export.csv' : 'print'}?confirm_partial=1${style}`;
    res.status(409).type('html').send(
      `<!DOCTYPE html><html lang="id"><meta charset="utf-8">` +
      `<title>Peringatan ${kind} Batch Sebagian</title>` +
      `<body style="font-family:Arial,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#0f172a">` +
      `<h1 style="font-size:20px">Batch #${batch.id} baru selesai sebagian</h1>` +
      `<p>Siap ${ready} dari ${qtyTotal} voucher diminta ` +
      `(${skipped} gagal/belum siap dari ${totalRows} baris batch).</p>` +
      `<p><b>Kalau ${kind.toLowerCase()} sekarang</b>, lalu voucher gagal dibuat ulang ` +
      `dan batch di${kind.toLowerCase()} lagi, ${ready} voucher pertama akan tercetak dua kali.</p>` +
      `<p>Saran paling aman: buat ulang yang gagal dulu sampai batch selesai, ` +
      `baru ${kind.toLowerCase()} sekali saja.</p>` +
      `<p><a href="${href}">Saya paham, tetap ${kind.toLowerCase()} ${ready} voucher yang siap</a></p>` +
      `</body></html>`);
    return { ...counts, blocked: true };
  }
  if (printPlan.blocked) {
    sendVoucherReprintConfirm(req, res, batch, kind, counts);
    return { ...counts, blocked: true };
  }
  return { ...counts, blocked: false };
}

// Halaman konfirmasi cetak/CSV ulang voucher berpenanda.
// Dua pilihan eksplisit: hanya yang belum ditandai (aman untuk
// susulan Buat Ulang Gagal), atau semua termasuk yang sudah
// ditandai (cetak ulang sungguhan, mis. kertas rusak).
function sendVoucherReprintConfirm(req, res, batch, kind, counts) {
  const { printPlan } = counts;
  const base = `/admin/vouchers/batches/${batch.id}/`
    + `${kind === 'CSV' ? 'export.csv' : 'print'}`;
  const keep = [];
  if (kind === 'Cetak' && req.query.style) {
    keep.push(`style=${encodeURIComponent(String(req.query.style))}`);
  }
  if (['1', 'true', 'yes', 'on'].includes(
      String(req.query.confirm_partial || '').trim().toLowerCase())) {
    keep.push('confirm_partial=1');
  }
  const suffix = keep.length ? `&${keep.join('&')}` : '';
  const lastMarked = printPlan.marked
    .map(v => String(v.printed_at || '').trim().slice(0, 19))
    .filter(Boolean).sort().pop();
  const onlyLink = printPlan.unmarkedCount > 0
    ? `<p><a href="${base}?only_unprinted=1${suffix}">`
      + `${kind} hanya ${printPlan.unmarkedCount} voucher yang belum ditandai</a> `
      + `(pilihan aman, yang sudah ditandai tidak ikut)</p>`
    : '';
  res.status(409).type('html').send(
    `<!DOCTYPE html><html lang="id"><meta charset="utf-8">`
    + `<title>Peringatan ${kind} Ulang Batch</title>`
    + `<body style="font-family:Arial,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#0f172a">`
    + `<h1 style="font-size:20px">Batch #${batch.id} sudah pernah dikeluarkan untuk ${kind.toLowerCase()}</h1>`
    + `<p>${printPlan.markedCount} dari ${counts.ready} voucher siap sudah `
    + `berpenanda sudah-dicetak${lastMarked ? ` (terakhir ${lastMarked} WIB)` : ''}, `
    + `${printPlan.unmarkedCount} belum ditandai. Voucher lama tanpa penanda `
    + `tidak diblokir; penanda ini hanya dari keluaran cetak/CSV sesudah `
    + `penanda diaktifkan.</p>`
    + `<p><b>Kalau ${kind.toLowerCase()} semua lagi</b>, ${printPlan.markedCount} `
    + `voucher itu akan tercetak dua kali dan bisa terjual dobel.</p>`
    + onlyLink
    + `<p><a href="${base}?confirm_reprint=1${suffix}">Saya paham, tetap `
    + `${kind.toLowerCase()} ulang semua ${counts.ready} voucher siap</a></p>`
    + `</body></html>`);
}

// Tandai keluaran tepat sebelum dikirim. Konflik klaim (permintaan
// lain mendahului menandai) pada jalur tanpa konfirmasi cetak
// ulang menghentikan keluaran ini dan meminta konfirmasi;
// kegagalan penanda lain (kolom/DB) tidak mengunci keluaran,
// tetapi dinyatakan lewat header + catatan pemanggil.
function claimVoucherBatchPrint(req, res, batch, kind, guard, selected) {
  const claim = claimVoucherPrintMarks(db, batch.id,
    selected.map(v => v.id), { allowMarked: guard.confirmReprint });
  if (claim.ok) {
    res.setHeader('X-Voucher-Print-Mark',
      guard.confirmReprint ? 'reprint-confirmed' : 'marked');
    return { ...claim, proceed: true, warning: null };
  }
  if (claim.conflict && !guard.confirmReprint) {
    // Keadaan berubah sesudah rencana dibuat: baca ulang hitungan
    // berpenanda dari baris siap yang sama, lalu minta konfirmasi.
    const fresh = planVoucherPrint(
      guard.printFilter.printable.map(v => {
        const row = db.prepare(
          'SELECT printed_at, print_count FROM vouchers WHERE id = ?')
          .get(v.id);
        return row ? { ...v, ...row } : v;
      }), {});
    sendVoucherReprintConfirm(req, res, batch, kind,
      { ...guard, printPlan: fresh });
    return { ...claim, proceed: false, warning: null };
  }
  res.setHeader('X-Voucher-Print-Mark', 'unavailable');
  return { ...claim, proceed: true,
    warning: 'Penanda sudah-dicetak tidak bisa ditulis'
      + (claim.error ? ` (${claim.error})` : '')
      + '; keluaran ini tidak tercatat penandanya, hati-hati cetak/CSV ulang.' };
}

// Baris voucher batch untuk cetak/CSV, termasuk penanda bila
// kolomnya bisa dipastikan ada; tanpa kolom, penanda kosong
// (voucher lama tidak diblokir) dan penandaan akan memperingatkan.
function voucherBatchPrintRows(batchId) {
  const ensured = ensureVoucherPrintMarkColumns(db);
  const markCols = ensured.ok
    ? ', printed_at, print_count'
    : ', NULL AS printed_at, 0 AS print_count';
  const rows = db.prepare(`
    SELECT id, code, password, profile_name, comment, status, used_at${markCols}
    FROM vouchers
    WHERE batch_id = ?
    ORDER BY code ASC
  `).all(batchId);
  return { rows, markReady: ensured.ok, markError: ensured.error || null };
}

// Subquery hitungan voucher berpenanda untuk daftar/detail batch;
// 0 bila kolom penanda belum bisa dipastikan (bukan karangan).
function voucherPrintedCountSql() {
  return ensureVoucherPrintMarkColumns(db).ok
    ? `(SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND v.used_at IS NULL
        AND COALESCE(v.status,'') IN ('created','ready','seen','unused')
        AND (v.printed_at IS NOT NULL OR COALESCE(v.print_count, 0) > 0))
       AS printed_count,`
    : '0 AS printed_count,';
}

router.get('/vouchers/batches/:id/print', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('vouchers'), async (req, res) => {
  const batchId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
  try { resumeCreatingVoucherBatches(); } catch (_) {}
  const batch = db.prepare(`
    SELECT b.*, r.name AS router_name
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    WHERE b.id = ?
  `).get(batchId);
  if (!batch) return res.status(404).send('Batch tidak ditemukan');
  // Audit final v162: halaman berkode voucher tidak disimpan
  // cache browser/proxy; URL cetak tidak membawa token.
  res.setHeader('Cache-Control', 'private, no-store');

  const allVouchers = voucherBatchPrintRows(batchId).rows;
  // Batch masih dibuat ditolak; partial/cetak ulang berpenanda
  // wajib konfirmasi sadar.
  const printGuard = voucherBatchPrintGuard(req, res, batch, allVouchers, 'Cetak');
  if (printGuard.blocked) return;
  // Harga batch hilang/Rp0 tidak dicetak sebagai voucher gratis.
  if (!moneyPolicy.parsePositiveIntMoney(batch.price)) {
    return res.status(409).send('Harga batch belum terbaca atau Rp0; cetak ditolak agar voucher tidak tercetak gratis. Periksa Paket Voucher/batch ini.');
  }
  // Cetak hanya kode valid siap pakai; terpakai/gagal/pending/missing
  // tidak ikut tercetak dan jumlah yang disaring dinyatakan jujur.
  const printFilter = printGuard.printFilter;
  // Keluaran sesuai rencana penanda: semua siap, atau hanya
  // yang belum ditandai bila admin memilih itu.
  const vouchers = printGuard.printPlan.selected;
  if (!vouchers.length) {
    return res.status(409).send(printGuard.onlyUnprinted
      ? 'Semua voucher siap di batch ini sudah berpenanda sudah-dicetak; tidak ada yang belum ditandai untuk dicetak. Cetak ulang semua hanya lewat konfirmasi cetak ulang.'
      : 'Tidak ada kode voucher valid siap cetak di batch ini (' +
        printFilter.skipped + ' kode disaring karena terpakai/gagal/belum terverifikasi). Sinkronkan batch dulu.');
  }
  res.setHeader('X-Voucher-Print-Skipped', String(printFilter.skipped));

  const settings = getSettings();
  const requestedStyle = String(req.query.style || '').trim().toLowerCase();
  const style = requestedStyle || String(settings.voucher_print_default_style || '').trim().toLowerCase() || (settings.voucher_print_use_template ? 'template' : 'mks');

  // QR scan langsung login: URL hotspot router batch + kode (bukan kode saja).
  const hotspot = await resolveHotspotHost({ settings, routerId: batch.router_id, mikrotikService });
  const qrByCode = {};
  for (const v of vouchers) { try { qrByCode[v.code] = await QRCode.toDataURL(qrPayload(hotspot.host, v.code, v.password), { width: 160, margin: 1 }); } catch (_) {} }
  const hotspotQrNotice = hotspot.host ? '' : 'Alamat login hotspot belum ketemu (setting hotspot_dns kosong dan dns-name profil hotspot MikroTik tidak terbaca), QR sementara berisi kode saja dan belum bisa scan langsung login.';

  const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // Allowlist tag/atribut (utils/mikhmonPrintTemplate): handler
  // tanpa kutip, svg/math/iframe/form/base/meta refresh, dan URL
  // javascript:/data:text/html tidak lolos ke render mentah cetak.
  const stripUnsafe = stripUnsafeVoucherTemplate;

  const applyVars = (tpl, vars) => {
    let out = String(tpl || '');
    out = out.replace(/%([a-zA-Z0-9_#]+)%/g, (m, k) => (vars[k] != null ? vars[k] : m));
    out = out.replace(/\{\{\s*([a-zA-Z0-9_#]+)\s*\}\}/g, (m, k) => (vars[k] != null ? vars[k] : m));
    return out;
  };

  // Satu formatter durasi untuk semua tampilan (utils/mikhmonParser.js):
  // '4w' terbaca '28 hari', bukan mentah yang mudah salah tafsir.
  const formatValidity = (v) => formatVoucherValidity(v, { withRaw: false });

  let renderedHtml = '';
  let templateError = '';
  const builtinTemplate = (name) => {
    const phone = pickPrintPhone(settings);
    const companyName = settings.company_header || company();
    const timeStamp = new Date().toISOString();
    const priceNumber = Number(batch.price || 0);
    const priceText = priceNumber.toLocaleString('id-ID');
    const validityText = formatValidity(batch.validity);
    const printColor = colorForVoucherProfile(batch);

    const rows = (vouchers || []).map((v, i) => {
      const credential = (String(v.code) === String(v.password))
        ? escapeHtml(String(v.code))
        : `U: ${escapeHtml(v.code)}<br>P: ${escapeHtml(v.password)}`;
      return {
        idx: i + 1,
        username: escapeHtml(v.code),
        password: escapeHtml(v.password),
        credential,
        profile: escapeHtml(batch.profile_name || v.profile_name || ''),
        company: escapeHtml(companyName),
        phone: escapeHtml(phone),
        timeStamp: escapeHtml(timeStamp),
        currency: 'Rp',
        price: escapeHtml(String(priceNumber)),
        priceText: escapeHtml(priceText),
        validity: escapeHtml(batch.validity || ''),
        validityText: escapeHtml(validityText),
        qr: qrByCode[v.code] || '',
        loginUrl: escapeHtml(loginUrl(hotspot.host, v.code, v.password)),
        host: escapeHtml(hotspot.host || ''),
        color: printColor,
      };
    });

    if (name === 'mks') {
      const css = `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.v-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.vc{border:1.5px solid var(--vc,#0f172a);border-radius:10px;min-height:110px;padding:8px;position:relative;break-inside:avoid;overflow:hidden}
.vc:before{content:"";position:absolute;inset:0;background:linear-gradient(120deg,rgba(59,130,246,.03),rgba(16,185,129,.025))}
.vc>*{position:relative}
.vh{font-weight:900;font-size:11px;letter-spacing:.2px}
.vp{position:absolute;top:8px;right:8px;font-size:10.5px;font-weight:800;color:#fff;background:var(--vc,#0f172a);border:1px solid var(--vc,#0f172a);padding:2px 7px;border-radius:999px}
.vm{font-size:10px;color:#334155;margin-top:6px}
.vu{color:var(--vc,#0f172a);font-weight:950;font-size:18px;letter-spacing:1px;margin-top:8px;font-family:Consolas,monospace;line-height:1.15}
.vf{position:absolute;left:50%;bottom:6px;transform:translateX(-50%);font-size:8.5px;color:#334155;white-space:nowrap}
</style>`;
      const html = rows.map(r => `<div class="vc" style="--vc:${r.color}">
  <div class="vh">${r.company}</div>
  <div class="vp">${r.currency} ${r.priceText}</div>
  <div class="vm">${r.profile} • ${r.validityText}</div>
  <div class="vu">${r.credential}</div>
  <div class="vf">WA: ${r.phone} • Created by Cyber 004</div>
</div>`).join('\n');
      return `${css}<div class="v-grid">\n${html}\n</div>`;
    }

    if (name === 'simple') {
      const css = `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.card{border:1.5px solid var(--vc,#334155);border-radius:10px;padding:8px 8px 32px;min-height:110px;position:relative;break-inside:avoid}
.hd{font-weight:800;font-size:11px}
.code{color:var(--vc,#0f172a);font-weight:900;font-size:22px;letter-spacing:1px;margin-top:6px;font-family:Consolas,monospace;line-height:1.15;overflow-wrap:anywhere;word-break:break-all;max-width:100%}
.meta{font-size:10px;color:#334155;margin-top:4px;overflow-wrap:anywhere}
.wa{position:absolute;left:8px;right:8px;bottom:6px;text-align:center;font-size:8.5px;color:#334155;line-height:1.3;overflow-wrap:anywhere}
.rowflex{display:flex;gap:8px;align-items:flex-start}.txt{flex:1;min-width:0}.qrcol{flex:none;width:70px;text-align:center}.qrcol img{display:block;width:64px;height:64px;margin:0 auto}.host{font-size:7.5px;font-weight:700;color:#334155;overflow-wrap:anywhere;line-height:1.2;margin-top:2px}
</style>`;
      const html = rows.map(r => `<div class="card" style="--vc:${r.color}"><div class="rowflex"><div class="txt">
  <div class="hd">${r.company}</div>
  <div class="meta">${r.profile} • ${r.validityText} • ${r.currency} ${r.priceText}</div>
  <div class="code">${r.credential}</div>
  <div class="meta">Simpan voucher sebelum masa aktif habis, jika hilang tidak ada garansi. Scan QR untuk langsung login.</div>
  </div><div class="qrcol">${r.qr ? `<img src="${r.qr}" alt="QR login">` : ''}<div class="host">${r.host}</div></div></div>
  <div class="wa">WA: ${r.phone} • Created by Cyber 004</div>
</div>`).join('\n');
      return `${css}<div class="grid">\n${html}\n</div>`;
    }

    if (name === 'minimal') {
      const css = `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.g{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.c{border:1.5px dashed var(--vc,#334155);border-radius:8px;padding:6px 6px 30px;min-height:84px;position:relative;break-inside:avoid}
.t{font-weight:900;font-size:10px;overflow-wrap:anywhere;line-height:1.25}
.m{font-size:9.5px;color:#334155;margin-top:4px;overflow-wrap:anywhere;line-height:1.25}
.k{color:var(--vc,#0f172a);font-weight:950;font-size:18px;letter-spacing:1px;margin-top:8px;font-family:Consolas,monospace;line-height:1.15;overflow-wrap:anywhere;word-break:break-all;max-width:100%}
.w{position:absolute;left:6px;right:6px;bottom:5px;font-size:7.5px;color:#334155;line-height:1.3;overflow-wrap:anywhere}
.rowflex{display:flex;gap:6px;align-items:flex-start}.txt{flex:1;min-width:0}.qrcol{flex:none;width:54px;text-align:center}.qrcol img{display:block;width:48px;height:48px;margin:0 auto}.host{font-size:7px;font-weight:700;color:#334155;overflow-wrap:anywhere;line-height:1.2;margin-top:2px}
</style>`;
      const html = rows.map(r => `<div class="c" style="--vc:${r.color}"><div class="rowflex"><div class="txt">
  <div class="t">${r.company}</div>
  <div class="m">${r.profile}</div>
  <div class="k">${r.credential}</div>
  <div class="m" style="white-space:normal">Simpan voucher, jika hilang tidak ada garansi. Scan QR langsung login.</div>
  </div><div class="qrcol">${r.qr ? `<img src="${r.qr}" alt="QR login">` : ''}<div class="host">${r.host}</div></div></div>
  <div class="w">${r.validityText} • ${r.currency} ${r.priceText} • ${r.phone} • Created by Cyber 004</div>
</div>`).join('\n');
      return `${css}<div class="g">\n${html}\n</div>`;
    }

    return '';
  };

  if (style === 'mks') {
    renderedHtml = renderMikhmonPrint({ vouchers, batch, logo: '/img/logo-voucher-gobesnet.svg?v=20261222b', qrByCode, hotspotHost: hotspot.host || '', phone: settings.company_phone || '' });
  } else if (style === 'simple' || style === 'minimal') {
    renderedHtml = builtinTemplate(style);
  } else if (style === 'template') {
    const tpl = voucherTemplateWithDefaults(
      settings.voucher_print_template_header,
      settings.voucher_print_template_row,
      settings.voucher_print_template_footer
    );
    const headerTpl = tpl.header;
    const rowTpl = tpl.row;
    const footerTpl = tpl.footer;

    if (rowTpl.trim()) {
      const looksLikePhpOnly = (tpl) => {
        const s = String(tpl || '');
        const hasHtml = /<\s*[a-zA-Z][^>]*>/.test(s);
        const phpSignals = /(\$[a-zA-Z_])|(\bif\s*\()|(\bsubstr\s*\()|(\bstrlen\s*\()|(\belse(if)?\b)|(\bforeach\b)/.test(s);
        const manyPhp = (s.match(/\$/g) || []).length >= 3;
        return !hasHtml && (phpSignals || manyPhp);
      };
      const combined = `${headerTpl}\n${rowTpl}\n${footerTpl}`;
      if (/<\?(?:php)?/i.test(combined) || looksLikePhpOnly(combined)) {
        templateError = 'Templat yang ditempel masih format PHP (Mikhmon). Di sini hanya mendukung templat HTML + penanda (%username% dan seterusnya).';
      }

      const phone = pickPrintPhone(settings);
      const timeStamp = new Date().toISOString();
      const priceNumber = Number(batch.price || 0);
      const priceText = priceNumber.toLocaleString('id-ID');
      const validityText = formatValidity(batch.validity);

      const parts = [];
      parts.push(stripUnsafe(applyVars(headerTpl, {
        company: escapeHtml(settings.company_header || company()),
        phone: escapeHtml(phone),
        timeStamp: escapeHtml(timeStamp),
        currency: 'Rp',
        validityText: escapeHtml(validityText),
        priceText: escapeHtml(priceText),
        color: colorForVoucherProfile(batch),
        profile_color: colorForVoucherProfile(batch)
      })));

      vouchers.forEach((v, i) => {
        const credential = (String(v.code) === String(v.password))
          ? escapeHtml(String(v.code))
          : `U: ${escapeHtml(v.code)}<br>P: ${escapeHtml(v.password)}`;
        const vars = {
          username: escapeHtml(v.code),
          password: escapeHtml(v.password),
          profile: escapeHtml(batch.profile_name || v.profile_name || ''),
          validity: escapeHtml(batch.validity || ''),
          validityText: escapeHtml(validityText),
          price: escapeHtml(String(priceNumber)),
          priceText: escapeHtml(priceText),
          currency: 'Rp',
          company: escapeHtml(settings.company_header || company()),
          phone: escapeHtml(phone),
          timeStamp: escapeHtml(timeStamp),
          '#': escapeHtml(String(i + 1)),
          qrcode: qrByCode[v.code] ? `<img src="${qrByCode[v.code]}" alt="QR login" style="width:64px;height:64px">` : '',
          login_url: escapeHtml(loginUrl(hotspot.host, v.code, v.password)),
          hotspot_host: escapeHtml(hotspot.host || ''),
          color: colorForVoucherProfile(batch),
          profile_color: colorForVoucherProfile(batch),
          credential
        };
        parts.push(stripUnsafe(applyVars(rowTpl, vars)));
      });

      parts.push(stripUnsafe(applyVars(footerTpl, {
        company: escapeHtml(settings.company_header || company()),
        phone: escapeHtml(phone),
        timeStamp: escapeHtml(timeStamp),
        currency: 'Rp',
        validityText: escapeHtml(validityText),
        priceText: escapeHtml(priceText),
        color: colorForVoucherProfile(batch),
        profile_color: colorForVoucherProfile(batch)
      })));

      renderedHtml = parts.join('\n');
    }
  }

  let finalStyle = style;
  if (finalStyle === 'mks' && !String(renderedHtml||'').trim()) finalStyle = 'cards';
  if (finalStyle === 'template') {
    const s = String(renderedHtml || '').trim();
    if (!s || !/<\s*[a-zA-Z][^>]*>/.test(s) || templateError) {
      renderedHtml = '';
      finalStyle = 'cards';
    }
  }

  // Tandai tepat sebelum halaman dikirim; konflik klaim berarti
  // permintaan lain mendahului, keluaran ini berhenti di
  // konfirmasi cetak ulang (halaman konfirmasi sudah terkirim).
  const printClaim = claimVoucherBatchPrint(
    req, res, batch, 'Cetak', printGuard, vouchers);
  if (!printClaim.proceed) return;
  const printNotices = [];
  if (printGuard.skipped > 0) {
    printNotices.push(`${printGuard.skipped} kode disaring (terpakai/gagal/belum terverifikasi); yang dicetak ${vouchers.length} dari ${printGuard.qtyTotal} voucher diminta.`);
  }
  if (printGuard.onlyUnprinted) {
    printNotices.push(`Hanya ${vouchers.length} voucher belum-ditandai yang dicetak; ${printGuard.printPlan.markedCount} voucher berpenanda sudah-dicetak tidak ikut.`);
  } else if (printGuard.confirmReprint && printGuard.printPlan.markedCount > 0) {
    printNotices.push(`Cetak ulang terkonfirmasi: ${printGuard.printPlan.markedCount} voucher yang sudah berpenanda ikut dicetak lagi.`);
  }
  if (printClaim.warning) printNotices.push(printClaim.warning);
  else printNotices.push(`${vouchers.length} voucher ini sudah ditandai sudah-dicetak; membuka cetak/CSV batch ini lagi akan meminta konfirmasi.`);

  res.render('admin/print_vouchers', {
    title: 'Cetak Voucher',
    company: company(),
    settings,
    batch: { ...batch, validity_label: formatVoucherValidity(batch.validity, { withRaw: false }) },
    vouchers,
    style: finalStyle,
    renderedHtml,
    qrByCode,
    hotspotHost: hotspot.host || '',
    hotspotQrNotice,
    templateError,
    printPhone: pickPrintPhone(settings),
    printColor: colorForVoucherProfile(batch),
    printReadyCount: printGuard.ready,
    printSkippedCount: printGuard.skipped,
    printTotalCount: printGuard.qtyTotal,
    printMarkedCount: printGuard.printPlan.markedCount,
    printOutputCount: vouchers.length,
    printNotice: printNotices.join(' ') || null
  });
});

router.get('/vouchers/batches/:id/export.csv', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('vouchers'), (req, res) => {
  const batchId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
  try { resumeCreatingVoucherBatches(); } catch (_) {}
  const batch = db.prepare(`
    SELECT b.*, r.name AS router_name
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    WHERE b.id = ?
  `).get(batchId);
  if (!batch) return res.status(404).send('Batch tidak ditemukan');

  res.setHeader('Cache-Control', 'private, no-store');
  const allVouchers = voucherBatchPrintRows(batchId).rows;
  // Guard yang sama dengan cetak: batch masih dibuat ditolak,
  // partial/ekspor ulang berpenanda wajib konfirmasi sadar,
  // agar CSV tidak dobel.
  const csvGuard = voucherBatchPrintGuard(req, res, batch, allVouchers, 'CSV');
  if (csvGuard.blocked) return;
  // Harga Rp0/hilang konsisten dengan cetak: ditolak, bukan CSV
  // berharga kosong/Rp0 yang terbaca voucher gratis.
  const price = moneyPolicy.parsePositiveIntMoney(batch.price);
  if (!price) {
    return res.status(409).send('Harga batch belum terbaca atau Rp0; CSV ditolak agar voucher tidak terbaca gratis. Periksa Paket Voucher/batch ini.');
  }
  // CSV hanya voucher SIAP persis sama cetak (filterPrintableVouchers):
  // failed/pending/missing/terpakai/password kosong tidak ikut.
  // Keluaran sesuai rencana penanda (semua siap / hanya belum
  // ditandai / ekspor ulang terkonfirmasi).
  const vouchers = csvGuard.printPlan.selected;
  if (!vouchers.length) {
    return res.status(409).send(csvGuard.onlyUnprinted
      ? 'Semua voucher siap di batch ini sudah berpenanda sudah-dicetak; tidak ada yang belum ditandai untuk diekspor. Ekspor ulang semua hanya lewat konfirmasi ekspor ulang.'
      : 'Tidak ada kode voucher valid siap ekspor di batch ini (' +
        csvGuard.skipped + ' kode disaring karena terpakai/gagal/belum terverifikasi). Sinkronkan batch dulu.');
  }
  res.setHeader('X-Voucher-Csv-Skipped', String(csvGuard.skipped));

  const lines = [];
  lines.push(['code', 'password', 'profile', 'validity', 'price', 'router', 'batch_id', 'created_at', 'used_at', 'status'].map(csvCell).join(','));
  const createdAt = batch.created_at || '';
  const validity = batch.validity || '';
  const routerName = batch.router_name || '';
  for (const v of vouchers) {
    const row = [
      v.code,
      v.password,
      v.profile_name,
      validity,
      price,
      routerName,
      batchId,
      createdAt,
      v.used_at || '',
      v.status || ''
    ].map(csvCell).join(',');
    lines.push(row);
  }
  // Jumlah disaring dinyatakan di berkasnya sendiri (bukan hanya
  // header HTTP yang tidak terlihat sesudah unduh).
  lines.push(`# Ringkasan ekspor batch #${batchId}: ${vouchers.length} voucher diekspor ` +
    `dari ${csvGuard.ready} voucher siap, ` +
    `${csvGuard.skipped} disaring (terpakai/gagal/belum terverifikasi/password kosong) ` +
    `dari ${csvGuard.totalRows} baris batch (${csvGuard.qtyTotal} voucher diminta). ` +
    `Hanya voucher siap yang diekspor, sama seperti cetak.`);
  if (csvGuard.onlyUnprinted) {
    lines.push(`# Hanya voucher belum-ditandai yang diekspor; ` +
      `${csvGuard.printPlan.markedCount} voucher berpenanda sudah-dicetak tidak ikut.`);
  } else if (csvGuard.confirmReprint && csvGuard.printPlan.markedCount > 0) {
    lines.push(`# Ekspor ulang terkonfirmasi: ${csvGuard.printPlan.markedCount} ` +
      `voucher yang sudah berpenanda ikut diekspor lagi.`);
  }
  if (csvGuard.status === 'partial') {
    lines.push(`# PERINGATAN: batch ini selesai sebagian (${csvGuard.ready} dari ${csvGuard.qtyTotal} diminta). ` +
      `Ekspor lagi sesudah voucher gagal dibuat ulang akan mendobel ${csvGuard.ready} voucher ini.`);
  }
  // Tandai tepat sebelum berkas dikirim; konflik klaim berhenti
  // di konfirmasi ekspor ulang, kegagalan penanda dinyatakan
  // di berkasnya sendiri.
  const csvClaim = claimVoucherBatchPrint(
    req, res, batch, 'CSV', csvGuard, vouchers);
  if (!csvClaim.proceed) return;
  lines.push(csvClaim.warning
    ? `# PERINGATAN PENANDA: ${csvClaim.warning}`
    : `# ${vouchers.length} voucher ini sudah ditandai sudah-dicetak; ` +
      `ekspor/cetak batch ini lagi akan meminta konfirmasi.`);

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename=vouchers_batch_${batchId}.csv`);
  res.send(lines.join('\n'));
});

router.get('/api/vouchers/batches', requireAdmin, async (req, res) => {
  resumeCreatingVoucherBatches();
  // Filter router tertentu hanya router itu. Batch legacy tanpa
  // router dihitung terpisah, tidak masuk stok router mana pun.
  const rawRouterId = String(req.query.routerId ?? '').trim();
  if (rawRouterId && rawRouterId !== 'all' && !(Number(rawRouterId) > 0)) {
    return res.status(400).json({ error: 'Filter router tidak valid' });
  }
  const routerId = (rawRouterId && rawRouterId !== 'all')
    ? Number(rawRouterId) : null;
  const q = String(req.query.q || '').trim().slice(0, 80);
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.max(5, Math.min(100, Number(req.query.pageSize) || 20));
  const like = `%${q.replace(/[%_]/g, '')}%`;
  // Pencarian ikut nama seller (Imam 2026-12-28): seller fisik
  // pemilik batch (created_by_agent_id -> agents), bukan hanya
  // ID/profil/pembuat/router.
  const where = `(? IS NULL OR b.router_id = ?)
    AND (? = '' OR b.profile_name LIKE ? OR CAST(b.id AS TEXT) LIKE ?
      OR COALESCE(b.created_by,'') LIKE ? OR COALESCE(r.name,'') LIKE ?
      OR COALESCE(a.name,'') LIKE ? OR COALESCE(a.username,'') LIKE ?)`;
  const params = [routerId, routerId, q, like, like, like, like, like, like];
  const filtered = db.prepare(`
    SELECT COUNT(DISTINCT b.id) AS batches_filtered,
      COUNT(v.id) AS vouchers_filtered,
      SUM(CASE WHEN v.used_at IS NOT NULL OR v.status='used' THEN 1 ELSE 0 END) AS used_filtered,
      SUM(CASE WHEN b.router_id IS NOT NULL
        AND v.used_at IS NULL AND COALESCE(v.status,'') IN ('created','ready','seen','unused')
        THEN 1 ELSE 0 END) AS ready_filtered,
      SUM(CASE WHEN COALESCE(v.status,'') IN ('missing','failed','pending')
        THEN 1 ELSE 0 END) AS unverified_filtered
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    LEFT JOIN agents a ON a.id = b.created_by_agent_id
    LEFT JOIN vouchers v ON v.batch_id = b.id
    WHERE ${where}
  `).get(...params) || {};
  const totalPages = Math.max(1, Math.ceil(Number(filtered.batches_filtered || 0) / pageSize));
  const safePage = Math.min(page, totalPages);
  const rows = db.prepare(`
    SELECT
      b.*,
      r.name AS router_name,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id) AS vouchers_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND (v.used_at IS NOT NULL OR v.status='used')) AS used_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND b.router_id IS NOT NULL AND v.used_at IS NULL
        AND COALESCE(v.status,'') IN ('created','ready','seen','unused')) AS ready_count,
      ${voucherPrintedCountSql()}
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND COALESCE(v.status,'') IN ('missing','failed','pending')) AS unverified_count,
      a.name AS seller_agent_name, a.username AS seller_username,
      (SELECT v.comment FROM vouchers v WHERE v.batch_id = b.id
        AND COALESCE(v.comment,'') <> '' ORDER BY v.id ASC LIMIT 1) AS sample_comment,
      (SELECT MAX(v.last_seen_at) FROM vouchers v WHERE v.batch_id = b.id) AS last_sync_at
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    LEFT JOIN agents a ON a.id = b.created_by_agent_id
    WHERE ${where}
    ORDER BY b.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, (safePage - 1) * pageSize);
  const totals = db.prepare(`
    SELECT
      (SELECT COUNT(1) FROM voucher_batches) AS batches_all,
      (SELECT COUNT(1) FROM vouchers) AS vouchers_all,
      (SELECT COUNT(1) FROM voucher_batches WHERE router_id IS NULL) AS batches_legacy,
      (SELECT COUNT(1) FROM vouchers v JOIN voucher_batches b ON b.id=v.batch_id
        WHERE b.router_id IS NULL) AS vouchers_legacy
  `).get() || {};
  let voucherSource = null;
  let stockRouterId = null;
  try { stockRouterId = voucherDestinationRouterId(req, req.query.destRouterId ?? routerId); } catch (_) {}
  try {
    voucherSource = await Promise.race([
      require('../services/voucherOmzetService').getVoucherSourceSummary({
        routerId: stockRouterId, force: String(req.query.sync || '') === '1'
      }),
      new Promise(resolve => setTimeout(() => resolve(null),
          require('../services/dashboardSnapshotService').VOUCHER_TIMEOUT_MS))
    ]);
  } catch (_) {}
  res.json({
    rows: rows.map(r => ({
      ...r,
      receivable_due: isCashierOnlySession(req) ? 0
        : require('../services/moneyAudit35Service').batchReceivableDue(db, r),
      // Sama APK: pembuat/seller batch tidak bocor ke kasir.
      created_by: isCashierOnlySession(req) ? null : r.created_by,
      // Kolom Seller daftar batch (Imam 2026-12-28): nama seller
      // pemilik, atau null = Stok admin. Kasir tidak melihatnya.
      seller_name: isCashierOnlySession(req) ? null : batchSellerName(r),
      sellerName: isCashierOnlySession(req) ? null : batchSellerName(r),
      seller_agent_name: isCashierOnlySession(req) ? null : (r.seller_agent_name || null),
      seller_username: isCashierOnlySession(req) ? null : (r.seller_username || null),
      sample_comment: isCashierOnlySession(req) ? null : (r.sample_comment || null),
      remaining_count: Math.max(0,
        Number(r.vouchers_count || 0) - Number(r.used_count || 0)),
      last_sync_at_display: r.last_sync_at ? formatBatchCreatedWib(r.last_sync_at) : null,
      router_name: r.router_name || 'Router tidak tercatat',
      legacy: r.router_id === null || r.router_id === undefined,
      status_label: voucherBatchStatusLabel(r),
      validity_label: formatVoucherValidity(r.validity),
      created_at_display: r.created_at ? formatBatchCreatedWib(r.created_at) : '-'
    })),
    routerId,
    q,
    page: safePage,
    pageSize,
    totalPages,
    batchesAll: Number(totals.batches_all || 0),
    vouchersAll: Number(totals.vouchers_all || 0),
    batchesLegacy: Number(totals.batches_legacy || 0),
    vouchersLegacy: Number(totals.vouchers_legacy || 0),
    batchesFiltered: Number(filtered.batches_filtered || 0),
    vouchersFiltered: Number(filtered.vouchers_filtered || 0),
    usedFiltered: Number(filtered.used_filtered || 0),
    readyFiltered: Number(filtered.ready_filtered || 0),
    unverifiedFiltered: Number(filtered.unverified_filtered || 0),
    voucherSource: maskVoucherSourceForCashier(req, voucherSource),
    stockReconciliation: voucherSource && voucherSource.stock ? {
      batch: voucherSource.stock.batchReconciliation || null,
      comment: voucherSource.stock.commentReconciliation || null,
      byComment: isCashierOnlySession(req)
        ? (voucherSource.stock.byComment || []).map(g => ({
          ...g, sellerName: null, comment: '' }))
        : (voucherSource.stock.byComment || [])
    } : null,
    stockRouterId,
    voucherRouters: mikrotikService.voucherRouterInfo().voucherRouters,
    truncated: Number(filtered.batches_filtered || 0) > rows.length,
    meta: { ...moneyPolicy.paginationMeta(Number(filtered.batches_filtered || 0), rows.length),
      page: safePage, pageSize, totalPages }
  });
});

router.get('/api/vouchers/batches/:id', requireAdmin, (req, res) => {
  const batchId = moneyStatus42.strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
  resumeCreatingVoucherBatches();
  const batch = db.prepare(`
    SELECT
      b.*,
      r.name AS router_name,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id) AS vouchers_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND (v.used_at IS NOT NULL OR v.status='used')) AS used_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND b.router_id IS NOT NULL AND v.used_at IS NULL
        AND COALESCE(v.status,'') IN ('created','ready','seen','unused')) AS ready_count,
      ${voucherPrintedCountSql()}
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND COALESCE(v.status,'') IN ('missing','failed','pending')) AS unverified_count,
      a.name AS seller_agent_name, a.username AS seller_username,
      (SELECT v.comment FROM vouchers v WHERE v.batch_id = b.id
        AND COALESCE(v.comment,'') <> '' ORDER BY v.id ASC LIMIT 1) AS sample_comment,
      (SELECT MAX(v.last_seen_at) FROM vouchers v WHERE v.batch_id = b.id) AS last_sync_at
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    LEFT JOIN agents a ON a.id = b.created_by_agent_id
    WHERE b.id = ?
  `).get(batchId);
  if (!batch) return res.status(404).json({ error: 'Batch tidak ditemukan' });
  res.setHeader('Cache-Control', 'private, no-store');

  const detailMarkCols = ensureVoucherPrintMarkColumns(db).ok
    ? ', printed_at, print_count'
    : ', NULL AS printed_at, 0 AS print_count';
  const vouchers = db.prepare(`
    SELECT id, code, password, profile_name, status, used_at, last_seen_comment, last_seen_uptime, last_seen_at${detailMarkCols}
    FROM vouchers
    WHERE batch_id = ?
    ORDER BY code ASC
    LIMIT 2000
  `).all(batchId);
  res.json({
    batch: {
      ...batch,
      receivable_due: isCashierOnlySession(req) ? 0
        : require('../services/moneyAudit35Service').batchReceivableDue(db, batch),
      // Pill Seller + ringkasan Terpakai/Sisa detail (Imam 2026-12-28).
      seller_name: isCashierOnlySession(req) ? null : batchSellerName(batch),
      sellerName: isCashierOnlySession(req) ? null : batchSellerName(batch),
      seller_agent_name: isCashierOnlySession(req) ? null : (batch.seller_agent_name || null),
      seller_username: isCashierOnlySession(req) ? null : (batch.seller_username || null),
      sample_comment: isCashierOnlySession(req) ? null : (batch.sample_comment || null),
      remaining_count: Math.max(0,
        Number(batch.vouchers_count || 0) - Number(batch.used_count || 0)),
      last_sync_at_display: batch.last_sync_at ? formatBatchCreatedWib(batch.last_sync_at) : null,
      router_name: batch.router_name || 'Router tidak tercatat',
      legacy: batch.router_id === null || batch.router_id === undefined,
      status_label: voucherBatchStatusLabel(batch),
      validity_label: formatVoucherValidity(batch.validity),
      created_at_display: batch.created_at ? formatBatchCreatedWib(batch.created_at) : '-'
    },
    vouchers: vouchers.map(v => ({ ...v,
      // Status bahasa jelas sudah/belum terpakai (Imam 2026-12-28),
      // bukan "Terbuat" + Terpakai "-".
      status_label: voucherUsageLabel(v),
      used_at_display: v.used_at ? formatDateWib(v.used_at) : 'Belum terpakai',
      last_seen_at_display: v.last_seen_at ? formatDateWib(v.last_seen_at) : '-' })),
    vouchersTotal: Number(batch.vouchers_count || 0),
    truncated: Number(batch.vouchers_count || 0) > vouchers.length,
    meta: moneyPolicy.paginationMeta(Number(batch.vouchers_count || 0), vouchers.length)
  });
});

router.post('/api/vouchers/batches', requireAdmin, express.json(), async (req, res) => {
  try {
    require('../services/moneyAudit34Service').assertNotMaintenance(db, 'pembuatan voucher batch');
    // Batch baru diarahkan ke MikroTik Voucher mana pun yang dipilih
    // (query/body routerId); kosong/all = Voucher utama. PPPoE hanya
    // dengan konfirmasi jelas sesudah peringatan.
    let routerId;
    try {
      routerId = voucherDestinationRouterId(
        req, req.query.routerId ?? (req.body && req.body.routerId));
    } catch (e) {
      return res.status(400).json({ error: e.message, code: e.code || null });
    }
    const profileName = String(req.body.profile || '').trim();
    const qty = Number(req.body.qty);
    const priceInput = req.body.price;
    if (!profileName) return res.status(400).json({ error: 'Profile wajib diisi' });
    if (!Number.isInteger(qty) || qty < 1 || qty > 5000) {
      return res.status(400).json({ error: 'Jumlah voucher wajib angka bulat 1-5000. Isian tidak diubah diam-diam.' });
    }
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    if (!idemKey) {
      return res.status(400).json({ error: 'Form batch kedaluwarsa. Muat ulang halaman lalu coba lagi.', code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    const idemScope = 'web-voucher-batch:' + idemKey;
    req._voucherBatchIdemScope = idemScope;
    req._voucherBatchIdemOwned = false;
    {
      // Klaim pending >15 menit tanpa beginEffect/batch dan
      // request pemiliknya tidak jalan lagi diambil alih retry
      // ini (tidak 409 selamanya); klaim uncertain tidak diambil
      // alih karena batch mungkin sudah ada (anti-dobel).
      const claim = voucherBatchWorker.claimBatchIdempotency(
        moneyIdemStore, idemScope,
        [req.query.routerId || req.body.routerId || '', profileName, qty, req.body.sellerId || '',
         req.body.prefix || '', req.body.codeLength || '', req.body.charset || '',
         req.body.mode || '', req.body.price || '',
         req.body.confirmWeakVoucherCode ? 'weak-ok' : ''].join(':'),
        { activeScopes: activeVoucherBatchIdemScopes });
      if (claim.state === 'done') {
        const dupBatchId = Number(claim.result?.batchId || claim.result?.data?.batchId || 0);
        if (dupBatchId) createVoucherBatchAsync(dupBatchId).catch(() => {});
        return res.json({ ...claim.result, duplicate: true });
      }
      if (claim.state === 'pending') {
        resumeCreatingVoucherBatches();
        return res.status(409).json({ error: 'Batch ini sedang dibuat / hasilnya belum pasti. Tunggu dan periksa daftar batch, jangan buat lagi (timeout tidak membuat batch dobel).' });
      }
      if (claim.state === 'conflict') {
        return res.status(409).json({ error: 'Form batch berubah. Muat ulang halaman lalu coba lagi.' });
      }
      if (claim.state === 'new') {
        req._voucherBatchIdemOwned = true;
        activeVoucherBatchIdemScopes.add(idemScope);
      }
    }
    req._voucherBatchEffectDone = false;

    const profiles = await mikrotikService.getHotspotUserProfiles(routerId);
    const matchingProfiles = (Array.isArray(profiles) ? profiles : [])
      .filter(p => String((p && p.name) || '').trim() === profileName);
    if (!matchingProfiles.length) { if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'validasi batch gagal sebelum batch dibuat'); return res.status(400).json({ error: 'Profile Hotspot tidak ditemukan di router tujuan. Pilih profile dari router itu.' }); }

    // Fondasi batch admin WAJIB Remove & Record (remc) utuh.
    // Profil yang sudah remc dipilih apa adanya; profil lama
    // rem/ntc/ntfc/meta saja diperbaiki OTOMATIS sesudah semua
    // validasi batch lolos (di bawah, sebelum batch/user dibuat),
    // tanpa dialog konfirmasi. Voucher lama tidak diubah.
    let profile = matchingProfiles.find(
      candidate => guardVoucherBatchProfileFoundation(candidate).ok)
      || matchingProfiles[0];

    // Metadata efektif satu sumber dengan tampilan/Paket Voucher
    // untuk harga/durasi batch; fondasi di atas sudah terbukti
    // dari on-login profil terpilih ini.
    let pkg = null;
    try {
      pkg = db.prepare(`
        SELECT price, validity, prefix, code_length, charset, is_active
        FROM voucher_packages
        WHERE router_id = ? AND profile_name = ?
      `).get(routerId, profileName) || null;
    } catch (_) {}
    if (pkg && !moneyStatus42.isMoneyBooleanTrue(pkg.is_active)) { /* Audit45 #2 */ if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'validasi batch gagal sebelum batch dibuat'); return res.status(400).json({ error: 'Paket voucher nonaktif tidak bisa digenerate. Aktifkan paket dulu bila memang akan dijual.' }); }
    const meta = resolveVoucherProfileMetadata(profile, pkg);
    if (!meta || !meta.validity) { if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'validasi batch gagal sebelum batch dibuat'); return res.status(400).json({ error: 'Profile belum memiliki metadata harga/durasi di MikroTik maupun Paket Voucher. Sinkronkan Paket Voucher dari MikroTik lalu coba lagi.' }); }
    const mode = String(req.body.mode || 'voucher').trim().toLowerCase();
    if (!['voucher', 'member'].includes(mode)) {
      if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'validasi batch gagal sebelum batch dibuat'); return res.status(400).json({ error: 'Mode voucher tidak valid' });
    }
    // Panjang/prefix/charset SATU sumber dengan API
    // (resolveVoucherCodeOptions): total kode tepat codeLength,
    // charset APK alphanumeric_* juga diterima, prefix >= panjang
    // ditolak. Hanya Angka panjang 8 = 8 digit penuh; awalan paket
    // lama 7h tidak dipaksakan.
    let codeOpts;
    try {
      codeOpts = resolveVoucherCodeOptions(req.body, pkg);
    } catch (codeOptErr) {
      if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'opsi kode ditolak sebelum batch dibuat');
      return res.status(codeOptErr.statusCode || 400).json({ error: codeOptErr.message });
    }
    const cleanPrefix = codeOpts.prefix;
    const codeLength = codeOpts.codeLength;
    const charset = codeOpts.charset;
    // Batch admin berinti di bawah minimum: peringatan + konfirmasi
    // eksplisit wajib, tidak diam-diam dibuatkan kode mudah ditebak
    // dan tidak diam-diam diperpanjang.
    // Fingerprint terikat opsi EFEKTIF (sama API/APK audit15):
    // flag konfirmasi lama tidak mengonfirmasi opsi berbeda.
    const weakFingerprint = crypto.createHash('sha256')
      .update(JSON.stringify([
        String(routerId ?? ''), profileName,
        String(codeOpts.prefix || ''), Number(codeOpts.codeLength) || 0,
        String(codeOpts.charset || ''), Number(codeOpts.coreLength) || 0,
        Number(codeOpts.minCoreLength) || 0, ''
      ]), 'utf8').digest('hex').slice(0, 32);
    const weakFlag = req.body.confirmWeakVoucherCode === true ||
      req.body.confirmWeakVoucherCode === 'true' ||
      req.body.confirmWeakVoucherCode === 1 ||
      req.body.confirmWeakVoucherCode === '1';
    const weakConfirmed = weakFlag &&
      String(req.body.confirmWeakVoucherFingerprint || '') === weakFingerprint;
    if (codeOpts.weakCore && !weakConfirmed) {
      if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'batch inti lemah belum dikonfirmasi, belum ada efek');
      return res.status(409).json({
        error: `Peringatan: inti acak kode hanya ${codeOpts.coreLength} karakter (minimum aman ${codeOpts.minCoreLength} untuk charset ini) sehingga mudah ditebak. Perpanjang kode/kurangi prefix, atau kirim ulang dengan konfirmasi yang sama bila memang disengaja.`,
        code: 'WEAK_VOUCHER_CODE_CONFIRM_REQUIRED',
        confirmFingerprint: weakFingerprint,
        coreLength: codeOpts.coreLength,
        minCoreLength: codeOpts.minCoreLength
      });
    }

    const createdBy = req.session?.isAdmin ? (req.session.adminUser || 'admin') : (req.session.cashierName || 'kasir');
    let price = Number(meta.price || 0);
    if (priceInput !== undefined && priceInput !== null && String(priceInput).trim() !== '') {
      const p = Number(priceInput);
      if (!Number.isInteger(p) || p <= 0 || p > 100000000) {
        if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'harga batch tidak valid');
        return res.status(400).json({ error: 'Harga voucher wajib angka bulat Rp1..100.000.000.' });
      }
      // Audit32: override harga client beda paket wajib alasan.
      if (p !== price && String(req.body.price_override_reason || '').trim().length < 3) {
        if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'override harga tanpa alasan');
        return res.status(400).json({ error: 'Harga beda dari paket wajib alasan override (price_override_reason).' });
      }
      price = p;
    }
    if (!Number.isInteger(price) || price <= 0) {
      if (req._voucherBatchIdemScope) moneyIdemStore.release(req._voucherBatchIdemScope);
      return res.status(400).json({ error: 'Harga profile/paket voucher belum terbaca atau Rp0. Batch tidak dibuat; periksa Paket Voucher.' });
    }

    // Batch fisik untuk seller: comment adalah ciri omzetnya.
    // Format persis pola Mikhmon existing Imam:
    // vc-<batch>-MM.DD.YY-<seller> <durasi>, mis.
    // vc-9-12.22.26-Adhar 7h (filter Mikhmon: 7-Jam [5]). Tanpa seller, pemiliknya
    // admin pembuat, tetap terbaca filter Comment Mikhmon.
    let commentOwner = createdBy;
    const sellerId = (req.body.sellerId === undefined || req.body.sellerId === null ||
      req.body.sellerId === '' || req.body.sellerId === 0 || req.body.sellerId === '0')
      ? 0 : (moneyStatus42.strictPositiveId44(req.body.sellerId) ?? -1); // Audit46 #7
    if (sellerId < 0) { if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'ID seller tidak valid'); return res.status(400).json({ error: 'ID seller tidak valid' }); }
    if (sellerId > 0) {
      const seller = db.prepare(
        `SELECT id, name, username FROM agents WHERE id = ? AND ${moneyStatus42.moneyBooleanSql('is_active', { nullAs: true })}` /* Audit45 #2 */
      ).get(sellerId);
      if (!seller) { if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'validasi batch gagal sebelum batch dibuat'); return res.status(400).json({ error: 'Seller fisik tidak ditemukan / nonaktif' }); }
      commentOwner = String(seller.name || seller.username || '').trim();
    }

    // Semua validasi lolos: pastikan fondasi remc otomatis.
    // Gagal = batch/user belum dibuat, kunci dilepas, error jelas.
    let foundationResult;
    try {
      foundationResult = await ensureFoundationForAdmin(
        req, profile, routerId, pkg);
      profile = foundationResult.profile || profile;
    } catch (foundationErr) {
      if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'perbaikan fondasi otomatis gagal sebelum batch/user dibuat');
      return res.status(foundationErr.statusCode || 502).json({
        error: foundationErr.message,
        code: foundationErr.code || 'VOUCHER_PROFILE_FOUNDATION_AUTO_FIX_FAILED',
        profile: profileName
      });
    }

    if (req._voucherBatchIdemScope) moneyIdemStore.beginEffect(req._voucherBatchIdemScope);
    const insertBatch = db.prepare(`
      INSERT INTO voucher_batches (router_id, profile_name, qty_total, qty_created, qty_failed, price, validity, prefix, code_length, status, created_by, mode, charset)
      VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, 'creating', ?, ?, ?)
    `);
    const batchRes = insertBatch.run(routerId, profileName, qty, price, meta.validity || '', cleanPrefix, codeLength, createdBy, mode, charset);
    // Audit32: batch atas nama seller = fisik/manual BELUM setor,
    // bukan omzet lunas; saldo seller tidak didebit diam-diam.
    try {
      require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db);
      // Snapshot harga beli piutang terpisah dari harga cetak/jual
      // (batch.price): custom seller bila ada, selain itu Harga
      // Utama/Mikhmon; override manual beralasan menang. Kolom
      // aditif, batch lama NULL tidak diubah.
      try { db.prepare('ALTER TABLE voucher_batches ADD COLUMN unit_cost INTEGER').run(); } catch (_) {}
      let unitCost = null;
      if (sellerId > 0) {
        const overridden = priceInput !== undefined && priceInput !== null &&
          String(priceInput).trim() !== '' && price !== Number(meta.price || 0);
        unitCost = overridden ? price
          : require('../services/agentService')
            .getSellerPhysicalUnitPrice(sellerId, routerId, profileName).unitPrice;
      }
      db.prepare('UPDATE voucher_batches SET settlement_status=?, created_by_agent_id=?, unit_cost=? WHERE id=?')
        .run(sellerId > 0 ? 'physical_unsettled' : 'admin_stock', sellerId > 0 ? sellerId : null, unitCost, batchRes.lastInsertRowid);
    } catch (_) {}
    const batchId = Number(batchRes.lastInsertRowid);
    const comment = buildMikhmonVoucherComment({
      batchId, owner: commentOwner, validity: meta.validity
    });

    const insertVoucher = db.prepare(`
      INSERT INTO vouchers (batch_id, router_id, code, password, profile_name, comment, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `);

    const exists = db.prepare('SELECT 1 FROM vouchers WHERE router_id IS ? AND code = ? LIMIT 1');
    const codes = new Set();
    const makeCode = () => {
      const coreLen = codeLength - cleanPrefix.length; // total tepat codeLength
      const userCode = cleanPrefix + genCode(coreLen, charset);
      let passCode = userCode;
      if (mode === 'member') {
        passCode = genCode(coreLen, charset);
      }
      return { userCode, passCode };
    };

    // Batas percobaan: ruang kode habis = ditolak jujur (400),
    // batch kosong dibuang + kunci idempotency dilepas catch.
    let initialVouchers;
    try {
      initialVouchers = generateUniqueVoucherCodes({
        qty, makeCode,
        exists: (code) => Boolean(exists.get(routerId, code))
      });
    } catch (codeErr) {
      try { db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId); } catch (_) {}
      if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'ruang kode habis, batch kosong dibuang, belum ada user MikroTik');
      return res.status(codeErr.statusCode || 400).json({ error: codeErr.message });
    }

    const tx = db.transaction((items) => {
      for (const c of items) {
        insertVoucher.run(batchId, routerId, c.userCode, c.passCode, profileName, comment);
      }
    });
    try {
      tx(initialVouchers);
    } catch (txErr) {
      try { db.prepare('DELETE FROM vouchers WHERE batch_id = ?').run(batchId); } catch (_) {}
      try { db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId); } catch (_) {}
      if (req._voucherBatchIdemScope) moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'transaksi voucher rollback dan batch dibuang, belum ada user MikroTik');
      throw txErr;
    }
    req._voucherBatchEffectDone = true;
    if (req._voucherBatchIdemScope) moneyIdemStore.complete(req._voucherBatchIdemScope,
      { success: true, batchId, routerId, comment });

    setImmediate(() => {
      createVoucherBatchAsync(batchId).catch(e => logger.error('[VoucherBatch] Error: ' + (e?.message || e)));
    });

    const destRouter = db.prepare('SELECT id, name FROM routers WHERE id = ?').get(routerId);
    const payload = {
      success: true, batchId, routerId,
      routerName: destRouter ? destRouter.name : null, comment,
      foundationFixed: !!(foundationResult && foundationResult.fixed),
      foundationAuditRecorded: foundationResult
        ? foundationResult.auditRecorded : null
    };
    if (req._voucherBatchIdemScope) moneyIdemStore.complete(req._voucherBatchIdemScope, payload);
    res.json(payload);
  } catch (e) {
    if (req._voucherBatchEffectDone) {
      return res.json({ success: true, message: 'Batch sudah tersimpan dan sedang disinkronkan. Jangan buat lagi; periksa daftar batch.' });
    }
    if (req._voucherBatchIdemScope && definiteNoEffectError(e)) {
      moneyIdemStore.releaseProvenNoEffect(req._voucherBatchIdemScope, 'penolakan sebelum efek: ' + e.message);
    }
    res.status(500).json({ error: e.message });
  } finally {
    // Hanya pemilik klaim yang melepas penanda aktifnya; request
    // duplikat tidak boleh membuka jalan takeover klaim yang
    // request aslinya masih berjalan.
    if (req._voucherBatchIdemOwned && req._voucherBatchIdemScope) {
      activeVoucherBatchIdemScopes.delete(req._voucherBatchIdemScope);
    }
  }
});

router.post('/api/vouchers/batches/:id/retry-failed', requireAdmin, async (req, res) => {
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'buat ulang voucher gagal');
    const batchId = customerSvc.strictPositiveId(req.params.id);
    if (batchId === null) return res.status(400).json({ error: 'Batch ID wajib angka bulat positif' });
    const batch = db.prepare('SELECT * FROM voucher_batches WHERE id = ?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch tidak ditemukan' });
    if (String(batch.status || '') === 'creating') {
      return res.status(409).json({ error: 'Batch sedang dibuat; tunggu selesai.' });
    }
    const failed = db.prepare(
      `SELECT COUNT(*) c FROM vouchers WHERE batch_id=?
         AND used_at IS NULL
         AND LOWER(TRIM(COALESCE(status,''))) IN ('failed','missing')`
    ).get(batchId).c;
    if (!failed) return res.json({ success: true, batchId, retried: 0, message: 'Tidak ada voucher gagal di batch ini.' });
    // Buat ulang membuat user voucher baru, jadi fondasi remc
    // dipastikan lagi persis generate batch: profil lama
    // diperbaiki OTOMATIS tanpa konfirmasi sebelum status/user
    // disentuh. Gagal perbaikan = batch/voucher lama utuh.
    let retryRouterId;
    try {
      retryRouterId = voucherDestinationRouterId(
        req, batch.router_id ?? req.query.routerId);
    } catch (e) {
      return res.status(400).json({ error: e.message, code: e.code || null });
    }
    let retryProfiles;
    try {
      retryProfiles = await mikrotikService.getHotspotUserProfiles(retryRouterId);
    } catch (e) {
      return res.status(502).json({
        error: 'Profil hotspot router batch belum terbaca (' + e.message
          + '); buat ulang ditahan, tidak ada user voucher yang dibuat. Coba lagi sesudah MikroTik terbaca.',
        code: 'VOUCHER_PROFILE_UNREADABLE' });
    }
    const retryCandidates = (Array.isArray(retryProfiles) ? retryProfiles : [])
      .filter(p => String((p && p.name) || '').trim()
        === String(batch.profile_name || '').trim());
    if (!retryCandidates.length) {
      return res.status(400).json({
        error: `Profil "${batch.profile_name}" tidak ditemukan di router batch ini. Buat ulang ditahan dan tidak ada user voucher yang dibuat; voucher lama tidak diubah.`,
        code: 'VOUCHER_PROFILE_NOT_FOUND' });
    }
    const retryProfile = retryCandidates.find(
      candidate => guardVoucherBatchProfileFoundation(candidate).ok)
      || retryCandidates[0];
    let retryPkg = null;
    try {
      retryPkg = db.prepare(`
        SELECT price, validity, prefix, code_length, charset, is_active
        FROM voucher_packages WHERE router_id = ? AND profile_name = ?
      `).get(retryRouterId, batch.profile_name) || null;
    } catch (_) {}
    let retryFoundation;
    try {
      retryFoundation = await ensureFoundationForAdmin(
        req, retryProfile, retryRouterId, retryPkg);
    } catch (foundationErr) {
      return res.status(foundationErr.statusCode || 502).json({
        error: foundationErr.message,
        code: foundationErr.code || 'VOUCHER_PROFILE_FOUNDATION_AUTO_FIX_FAILED',
        profile: batch.profile_name });
    }
    db.prepare("UPDATE voucher_batches SET status='creating' WHERE id=?").run(batchId);
    setImmediate(() => createVoucherBatchAsync(batchId, { includeFailed: true })
      .catch(e => logger.error('[VoucherBatch] Buat ulang gagal: ' + (e?.message || e))));
    return res.json({ success: true, batchId, retried: failed,
      foundationFixed: !!(retryFoundation && retryFoundation.fixed),
      message: failed + ' voucher gagal sedang dibuat ulang dalam batch yang sama.' });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

router.post('/api/vouchers/batches/:id/sync', requireAdmin, async (req, res) => {
  try {
    // Audit41: sync mengubah status used/missing (= omzet) dan
    // comment MikroTik; ditahan selama maintenance restore.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'sinkron batch voucher');
    const batchId = customerSvc.strictPositiveId(req.params.id);
    if (batchId === null) return res.status(400).json({ error: 'Batch ID wajib angka bulat positif' });
    const batch = db.prepare('SELECT * FROM voucher_batches WHERE id = ?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch tidak ditemukan' });
    if (String(batch.status || '') === 'creating') {
      return res.status(409).json({ error: 'Batch sedang dibuat; sinkron ditahan agar antrean tidak rusak. Tunggu selesai lalu sinkron.' });
    }

    // Batch legacy router_id NULL: tanya router Voucher nyata (atau
    // router terpilih di halaman), BUKAN router bawaan/settings lama
    // yang bisa jadi PPPoE — salah router membuat semua voucher
    // tertandai missing. Tanpa router yang jelas, berhenti jujur.
    let routerId;
    try {
      // Router batch adalah patokan; filter halaman tidak boleh
      // memindahkan batch router lain jadi missing/router salah.
      routerId = voucherDestinationRouterId(
        req, batch.router_id ?? req.query.routerId);
    } catch (e) {
      return res.status(400).json({ error: e.message, code: e.code || null });
    }
    const users = await mikrotikService.getHotspotUsers(routerId);
    const list = db.prepare('SELECT id, code, password, status, used_at, comment FROM vouchers WHERE batch_id = ?').all(batchId);
    // Kode+profile harus cocok; profile suspended/beda, user disabled,
    // kode ganda, dan voucher used yang sudah hilang dari MikroTik
    // tidak mengacaukan status (utils/voucherBatchSync.js).
    const { actions, counts } = classifyBatchSync(list, users, batch.profile_name);

    // Perbaiki comment batch lama yang terlanjur salah di MikroTik
    // (mis. batch ADHAR terbaca vc-Cyber 7h) saat Imam pencet
    // Sinkron: comment disamakan format Mikhmon dari seller
    // tersimpan batch (created_by_agent_id). Hanya voucher belum
    // terpakai + kode unik + profil sama; comment voucher terpakai
    // (tanggal kedaluwarsa Mikhmon) tidak ditimpa. Comment vc-
    // batch lain / seller lain TIDAK ditimpa (ciri omzet pemiliknya;
    // menimpanya memindahkan atribusi diam-diam) — dilewati dan
    // dihitung jujur di hasil sinkron.
    let commentRepaired = 0;
    let commentRepairFailed = 0;
    let commentRepairSkippedForeign = 0;
    let batchSellerName = null;
    if (batch.created_by_agent_id) {
      try {
        const sellerRow = db.prepare(
          'SELECT name, username FROM agents WHERE id = ?')
          .get(batch.created_by_agent_id);
        if (sellerRow) {
          batchSellerName = String(sellerRow.name
            || sellerRow.username || '').trim() || null;
        }
      } catch (_) {}
    }
    const usersByCode = new Map();
    const duplicateCodes = new Set();
    for (const u of (Array.isArray(users) ? users : [])) {
      const code = String((u && u.name) || '');
      if (!code) continue;
      if (usersByCode.has(code)) duplicateCodes.add(code);
      else usersByCode.set(code, u);
    }
    const voucherById = new Map(list.map(v => [Number(v.id), v]));
    for (const a of actions) {
      if (a.action !== 'seen' && a.action !== 'healed') continue;
      const voucher = voucherById.get(Number(a.id));
      if (!voucher || duplicateCodes.has(String(voucher.code || ''))) continue;
      const user = usersByCode.get(String(voucher.code || ''));
      const userId = user && (user.id || user['.id']);
      if (!userId) continue;
      const desiredOwner = trustedBatchCommentOwner({
        batch, storedComment: voucher.comment,
        sellerName: batchSellerName });
      const desired = desiredOwner ? buildMikhmonVoucherComment({
        batchId, date: batch.created_at,
        owner: desiredOwner,
        validity: batch.validity
      }) : '';
      const currentComment = String(user.comment || '').trim();
      const decision = decideBatchCommentRepair({
        batchId, currentComment, desiredComment: desired,
        desiredOwner, createdBy: batch.created_by });
      if (decision.action === 'keep') {
        if (String(voucher.comment || '').trim() !== desired) {
          try { db.prepare('UPDATE vouchers SET comment = ? WHERE id = ? AND batch_id = ?').run(desired, voucher.id, batchId); } catch (_) {}
        }
        continue;
      }
      if (decision.action !== 'repair') {
        if (decision.reason === 'foreign_batch'
            || decision.reason === 'foreign_seller') {
          commentRepairSkippedForeign++;
        }
        // Comment MikroTik + comment tercatat dibiarkan apa
        // adanya; last_seen_comment tetap mencatat yang nyata.
        continue;
      }
      try {
        await mikrotikService.updateHotspotUser(userId, { comment: desired }, routerId);
        db.prepare('UPDATE vouchers SET comment = ? WHERE id = ? AND batch_id = ?').run(desired, voucher.id, batchId);
        a.comment = desired;
        commentRepaired++;
      } catch (_) {
        commentRepairFailed++;
      }
    }

    // Audit41: update hanya baris batch ini + status ternormalisasi;
    // voucher yang berubah/terhapus selama fetch MikroTik tidak
    // ditimpa buta (used lama tidak turun, batch lain tidak kena).
    const updSeen = db.prepare("UPDATE vouchers SET last_seen_comment=?, last_seen_uptime=?, last_seen_at=(NOW_LOCAL()) WHERE id=? AND batch_id=?");
    const markUsed = db.prepare("UPDATE vouchers SET used_at=(NOW_LOCAL()), status='used', last_seen_comment=?, last_seen_uptime=?, last_seen_at=(NOW_LOCAL()) WHERE id=? AND batch_id=? AND used_at IS NULL AND LOWER(TRIM(COALESCE(status,''))) <> 'used'");
    const markMissing = db.prepare("UPDATE vouchers SET status='missing', last_seen_at=(NOW_LOCAL()) WHERE id=? AND batch_id=? AND used_at IS NULL AND LOWER(TRIM(COALESCE(status,''))) <> 'used'");

    // Catatan router batch legacy hanya dipindah bila user di
    // router ini terbukti milik batch ini (comment vc-<batch>-/
    // comment tercatat), bukan sekadar kode+profile sama.
    if ((counts.seen + counts.usedNew) > 0 && !batch.router_id
        && String(batch.router_id ?? '') !== String(routerId)
        && hasBatchOwnershipEvidence(actions, list, users, batchId)) {
      try {
        db.prepare('UPDATE voucher_batches SET router_id = ? WHERE id = ?').run(routerId, batchId);
        db.prepare('UPDATE vouchers SET router_id = ? WHERE batch_id = ?').run(routerId, batchId);
      } catch (_) {}
    }
    const markHealed = db.prepare("UPDATE vouchers SET status='created', last_seen_comment=?, last_seen_uptime=?, last_seen_at=(NOW_LOCAL()) WHERE id=? AND batch_id=? AND used_at IS NULL");
    const markBlocked = db.prepare("UPDATE vouchers SET status='blocked', last_seen_at=(NOW_LOCAL()) WHERE id=? AND batch_id=? AND used_at IS NULL AND LOWER(TRIM(COALESCE(status,''))) <> 'used'");
    const tx = db.transaction(() => {
      for (const a of actions) {
        if (a.action === 'used') markUsed.run(a.comment, a.uptime, a.id, batchId);
        else if (a.action === 'missing') markMissing.run(a.id, batchId);
        else if (a.action === 'healed') markHealed.run(a.comment, a.uptime, a.id, batchId);
        else if (a.action === 'seen') updSeen.run(a.comment, a.uptime, a.id, batchId);
        else if (a.action === 'blocked') markBlocked.run(a.id, batchId);
        // 'keep': status & used_at dibiarkan apa adanya.
      }
    });
    tx();
    try { voucherBatchWorker.recountBatch(db, batchId); } catch (_) {}
    let receivable = null;
    try { receivable = require('../utils/voucherSourceSummary').reopenSettledBatchReceivable(db, batchId); } catch (_) {}
    try { require('../services/auditTrailService').logAuditTrail({
      action: 'VOUCHER_BATCH_SYNC', entity_type: 'voucher_batch',
      entity_id: String(batchId), actor_type: 'admin',
      actor_name: req.session?.adminUser || 'Admin',
      details: { routerId, total: counts.total, usedNew: counts.usedNew,
        missing: counts.missing, profileMismatch: counts.profileMismatch,
        disabled: counts.disabled, duplicates: counts.duplicates,
        keptUsed: counts.keptUsed, blocked: counts.blocked || 0, commentRepaired, commentRepairFailed, commentRepairSkippedForeign } }); } catch (_) {}

    res.json({
      success: true, routerId,
      usedNew: counts.usedNew, missing: counts.missing, total: counts.total,
      profileMismatch: counts.profileMismatch, disabled: counts.disabled,
      duplicates: counts.duplicates, keptUsed: counts.keptUsed,
      passwordMismatch: counts.passwordMismatch || 0, healed: counts.healed || 0, blocked: counts.blocked || 0,
      commentRepaired, commentRepairFailed, commentRepairSkippedForeign,
      receivableReopened: !!(receivable && receivable.reopened),
      receivableDue: receivable ? receivable.amountDue : null
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/vouchers/batches/:id/delete-progress', requireAdmin, (req, res) => {
  const batchId = customerSvc.strictPositiveId(req.params.id);
  if (batchId === null) return res.status(400).json({ success: false, error: 'Batch ID wajib angka bulat positif' });
  const progress = getVoucherBatchDeleteProgress(batchId);
  res.json({ success: true, running: !!progress, progress });
});

router.post('/api/vouchers/batches/:id/delete', requireAdmin, express.json(), async (req, res) => {
  try {
    const batchId = customerSvc.strictPositiveId(req.params.id);
    if (batchId === null) return res.status(400).json({ success: false, error: 'Batch ID wajib angka bulat positif' });

    const batch = db.prepare('SELECT * FROM voucher_batches WHERE id = ?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch tidak ditemukan' });
    if (String(batch.status) === 'creating') {
      return res.status(400).json({ error: 'Batch sedang diproses (creating). Silakan tunggu hingga selesai.' });
    }

    const stats = db.prepare(`
      SELECT
        (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = ?) AS total,
        (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = ? AND (v.used_at IS NOT NULL OR v.status='used')) AS used
    `).get(batchId, batchId);
    // Audit32: hapus batch wajib alasan; ada voucher terpakai =
    // riwayat omzet ikut hilang, wajib konfirmasi eksplisit.
    const deleteReason = String(req.body?.reason || req.query.reason || '').trim();
    if (deleteReason.length < 3)
      return res.status(400).json({ error: 'Alasan hapus batch wajib diisi (minimal 3 karakter).' });
    if (Number(stats?.used || 0) > 0 &&
        !['1', 'true', 'yes'].includes(String(req.body?.confirm_used || '').trim().toLowerCase())) {
      return res.status(409).json({ error: `Batch punya ${stats.used} voucher TERPAKAI; menghapusnya menghapus riwayat omzet. Centang persetujuan penghapusan riwayat omzet di dialog bila memang disengaja.`,
        code: 'BATCH_USED_CONFIRM_REQUIRED', usedCount: stats.used });
    }
    require('../services/moneyAudit34Service').assertNotMaintenance(db, 'hapus batch voucher');
    const m35del = require('../services/moneyAudit35Service');
    const receivableDue35 = m35del.batchReceivableDue(db, batch);
    const recvDec35 = m35del.batchDeleteReceivableDecision({
      receivableDue: receivableDue35,
      confirmReceivableWriteOff: ['1','true','yes'].includes(
        String(req.body?.confirm_receivable_writeoff || '').toLowerCase()) });
    if (!recvDec35.ok)
      return res.status(409).json({ error: recvDec35.message, code: 'BATCH_RECEIVABLE_WRITEOFF_CONFIRM_REQUIRED', needsConfirm: true, receivableDue: receivableDue35 });
    const vouchers = db.prepare('SELECT id, code, password, comment, last_seen_comment, last_seen_uptime, profile_name, router_id, status, used_at FROM vouchers WHERE batch_id = ? ORDER BY id ASC').all(batchId);
    let routerId;
    try {
      routerId = voucherDestinationRouterId(req, batch.router_id ?? req.query.routerId);
    } catch (e) {
      return res.status(400).json({ error: e.message, code: e.code || null });
    }
    // Audit34 S25: sinkron/cek MikroTik dulu; terpakai di MikroTik
    // walau DB masih 'created' wajib konfirmasi risiko. Bacaan
    // segar ini SEKALIGUS bacaan awal penghapusan (initialUsers)
    // agar daftar user ribuan tidak dibaca berulang.
    let initialUsers34 = null;
    try {
      const users34 = await mikrotikService.getHotspotUsers(routerId, { force: true });
      initialUsers34 = users34;
      const { classifyBatchSync } = require('../utils/voucherBatchSync');
      const sync34 = classifyBatchSync(vouchers, users34, batch.profile_name);
      const usedMikrotik = sync34.counts.usedNew + sync34.counts.keptUsed;
      const decision34 = require('../services/moneyAudit34Service').batchDeleteDecision({
        mikrotikSynced: true, usedCount: usedMikrotik,
        confirmRisk: ['1', 'true', 'yes'].includes(String(req.body?.confirm_used || '').trim().toLowerCase()) });
      if (!decision34.ok) return res.status(409).json({ error: decision34.message,
        code: 'BATCH_USED_MIKROTIK_CONFIRM_REQUIRED', usedCount: usedMikrotik });
    } catch (e) {
      if (e && e.code === 'BATCH_USED_MIKROTIK_CONFIRM_REQUIRED') throw e;
      return res.status(502).json({ error: 'Status MikroTik batch belum tersinkron (' + e.message + '); hapus berhenti, coba lagi sesudah MikroTik terbaca.' });
    }

    // User hotspot MikroTik tujuan dihapus + diverifikasi hilang
    // dulu. Gagal/ambigu/masih tersisa: batch Billing TIDAK
    // dihapus dan tidak diklaim terhapus; retry aman.
    let mikrotikResult;
    try {
      mikrotikResult = await deleteVoucherBatchUsers({
        batch, vouchers, routerId, mikrotik: mikrotikService, initialUsers: initialUsers34,
        // Voucher terpakai comment-nya berubah jadi kedaluwarsa
        // Mikhmon; centang terpakai = bukti, jangan menghambat.
        confirmUsed: ['1', 'true', 'yes'].includes(
          String(req.body?.confirm_used || '').trim().toLowerCase()),
        confirmSkipForeign: ['1', 'true', 'yes'].includes(
          String(req.body?.confirm_skip_foreign || '').trim().toLowerCase())
      });
    } catch (e) {
      if (e && e.code === 'VOUCHER_BATCH_DELETE_IN_PROGRESS') {
        return res.status(409).json({ error: e.message, code: e.code,
          details: e.details || null });
      }
      if (e && e.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED') {
        return res.status(409).json({
          error: e.message, code: e.code, needsConfirm: true,
          foreignCodes: (e.details && e.details.foreignCodes) || [],
          details: e.details || null
        });
      }
      return res.status(502).json({
        error: e.message, code: e.code || 'VOUCHER_BATCH_DELETE_FAILED',
        details: e.details || null
      });
    }

    if (mikrotikResult.schedulerVerified === false ||
        mikrotikResult.sessionVerified === false) {
      return res.status(502).json({
        error: 'User MikroTik batch sudah dibersihkan, tetapi ' +
          'scheduler monitor/sesi voucher belum terverifikasi bersih; ' +
          'batch Billing belum dihapus. Coba hapus lagi.',
        code: 'VOUCHER_SCHEDULER_UNVERIFIED',
        details: { scheduler: mikrotikResult.scheduler || null,
          sessions: mikrotikResult.sessions || null }
      });
    }
    // Piutang dicatat di transaksi akhir yang sama dengan hapus
    // batch: gagal di langkah akhir = catatan piutang ikut
    // batal, tidak ada piutang hilang padahal batch masih ada.
    // Dedupe anti-dobel recordBatchReceivableWriteOff tetap.
    db.transaction(() => {
      if (receivableDue35 > 0) {
        m35del.recordBatchReceivableWriteOff(db, { batch,
          actor: { type: sessionRole(req) || 'admin', name: resolvePaidByName(req, 'Admin') },
          reason: deleteReason });
      }
      try { require('../services/auditTrailService').logAuditTrail({
        action: 'DELETE_VOUCHER_BATCH', entity_type: 'voucher_batch', entity_id: String(batchId),
        actor_type: sessionRole(req) || 'admin', actor_name: resolvePaidByName(req, 'Admin'),
        details: { reason: deleteReason, profile: batch.profile_name, routerId: batch.router_id,
          total: stats?.total || 0, used: stats?.used || 0,
          schedulerDeleted: mikrotikResult.schedulerDeleted || 0,
          schedulerVerified: mikrotikResult.schedulerVerified === true,
          skippedForeign: (mikrotikResult.skippedForeign || []).map(f => f.code) } }); } catch (_) {}
      db.prepare('DELETE FROM vouchers WHERE batch_id = ?').run(batchId);
      const del = db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId);
      if (del.changes !== 1) throw new Error('Batch berubah saat dihapus.');
    })();

    res.json({
      success: true, deletedBatchId: batchId, routerId,
      deletedVouchers: stats?.total || 0, usedCount: stats?.used || 0,
      deletedMikrotikUsers: mikrotikResult.deleted,
      alreadyMissingMikrotikUsers: mikrotikResult.alreadyMissing,
      verifiedMissingMikrotikUsers: mikrotikResult.verifiedMissing,
      deletedMonitorSchedulers: mikrotikResult.schedulerDeleted || 0,
      verifiedMissingMonitorSchedulers:
        mikrotikResult.schedulerVerifiedMissing || 0,
      schedulerVerified: mikrotikResult.schedulerVerified === true,
      skippedForeignMikrotikUsers: mikrotikResult.skippedForeignCount || 0,
      skippedForeignCodes: (mikrotikResult.skippedForeign || []).map(f => f.code),
      deletedActiveSessions: mikrotikResult.activeSessionsDeleted || 0,
      deletedCookies: mikrotikResult.cookiesDeleted || 0,
      sessionVerified: mikrotikResult.sessionVerified === true
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* Detail audit CRUD secret/profil MikroTik langsung: daftar
   putih field aman saja. Password tidak pernah dicatat, hanya
   penanda bahwa password ikut dikirim/diganti. */
function mikrotikCrudAuditDetails(routerId, body) {
  const src = body && typeof body === 'object' ? body : {};
  const details = { routerId: routerId ?? null };
  for (const key of ['name', 'profile', 'service', 'comment', 'disabled',
    'local-address', 'remote-address', 'caller-id', 'rate-limit']) {
    if (src[key] !== undefined && src[key] !== null &&
        String(src[key]).trim() !== '') {
      details[key] = String(src[key]).trim().slice(0, 200);
    }
  }
  if (src.password !== undefined && String(src.password || '') !== '') {
    details.passwordChanged = true;
  }
  return details;
}

/* Koreksi password PPPoE Billing kelebihan @ (keputusan Imam
   1 Jan 2027): hanya baris nilai PERSIS pola salah yang admin
   masukkan dan secret MikroTik terbukti nilai benar tanpa @.
   MikroTik tidak ditulis, sesi tidak dikick, nilai lain dan
   pelanggan Adang tidak disentuh. Nilai password tidak masuk
   respons/log/audit. Admin saja (kasir diblokir terpusat). */
const pppoePwCorrectionSvc = require('../services/pppoePasswordCorrectionService');
async function pppoePasswordAuditPlan(pattern) {
  return pppoePwCorrectionSvc.auditDryRun({
    db,
    pattern,
    routerKeyOf: (cust) => {
      const rid = customerSvc.getEffectiveRouterId(cust.router_id);
      return rid === null || rid === undefined ? '' : String(rid);
    },
    fetchSecrets: async (routerKey) => {
      const rows = await mikrotikService.getPppoeSecrets(
        routerKey === null || routerKey === '' ? null : Number(routerKey));
      // getPppoeSecrets menelan error jadi []: kosong padahal
      // ada pelanggan = belum terbaca, bukan secret hilang massal.
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error('daftar secret MikroTik kosong/belum terbaca');
      }
      return rows;
    }
  });
}
function pppoePasswordPatternFrom(req) {
  const src = (req.method === 'GET' ? req.query : req.body) || {};
  return {
    wrongValue: String(src.wrongValue ?? ''),
    correctValue: String(src.correctValue ?? '')
  };
}
router.post('/api/customers/pppoe-password-audit', requireAdmin,
  express.json(), async (req, res) => {
    try {
      if (!req.session?.isAdmin) {
        return res.status(403).json({ error: 'Hanya Admin.' });
      }
      res.set('Cache-Control', 'no-store, private');
      const plan = await pppoePasswordAuditPlan(
        pppoePasswordPatternFrom(req));
      res.json({ success: true, dryRun: true, total: plan.total,
        counts: plan.counts, ids: plan.ids,
        excludedAdang: plan.excludedAdang,
        ambiguousAdang: plan.ambiguousAdang,
        warnings: plan.warnings });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
router.post('/api/customers/pppoe-password-correction/apply',
  requireAdmin, express.json(), async (req, res) => {
    try {
      if (!req.session?.isAdmin) {
        return res.status(403).json({ error: 'Hanya Admin.' });
      }
      if (String(req.body?.confirm || '') !== 'KOREKSI') {
        return res.status(400).json({ error:
          'Konfirmasi wajib: kirim confirm=KOREKSI sesudah dry-run.' });
      }
      const pattern = pppoePasswordPatternFrom(req);
      // Audit segar tepat sebelum terapkan; rencana lama tidak
      // dipercaya. Hanya database Billing yang diubah.
      const plan = await pppoePasswordAuditPlan(pattern);
      const result = pppoePwCorrectionSvc.applyPlan(db, plan, pattern);
      const auditRecorded = auditActorAction(req,
        'PPPOE_PASSWORD_CORRECTION_APPLY', 'customer', result.runId,
        { changed: result.changed, customerIds: result.applyIds,
          excludedAdang: plan.excludedAdang,
          ambiguousAdang: plan.ambiguousAdang });
      res.json({ success: true, runId: result.runId,
        changed: result.changed, customerIds: result.applyIds,
        counts: plan.counts, excludedAdang: plan.excludedAdang,
        ambiguousAdang: plan.ambiguousAdang, auditRecorded });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
router.post('/api/customers/pppoe-password-correction/rollback',
  requireAdmin, express.json(), async (req, res) => {
    try {
      if (!req.session?.isAdmin) {
        return res.status(403).json({ error: 'Hanya Admin.' });
      }
      const result = pppoePwCorrectionSvc.rollbackRun(
        db, String(req.body?.runId || ''),
        pppoePasswordPatternFrom(req));
      const auditRecorded = auditActorAction(req,
        'PPPOE_PASSWORD_CORRECTION_ROLLBACK', 'customer',
        result.runId, { restored: result.restored });
      res.json({ success: true, ...result, auditRecorded });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

router.get('/api/mikrotik/secrets', requireAdmin, async (req, res) => {
  try {
    const rows = await mikrotikService.getPppoeSecrets(roleRouterIdOrDefault(req.query.routerId, 'pppoe'));
    // Password PPPoE tampil penuh khusus admin login; kasir/API key
    // tetap tanpa password. Form edit kosong tetap berarti tidak diubah.
    res.set('Cache-Control', 'no-store, private');
    res.json((rows || []).map((r) => {
      const safe = { ...r };
      if (!req.session?.isAdmin) delete safe.password;
      return safe;
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/secrets', requireAdmin, express.json(), async (req, res) => {
  try {
    const routerId = roleRouterIdOrDefault(req.query.routerId, 'pppoe');
    // Pengelola secret admin: mengetik password di sini =
    // sengaja mengganti, terbukti baca ulang di service.
    await mikrotikService.addPppoeSecret(
      { ...(req.body || {}), passwordChangeExplicit: true }, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_PPPOE_SECRET_CREATE', 'mikrotik_pppoe_secret',
      req.body?.name || null, mikrotikCrudAuditDetails(routerId, req.body));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/secrets/:id/update', requireAdmin, express.json(), async (req, res) => {
  try {
    const routerId = roleRouterIdOrDefault(req.query.routerId, 'pppoe');
    await mikrotikService.updatePppoeSecret(req.params.id,
      { ...(req.body || {}), passwordChangeExplicit: true }, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_PPPOE_SECRET_UPDATE', 'mikrotik_pppoe_secret',
      req.params.id, mikrotikCrudAuditDetails(routerId, req.body));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/secrets/:id/delete', requireAdmin, async (req, res) => {
  try {
    const routerId = roleRouterIdOrDefault(req.query.routerId, 'pppoe');
    await mikrotikService.deletePppoeSecret(req.params.id, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_PPPOE_SECRET_DELETE', 'mikrotik_pppoe_secret',
      req.params.id,
      mikrotikCrudAuditDetails(routerId, { name: req.query.name }));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/hotspot-users', requireAdmin, async (req, res) => {
  try {
    const routerId = voucherDestinationRouterId(req, req.query.routerId);
    // Password hotspot (= kode voucher) tampil penuh khusus admin
    // login; kasir/API key tetap tanpa password.
    res.set('Cache-Control', 'no-store, private');
    const users = (await mikrotikService.getHotspotUsers(routerId) || []).map((u) => {
      const safe = { ...u };
      if (!req.session?.isAdmin) delete safe.password;
      return safe;
    });
    const labels = roleRouterLabels();
    const source = labels.voucherRouter && String(labels.voucherRouter.id) === String(routerId)
      ? labels.voucherRouter
      : { id: routerId, name: null };
    if (req.query.page !== undefined || req.query.pageSize !== undefined || req.query.q !== undefined) {
      // Satu halaman saja ke browser (5100 user tidak dirender semua).
      return res.json({
        ...paginateHotspotUsers(users, {
          page: req.query.page, pageSize: req.query.pageSize, q: req.query.q
        }),
        routerId, routerName: source.name, sourceLabel: 'Voucher'
      });
    }
    return res.json(users);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/hotspot-users', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.addHotspotUser(req.body, voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId))); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/hotspot-users/:id/update', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.updateHotspotUser(req.params.id, req.body, voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId))); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/hotspot-users/:id/delete', requireAdmin, async (req, res) => {
  try { await mikrotikService.deleteHotspotUser(req.params.id, voucherDestinationRouterId(req, req.query.routerId)); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/traffic-stream', requireAdmin, async (req, res) => {
  if (rejectLockedNocAdmin(req, res)) return;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();
  const nocService = require('../services/nocService');
  let closed = false;
  const send = async () => {
    if (closed) return;
    try {
      const sample = await nocService.getLiveTrafficSample();
      if (!closed) res.write(`data: ${JSON.stringify(sample)}\n\n`);
    } catch (_) {
      if (!closed) res.write(`data: ${JSON.stringify({ timestamp: Date.now(), combined: null })}\n\n`);
    }
  };
  await send();
  const timer = setInterval(send, 1000);
  if (timer.unref) timer.unref();
  req.on('close', () => { closed = true; clearInterval(timer); });
});

router.get('/api/mikrotik/monitoring-display-data', requireAdmin, async (req, res) => {
  if (rejectLockedNocAdmin(req, res)) return;
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const routerId = req.query.routerId || null; // kosong = default PPPoE nyata di nocService
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(routerId);
    res.json(data);
  } catch (e) {
    // Kelas defect sama dengan /api/noc/data: jangan 500 saat MikroTik
    // belum terhubung; jawab 200 dengan status jujur offline di payload.
    logger.error('[NOC Display API] Error:', e.message);
    res.json({
      ok: false,
      success: false,
      offline: true,
      warning: 'MikroTik belum terhubung.',
      timestamp: Date.now(),
      router: { id: routerId, boardName: 'MikroTik', version: '-', connected: false, resourceAvailable: false, cpuLoad: null, cpuLoadAvailable: false, memoryPercent: null, hddPercent: null, uptime: '-', voltage: null, temperature: null },
      traffic: { wanInterface: null, wanRxBps: 0, wanTxBps: 0, wanRxMbps: 0, wanTxMbps: 0, totalRxBps: 0, totalTxBps: 0, totalRxMbps: 0, totalTxMbps: 0, wan: null, pppoe: null, hotspot: null, voucher: null, total: null, history: [] },
      interfaces: [],
      interfacesRouter: { id: routerId, name: null, role: null },
      pppoeInterfaces: [],
      voucherInterfaces: [],
      clients: {
        pppoe: { configured: false, connected: false, available: false, active: null, offline: null, disabled: null, total: null, activePercent: null },
        hotspot: { configured: false, connected: false, available: false, active: null, activeSessions: null, activeUsers: null, total: null, activePercent: null },
        billing: { total: 0, active: 0, suspended: 0, available: false }
      },
      acs: { total: null, online: null, critical: 0, staleCritical: 0, rxKnown: 0, rxUnknown: 0, onlinePercent: null, configured: false, available: false, partial: false, pending: true, servers: [] },
      security: { blockedCount: 0, available: false }
    });
  }
});

router.get('/api/mikrotik/hotspot-summary', requireAdmin, async (req, res) => {
  const routerId = voucherDestinationRouterId(req, req.query.routerId);
  try {
    const summary = await mikrotikService.getHotspotSummary(routerId);
    const labels = roleRouterLabels();
    return res.json({ ...summary, routerId, routerName: labels.voucherRouter ? labels.voucherRouter.name : null, sourceLabel: 'Voucher' });
  } catch (e) {
    return res.status(503).json({ available: false, onlineSessions: null, onlineUsers: null, total: null, routerId, error: e.message });
  }
});

router.get('/api/mikrotik/hotspot-profiles', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getHotspotProfiles(voucherDestinationRouterId(req, req.query.routerId))); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/active-pppoe', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getPppoeActive(roleRouterIdOrDefault(req.query.routerId, 'pppoe'))); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/active-hotspot', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getHotspotActive(voucherDestinationRouterId(req, req.query.routerId))); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/ip-pools', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getIpPools(roleRouterIdOrDefault(req.query.routerId, 'pppoe'))); } catch (e) { res.status(500).json({ error: e.message }); }
});

// PPPoE Profiles CRUD (audit aktor sama secret di atas)
router.post('/api/mikrotik/pppoe-profiles', requireAdmin, express.json(), async (req, res) => {
  try {
    const routerId = roleRouterIdOrDefault(req.query.routerId, 'pppoe');
    await mikrotikService.addPppoeProfile(req.body, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_PPPOE_PROFILE_CREATE', 'mikrotik_pppoe_profile',
      req.body?.name || null, mikrotikCrudAuditDetails(routerId, req.body));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/mikrotik/pppoe-profiles/:id/update', requireAdmin, express.json(), async (req, res) => {
  try {
    const routerId = roleRouterIdOrDefault(req.query.routerId, 'pppoe');
    await mikrotikService.updatePppoeProfile(req.params.id, req.body, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_PPPOE_PROFILE_UPDATE', 'mikrotik_pppoe_profile',
      req.params.id, mikrotikCrudAuditDetails(routerId, req.body));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/mikrotik/pppoe-profiles/:id/delete', requireAdmin, async (req, res) => {
  try {
    const routerId = roleRouterIdOrDefault(req.query.routerId, 'pppoe');
    await mikrotikService.deletePppoeProfile(req.params.id, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_PPPOE_PROFILE_DELETE', 'mikrotik_pppoe_profile',
      req.params.id,
      mikrotikCrudAuditDetails(routerId, { name: req.query.name }));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Hotspot User Profiles CRUD
router.get('/api/mikrotik/hotspot-user-profiles', requireAdmin, async (req, res) => {
  try {
    const routerId = voucherDestinationRouterId(req, req.query.routerId);
    const rows = await mikrotikService.getHotspotUserProfiles(routerId);
    let packageRows = [];
    try {
      packageRows = db.prepare(`
        SELECT profile_name, price, validity, prefix, code_length, charset, is_active
        FROM voucher_packages WHERE router_id = ?
      `).all(routerId);
    } catch (_) {}
    const packageByProfile = new Map(packageRows.map(r => [String(r.profile_name), r]));
    res.json((Array.isArray(rows) ? rows : []).map((r) => {
      const pkg = packageByProfile.get(String(r.name || '').trim()) || null;
      const meta = resolveVoucherProfileMetadata(r, pkg);
      const mikrotikMeta = meta && meta.mikrotik;
      // Fondasi generate batch admin (remc utuh): profil lama
      // ditandai agar halaman tahu fondasinya diperbaiki otomatis
      // saat Buat, bukan ditolak/ditanya konfirmasi.
      const batchFoundation = guardVoucherBatchProfileFoundation(r);
      return {
        ...r,
        id: r.id || r['.id'],
        router_id: routerId,
        batch_foundation_ok: batchFoundation.ok,
        batch_foundation_mode: batchFoundation.mode,
        batch_foundation_missing: batchFoundation.missing,
        mikrotik_price: mikrotikMeta ? Number(mikrotikMeta.price || 0) : null,
        mikrotik_validity: mikrotikMeta ? mikrotikMeta.validity : null,
        effective_price: meta ? Number(meta.price || 0) : null,
        effective_validity: meta ? meta.validity : null,
        metadata_source: meta ? meta.source : null,
        validity_label: meta && meta.validity ? formatVoucherValidity(meta.validity) : '',
        duration_mismatch: meta && meta.validity ? voucherNameDurationMismatch(r.name, meta.validity) : null,
        session_timeout_label: r.sessionTimeout ? formatVoucherValidity(r.sessionTimeout) : '',
        package_config: pkg ? {
          price: Number(pkg.price || 0),
          validity: pkg.validity,
          prefix: pkg.prefix || '',
          code_length: voucherCodeMetadata(pkg).code_length,
          charset: pkg.charset || 'mixed',
          is_active: Number(pkg.is_active || 0),
          price_conflict: !!(meta && meta.price_conflict),
          validity_conflict: !!(meta && meta.validity_conflict)
        } : null
      };
    }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
router.get('/api/mikrotik/hotspot-user-profiles/:id', requireAdmin, async (req, res) => {
  try {
    const row = await mikrotikService.getHotspotUserProfileById(req.params.id, voucherDestinationRouterId(req, req.query.routerId));
    if (!row) return res.status(404).json({ error: 'Profile tidak ditemukan' });
    return res.json({ ok: true, row });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});
router.post('/api/mikrotik/hotspot-user-profiles', requireAdmin, express.json(), async (req, res) => {
  try {
    const routerId = voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId));
    // Fondasi Mikhmon dijaga server, bukan hanya browser: profil
    // baru tanpa on-login rem/remc/ntc ditolak sebelum MikroTik.
    const guard = guardHotspotProfileFoundation({ isNew: true, script: req.body && req.body['on-login'] });
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    await mikrotikService.addHotspotUserProfile(req.body, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_HOTSPOT_PROFILE_CREATE', 'mikrotik_hotspot_profile',
      req.body?.name || null, mikrotikCrudAuditDetails(routerId, req.body));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/mikrotik/hotspot-user-profiles/:id/update', requireAdmin, express.json(), async (req, res) => {
  try {
    const routerId = voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId));
    // Script asli dibaca dari MikroTik (bukan kiriman browser):
    // menghapus fondasi ditolak, menimpa non-template wajib
    // konfirmasi eksplisit dari form (centang cadangan).
    const original = await mikrotikService.getHotspotUserProfileById(req.params.id, routerId);
    if (!original) return res.status(404).json({ error: 'Profile tidak ditemukan' });
    const guard = guardHotspotProfileFoundation({
      isNew: false,
      script: req.body && req.body['on-login'],
      originalScript: original.onLogin || original['on-login'] || '',
      overwriteConfirmed: !!(req.body && (req.body.overwriteConfirmed === true || req.body.overwrite_confirmed === true))
    });
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const { overwriteConfirmed, overwrite_confirmed, ...safeBody } = req.body || {};
    await mikrotikService.updateHotspotUserProfile(req.params.id, safeBody, routerId);
    const auditRecorded = auditActorAction(req,
      'MIKROTIK_HOTSPOT_PROFILE_UPDATE', 'mikrotik_hotspot_profile',
      req.params.id, mikrotikCrudAuditDetails(routerId, safeBody));
    res.json({ success: true, auditRecorded });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Perbaiki fondasi profil lama (rem/ntc/ntfc/meta saja) menjadi
// Remove & Record (remc) utuh. Otomatis tanpa konfirmasi
// (Imam 2026-12-30); endpoint ini tetap ada untuk pemanggil lama,
// jalur utama sekarang auto-fix di endpoint buat batch/satuan.
// Harga/durasi/cost persis meta asli (cadangan Paket Voucher),
// hanya on-login diganti, voucher lama tidak diubah, hasil
// terbukti baca ulang, audit aktor tercatat.
router.post('/api/vouchers/profiles/:id/fix-foundation', requireAdmin, express.json(), async (req, res) => {
  try {
    const routerId = voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId));
    const original = await mikrotikService.getHotspotUserProfileById(req.params.id, routerId);
    if (!original) return res.status(404).json({ error: 'Profile tidak ditemukan di router tujuan.' });
    const profileName = String(original.name || '').trim();
    const expectedName = String((req.body && req.body.profile) || '').trim();
    if (expectedName && expectedName !== profileName) {
      return res.status(409).json({ error: `Profil berubah: yang dipilih "${expectedName}", yang terbaca "${profileName}". Muat ulang halaman lalu coba lagi.` });
    }
    let pkg = null;
    try {
      pkg = db.prepare(`
        SELECT price, validity, prefix, code_length, charset, is_active
        FROM voucher_packages WHERE router_id = ? AND profile_name = ?
      `).get(routerId, profileName) || null;
    } catch (_) {}
    const result = await ensureFoundationForAdmin(req, original, routerId, pkg);
    if (result.alreadyOk) {
      return res.json({ success: true, alreadyOk: true, profile: profileName,
        message: `Profil "${profileName}" sudah fondasi remc utuh, tidak diubah.` });
    }
    return res.json({ success: true, alreadyOk: false, profile: profileName,
      price: result.price, validity: result.validity, cost: result.cost,
      auditRecorded: result.auditRecorded,
      message: `Profil "${profileName}" sekarang fondasi remc utuh (harga/durasi sama). Voucher lama tidak diubah.` });
  } catch (e) {
    return res.status(e.statusCode || 500).json({
      error: e.message, code: e.code || null });
  }
});
router.post('/api/mikrotik/hotspot-user-profiles/:id/delete', requireAdmin, async (req, res) => {
  try { await mikrotikService.deleteHotspotUserProfile(req.params.id, voucherDestinationRouterId(req, req.query.routerId)); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/backup', requireAdmin, async (req, res) => {
  try {
    // Backup mengikuti pilihan router eksplisit; kosong = PPPoE nyata,
    // bukan router pertama (bisa Voucher) yang diam-diam ter-backup.
    const backup = await mikrotikService.getBackup(
      roleRouterIdOrDefault(req.query.routerId, 'pppoe'));
    res.setHeader('Content-disposition', 'attachment; filename=mikrotik_backup_' + new Date().toISOString().slice(0,10) + '.rsc');
    res.setHeader('Content-type', 'text/plain');
    res.send(backup);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── WHATSAPP ──────────────────────────────────────────────────────────────
// Global Broadcast Tracker
global.broadcastStatus = {
  active: false,
  total: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  startTime: null,
  paused: false,
  stopped: false,
  currentBatch: 0,
  messagesPerHour: 0,
  hourlyLimit: 100
};

// Helper: Random delay generator untuk smart rate limiting
function getRandomDelay(baseDelayMs, varianceMs = 3000) {
  const minDelay = Math.max(baseDelayMs - varianceMs, 2000);
  const maxDelay = baseDelayMs + varianceMs;
  return crypto.randomInt(minDelay, maxDelay + 1);
}

// Helper: Exponential backoff untuk error handling
function getBackoffDelay(attemptCount, baseDelayMs = 2000) {
  const maxDelay = 30000;
  const delay = Math.min(baseDelayMs * Math.pow(2, attemptCount), maxDelay);
  return delay + crypto.randomInt(1000);
}

// Helper: Message variation untuk menghindari spam detection
function addMessageVariation(message, index) {
  const variations = [
    '',
    '\n\n_',
    '\n\n•',
    '\n\n▪',
    '\n\n▫'
  ];
  const suffix = variations[index % variations.length];
  return message + suffix;
}

// Helper: Cek apakah waktu aman untuk broadcast (hindari jam sibuk)
function isSafeTimeToBroadcast() {
  const now = new Date();
  const hour = now.getHours();
  // Hindari jam 00:00 - 06:00 (jam malam) dan jam 18:00 - 21:00 (jam sibuk)
  return hour >= 8 && hour <= 17;
}

// Helper: Hitung delay berdasarkan jam (lebih lama di jam sibuk)
function getTimeBasedDelay(baseDelayMs) {
  const now = new Date();
  const hour = now.getHours();
  
  // Jam sibuk (18:00 - 21:00): delay 2x lebih lama
  if (hour >= 18 && hour <= 21) {
    return baseDelayMs * 2;
  }
  
  // Jam malam (00:00 - 06:00): delay 3x lebih lama
  if (hour >= 0 && hour <= 6) {
    return baseDelayMs * 3;
  }
  
  // Jam normal: delay normal
  return baseDelayMs;
}

// Helper: Cek duplicate message untuk menghindari spam
function isDuplicateMessage(phone, message, messageHistory) {
  const key = `${phone}_${message.substring(0, 50)}`;
  const lastSent = messageHistory.get(key);
  if (!lastSent) return false;
  
  const timeDiff = Date.now() - lastSent;
  return timeDiff < 3600000; // 1 jam
}

// Helper: Cek apakah error adalah permanent (tidak perlu retry)
function isPermanentError(errorMessage) {
  const permanentErrorPatterns = [
    /invalid.*number/i,
    /number.*not.*found/i,
    /phone.*not.*exist/i,
    /blocked/i,
    /banned/i,
    /not.*registered/i,
    /user.*not.*found/i,
    /WA_GUARD_HELD/i, // ditahan penjaga anti-spam: jangan retry
    /404/i,
    /400/i
  ];
  
  return permanentErrorPatterns.some(pattern => pattern.test(errorMessage));
}

// Helper: Cek apakah error adalah temporary (bisa retry)
function isTemporaryError(errorMessage) {
  const temporaryErrorPatterns = [
    /timeout/i,
    /network/i,
    /connection/i,
    /rate.*limit/i,
    /too.*many/i,
    /429/i,
    /500/i,
    /502/i,
    /503/i,
    /504/i
  ];
  
  return temporaryErrorPatterns.some(pattern => pattern.test(errorMessage));
}

// Global message history untuk duplicate detection
global.broadcastMessageHistory = new Map();

const waSvc = require('../services/whatsappService');

router.get('/whatsapp', requireAdminSession, requireSidebarMenuAccess('whatsapp'), async (req, res) => {
  const waGatewayType = getSetting('wa_gateway_type', 'baileys');
  // Nomor WA Pengirim kosong padahal sesi terhubung: isi dari nomor sesi
  // yang sedang terhubung (Baileys), bukan dibiarkan kosong membingungkan.
  let waConnectedPhone = '';
  if (!String(getSetting('meta_business_phone', '') || '').trim() && waGatewayType === 'baileys') {
    try {
      const { getWhatsappStatusSnapshot } = await import('../services/whatsappBot.mjs');
      const whatsappStatus = getWhatsappStatusSnapshot();
      if (whatsappStatus) {
        const raw = String(whatsappStatus.senderPhone || whatsappStatus.phoneNumber || whatsappStatus.user?.id || '');
        const digits = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
        if (digits.length >= 8) waConnectedPhone = digits;
      }
    } catch (_) {}
  }
  const metaSettings = {
    meta_phone_number_id: getSetting('meta_phone_number_id', ''),
    meta_waba_id: getSetting('meta_waba_id', ''),
    meta_business_phone: getSetting('meta_business_phone', '') || waConnectedPhone
  };
  const fonnteSettings = {
    fonnte_api_url: getSetting('fonnte_api_url', 'https://api.fonnte.com/send'),
    fonnte_country_code: getSetting('fonnte_country_code', '62')
  };
  // Status secret webhook untuk peringatan UI: boolean saja,
  // nilai secret tidak pernah dikirim ke halaman.
  let metaWebhookSecretStatus = { appSecretConfigured: false, verifyTokenConfigured: false };
  try {
    metaWebhookSecretStatus = require('../services/metaWhatsappService').webhookSecretStatus();
  } catch (_) {}
  const fonnteWebhookSecretConfigured = Boolean(
    String(getSetting('fonnte_webhook_secret', '') || '').trim());
  // Audit35 integrasi: flag boolean saja (nilai tidak dikirim)
  // agar peringatan webhook Fonnte (secret ATAU token) dan
  // penanda tersimpan Fonnte/Meta benar-benar tampil benar.
  const fonnteTokenConfigured = Boolean(
    String(getSetting('fonnte_token', '') || '').trim());
  const waSettingsRaw35 = getSettings();
  const waSecretSaved35 = secretSavedFlags(waSettingsRaw35);
  // Nilai secret WA utuh khusus admin utama; kasir menerima
  // objek kosong (kolom tetap tersamar/kosong di view).
  const waSecretValues35 = req.session?.isAdmin ? {
    fonnte_token: waSettingsRaw35.fonnte_token || '',
    fonnte_webhook_secret: waSettingsRaw35.fonnte_webhook_secret || '',
    meta_access_token: waSettingsRaw35.meta_access_token || '',
    meta_verify_token: waSettingsRaw35.meta_verify_token || '',
    meta_app_secret: waSettingsRaw35.meta_app_secret || ''
  } : {};
  if (metaWebhookSecretStatus &&
      metaWebhookSecretStatus.accessTokenConfigured === undefined) {
    metaWebhookSecretStatus.accessTokenConfigured =
      waSecretSaved35.meta_access_token === true;
  }

  const whatsappAiMode = getSetting('whatsapp_ai_enabled', 'admin_only');

  res.render('admin/whatsapp', {
    title: 'Status WhatsApp', waTab: 'status',
    company: company(),
    activePage: 'whatsapp',
    msg: flashMsg(req),
    waGatewayType,
    metaSettings,
    waConnectedPhone,
    fonnteSettings,
    metaWebhookSecretStatus,
    fonnteWebhookSecretConfigured,
    fonnteTokenConfigured,
    secretSaved: waSecretSaved35,
    secretValues: waSecretValues35,
    whatsappAiMode,
    waConnection: await whatsappConnectionSnapshot(),
    waGuardPaused: (() => { try { return require('../utils/backupSchedule').parseBooleanSetting(db.getAppSetting('wa_guard_paused', 0), false); } catch (_) { return false; } })(), // Audit44 #1 token boolean sama guard
    telegramNotifyStatus: (() => { try { return require('../utils/telegramGuard').status(); } catch (_) { return null; } })(),
    isAdmin: !!req.session?.isAdmin,
    host: req.get('host') || 'localhost:3001'
  });
});

router.post('/whatsapp/gateway-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    // Audit38 #2: perubahan gateway WA ditahan selama
    // maintenance restore, sama pengaturan pembayaran lain.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'perubahan gateway WA');
    const {
      wa_gateway_type,
      meta_phone_number_id,
      meta_waba_id,
      meta_access_token,
      meta_verify_token,
      meta_app_secret,
      meta_business_phone,
      fonnte_token,
      fonnte_webhook_secret,
      fonnte_api_url,
      fonnte_country_code
    } = req.body;

    const gatewayType = String(wa_gateway_type || 'baileys').trim().toLowerCase();
    if (!['baileys', 'fonnte', 'meta'].includes(gatewayType)) {
      throw new Error('Jenis WhatsApp Gateway tidak dikenal.');
    }
    // URL API Fonnte divalidasi SAAT SIMPAN (bukan hanya saat kirim):
    // token tidak boleh terkirim ke URL rusak/kredensial/fragment.
    const fonnteSvc = require('../services/fonnteWhatsappService');
    let fonnteUrlClean;
    try {
      fonnteUrlClean = fonnteSvc.validateFonnteApiUrl(
        String(fonnte_api_url || 'https://api.fonnte.com/send').trim());
    } catch (e) {
      throw new Error('URL API Fonnte tidak valid: ' + e.message + ' Pengaturan lama tidak diubah.');
    }
    const fonnteCountry = String(fonnte_country_code || '62').trim();
    if (!/^\d{1,4}$/.test(fonnteCountry)) {
      throw new Error('Kode negara Fonnte harus 1-4 digit angka. Pengaturan lama tidak diubah.');
    }
    // Audit33 S6: ganti secret webhook/gateway WA wajib
    // konfirmasi (confirm_money_settings) + audit nama kunci saja.
    const waSecretInput = stripEmptySecrets({
      meta_access_token: String(meta_access_token || '').trim(),
      meta_verify_token: String(meta_verify_token || '').trim(),
      meta_app_secret: String(meta_app_secret || '').trim(),
      fonnte_token: String(fonnte_token || '').trim(),
      fonnte_webhook_secret: String(fonnte_webhook_secret || '').trim()
    }, ['meta_access_token', 'meta_verify_token', 'meta_app_secret',
      'fonnte_token', 'fonnte_webhook_secret']);
    const changedWaSecrets = require('../services/moneyAudit34Service')
      .changedSensitiveSettings34({
        ...waSecretInput, wa_gateway_type: gatewayType,
        fonnte_api_url: fonnteUrlClean,
        // Audit38 #2: kode negara Fonnte ikut wajib konfirmasi +
        // audit (dulu berubah diam-diam tanpa keduanya).
        fonnte_country_code: fonnteCountry,
        meta_phone_number_id: String(meta_phone_number_id || '').trim(),
        meta_waba_id: String(meta_waba_id || '').trim(),
        meta_business_phone: String(meta_business_phone || '').trim(),
      }, (k) => getSetting(k, ''));
    if (changedWaSecrets.length &&
        !['1', 'true', 'on', 'yes'].includes(String(req.body.confirm_money_settings || '').trim().toLowerCase())) {
      throw new Error('Perubahan gateway WA (' + changedWaSecrets.join(', ') +
        ') wajib konfirmasi: centang konfirmasi pengaturan pembayaran lalu simpan lagi. Pengaturan lama tidak diubah.');
    }
    // Secret kosong = pertahankan tersimpan (stripEmptySecrets);
    // TIDAK ada token verify/secret bawaan yang ditulis saat kosong.
    const oldWaSettingsForLog = getSettings();
    const waSettingsToSave = stripEmptySecrets({
      wa_gateway_type: gatewayType,
      meta_phone_number_id: String(meta_phone_number_id || '').trim(),
      meta_waba_id: String(meta_waba_id || '').trim(),
      meta_access_token: String(meta_access_token || '').trim(),
      meta_verify_token: String(meta_verify_token || '').trim(),
      meta_app_secret: String(meta_app_secret || '').trim(),
      meta_business_phone: String(meta_business_phone || '').trim(),
      fonnte_token: String(fonnte_token || '').trim(),
      fonnte_webhook_secret: String(fonnte_webhook_secret || '').trim(),
      fonnte_api_url: fonnteUrlClean,
      fonnte_country_code: fonnteCountry
    }, ['meta_access_token', 'meta_verify_token', 'meta_app_secret',
      'fonnte_token', 'fonnte_webhook_secret']);
    saveSettings(waSettingsToSave);
    if (changedWaSecrets.length) {
      try { require('../services/auditTrailService').logAuditTrail({
        action: 'MONEY_SETTINGS_CHANGE', entity_type: 'settings', entity_id: 'wa_gateway_secret',
        actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
        details: { changedKeys: changedWaSecrets,
          changes: settingsChangesFull(oldWaSettingsForLog, waSettingsToSave, changedWaSecrets) } }); } catch (_) {}
    }

    // Simpan pengaturan tidak memaksa bot/QR jalan; bot mulai dari
    // startup/Refresh admin saja (anti loop QR & risiko banned).

    req.session._msg = { type: 'success', text: 'Pengaturan WhatsApp Gateway (Baileys / Fonnte / Meta) berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan pengaturan: ' + e.message };
  }
  res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/guard-pause', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.urlencoded({ extended: true }), async (req, res) => {
  const wantsJson = String(req.headers['x-requested-with'] || '') === 'fetch' ||
    String(req.headers.accept || '').includes('application/json');
  try {
    const raw = String((req.body && req.body.paused) ?? '');
    if (!['0', '1'].includes(raw)) throw new Error('Nilai pause tidak valid.');
    const paused = raw === '1';
    // Audit34 S23: pause WA wajib konfirmasi sebelum disimpan.
    if (!['1', 'true', 'on', 'yes'].includes(String(req.body?.confirm_money_settings || '').trim().toLowerCase()))
      throw new Error('Pause WA wajib konfirmasi: kirim confirm_money_settings=1. Status pause lama tidak diubah.');
    if (!db.saveAppSetting('wa_guard_paused', paused ? 1 : 0)) {
      throw new Error('Gagal menyimpan status pause WA.');
    }
    // Verifikasi baca-balik: status yang ditampilkan harus sama
    // dengan yang dijalankan waGuard.
    const saved = db.getAppSetting('wa_guard_paused', 0);
    const pausedNow = saved === 1 || saved === '1' || saved === true;
    if (pausedNow !== paused) throw new Error('Status pause WA tidak tersimpan.');
    if (paused) {
      // Langsung hentikan antrean otomatis yang sudah mengantre:
      // generasi lama digugurkan, kiriman baru ditahan waGuard.
      // Balasan bot, kirim manual, bukti pembayaran tetap jalan.
      try { require('../utils/waGuard').invalidatePendingAutomatic('pause darurat WA'); } catch (_) {}
    }
    const message = paused
      ? 'PAUSE DARURAT WA AKTIF: broadcast, briefing, dan notifikasi otomatis berhenti. Balasan bot, kirim manual, dan bukti pembayaran tetap jalan.'
      : 'Pause darurat WA dimatikan. Kiriman otomatis jalan lagi dengan penjaga anti-spam.';
    if (wantsJson) return res.json({ ok: true, paused: pausedNow, message });
    req.session._msg = { type: paused ? 'danger' : 'success', text: message };
  } catch (e) {
    if (wantsJson) return res.status(500).json({ ok: false, error: e.message });
    req.session._msg = { type: 'danger', text: 'Gagal mengubah pause WA: ' + e.message };
  }
  return res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/ai-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { whatsapp_ai_enabled } = req.body;
    let mode = 'admin_only';
    // Audit44 integrasi: token legacy sama definisi boolean.
    const aiBool44 = require('../utils/moneyStatus')
      .parseMoneyBoolean(whatsapp_ai_enabled);
    if (aiBool44 === true) mode = true;
    else if (aiBool44 === false) mode = false;
    else mode = 'admin_only';

    saveSettings({ whatsapp_ai_enabled: mode });

    req.session._msg = {
      type: 'success',
      text: mode === 'admin_only'
        ? 'Pengaturan Bot AI berhasil disimpan: Khusus Admin Saja (Pelanggan tidak diganggu AI).'
        : (mode === true ? 'Pengaturan Bot AI berhasil disimpan: Aktif untuk Semua Pengguna (Admin & Pelanggan).' : 'Pengaturan Bot AI berhasil disimpan: Nonaktif Sepenuhnya.')
    };
  } catch (err) {
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan pengaturan AI: ' + err.message };
  }
  res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/test-fonnte', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.json(), async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone) return res.status(400).json({ success: false, error: 'Nomor HP tujuan wajib diisi.' });

    const fonnteSvc = require('../services/fonnteWhatsappService');
    const result = await fonnteSvc.testFonnteConnection(phone, message);
    res.json({ success: true, message: 'Pesan berhasil dikirim via Fonnte Gateway!', data: result });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// LIVE CHAT ROUTES
router.get('/whatsapp/live-chat', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp_live_chat'), async (req, res) => {
  const waGatewayType = getSetting('wa_gateway_type', 'baileys');
  const customers = customerSvc.getAllCustomers();
  res.render('admin/whatsapp_live_chat', {
    title: 'Live Chat WhatsApp',
    company: company(),
    activePage: 'whatsapp_live_chat',
    msg: flashMsg(req),
    gatewayType: waGatewayType,
    customers: customers || []
  });
});

router.get('/api/whatsapp/conversations', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp_live_chat'), (req, res) => {
  try {
    const list = waSvc.getRecentConversations(50);
    res.json({ ok: true, conversations: list });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/api/whatsapp/messages', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp_live_chat'), (req, res) => {
  try {
    const phone = req.query.phone || '';
    const list = waSvc.getChatHistory(phone, 100);
    res.json({ ok: true, messages: list });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/whatsapp/send-direct', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp_live_chat'), express.json(), async (req, res) => {
  // Teks bebas live-chat HANYA Admin utama (audit27): kasir
  // terhalang guard /api/whatsapp + restrictToAdmin di atas.
  // Tetap dedupe/batas per aktor/nomor + audit aktor, karena
  // kategori 'manual' waGuard lolos jam tenang/pause/batas.
  const waManualGuard = require('../utils/waManualSendGuard');
  const actorId = String(
    (typeof req.session?.adminUser === 'string'
      ? req.session.adminUser
      : req.session?.adminUser?.username || req.session?.adminUser?.name) ||
    'admin');
  const actorKey = 'admin:' + actorId;
  let idemScope = '';
  let claimId = null;
  let normalizedPhone = '';
  const auditWa = (result) => {
    try {
      auditSvc.logAuditTrail({
        action: 'WA_MANUAL_SEND',
        entity_type: 'whatsapp',
        entity_id: null,
        actor_type: 'admin',
        actor_id: actorId,
        actor_name: actorId,
        details: { result, templateKey: '', customerId: null,
          // Log Aktivitas khusus Admin: nomor HP utuh (Imam 2026-12-27).
          phone: normalizedPhone || '',
          source: 'live_chat_web' },
        ip_address: req.ip || '',
        user_agent: req.headers['user-agent'] || '',
      });
    } catch (_) {}
  };
  try {
    const { phone, message } = req.body || {};
    const digits = String(phone || '').replace(/\D/g, '');
    normalizedPhone = digits.startsWith('0') ? '62' + digits.slice(1)
      : digits.startsWith('8') ? '62' + digits : digits;
    const text = String(message || '').trim();
    if (!/^62\d{8,13}$/.test(normalizedPhone) || !text) {
      return res.status(400).json({ success: false, error: 'Nomor WhatsApp atau pesan tidak valid' });
    }
    if (text.length > 4000) {
      return res.status(400).json({ success: false, error: 'Pesan terlalu panjang (maksimal 4000 karakter)' });
    }

    const dedupeKey = actorKey + ':' + normalizedPhone + ':manual:' +
      waManualGuard.hashText(text);
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    if (idemKey) {
      idemScope = 'web-wa-send:' + actorKey + ':' + idemKey;
      const claim = moneyIdemStore.claim(idemScope, dedupeKey);
      if (claim.state === 'done') {
        return res.json({ ...claim.result, duplicate: true });
      }
      if (claim.state === 'pending') {
        return res.status(409).json({ success: false, uncertain: true,
          error: 'Pesan ini sedang dikirim. Jangan kirim lagi.' });
      }
      if (claim.state === 'conflict') {
        return res.status(409).json({ success: false,
          error: 'Isi kiriman berubah dari kunci anti-dobel sebelumnya. Muat ulang lalu coba lagi.' });
      }
    }
    const guardClaim = waManualGuard.claimWaManualSend(db, {
      actorKey, actorRole: 'admin', actorId,
      phone: normalizedPhone, dedupeKey,
    });
    if (!guardClaim.ok && guardClaim.duplicate) {
      const payload = { success: true, duplicate: true, waSent: false,
        message: 'Pesan yang sama baru saja terkirim/sedang dikirim ke nomor ini; tidak dikirim ulang agar tidak spam.' };
      if (idemScope) moneyIdemStore.complete(idemScope, payload);
      auditWa('duplicate');
      return res.json(payload);
    }
    if (!guardClaim.ok) {
      if (idemScope) {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'batas kirim WA per aktor/nomor tercapai, belum ada efek');
      }
      auditWa('rate_limited');
      res.setHeader('Retry-After', String(guardClaim.retryAfterSec || 60));
      return res.status(429).json({ success: false,
        code: 'WA_SEND_RATE_LIMITED',
        retryAfterSec: guardClaim.retryAfterSec || 60,
        error: guardClaim.reason });
    }
    claimId = guardClaim.id;
    if (idemScope) moneyIdemStore.beginEffect(idemScope);

    let heldReason = '';
    try {
      const sent = await waSvc.sendWhatsAppMessage(normalizedPhone, text, {
        category: 'manual', recipientRole: 'customer',
        dedupeKey: 'wa-manual:' + dedupeKey,
        onHeld: (reason) => { heldReason = String(reason || ''); },
      });
      if (!sent || sent.sent !== true) {
        throw new Error('WhatsApp belum terbukti terkirim');
      }
    } catch (sendErr) {
      const uncertain = sendErr &&
        (sendErr.uncertain === true ||
         sendErr.code === 'WA_SEND_UNCERTAIN' ||
         /WA_SEND_UNCERTAIN/.test(String(sendErr.message || '')));
      if (uncertain) {
        waManualGuard.settleWaManualSend(db, claimId, 'uncertain');
        const payload = { success: false, uncertain: true, waSent: false,
          error: 'Status kirim WhatsApp belum terbukti (mungkin sudah terkirim). Jangan kirim ulang dulu; periksa chat pelanggan.' };
        if (idemScope) moneyIdemStore.complete(idemScope, payload);
        auditWa('uncertain');
        return res.status(502).json(payload);
      }
      waManualGuard.settleWaManualSend(db, claimId, 'failed');
      claimId = null;
      if (idemScope) {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'kirim WA terbukti belum berangkat: ' +
            String(sendErr.message || '').slice(0, 120));
        idemScope = '';
      }
      const held = heldReason || (sendErr && sendErr.heldReason) || '';
      auditWa(held ? 'held' : 'failed');
      return res.status(held ? 429 : 502).json({ success: false,
        waSent: false,
        error: held
          ? 'Pesan ditahan penjaga anti-spam WhatsApp (' + held + ').'
          : moneyPolicy.redactSensitiveText(
              String(sendErr.message || sendErr)) });
    }

    waManualGuard.settleWaManualSend(db, claimId, 'sent');
    claimId = null;
    const payload = { success: true, duplicate: false, waSent: true,
      message: 'Pesan WhatsApp terkirim' };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    auditWa('sent');
    return res.json(payload);
  } catch (e) {
    if (claimId) {
      waManualGuard.settleWaManualSend(db, claimId, 'uncertain');
      auditWa('uncertain');
      return res.status(502).json({ success: false, uncertain: true,
        error: 'Status kirim WhatsApp belum terbukti. Jangan kirim ulang dulu; periksa chat pelanggan.' });
    }
    if (idemScope) {
      try {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'penolakan sebelum efek kirim WA: ' + e.message);
      } catch (_) {}
    }
    return res.status(500).json({ success: false,
      error: moneyPolicy.redactSensitiveText(String(e.message || e)) });
  }
});

// ==========================================
// VOICE AI ASSISTANT (TALK-TO-SPEECH) ROUTES
// ==========================================
router.get('/voice-assistant', requireAdminSession, requireSidebarMenuAccess('voice_assistant'), (req, res) => {
  res.render('admin/voice_assistant', {
    title: 'Voice AI Assistant',
    company: company(),
    activePage: 'voice_assistant',
    adminName: (typeof req.session.adminUser === 'string' ? req.session.adminUser : req.session.adminUser?.name) || 'Administrator',
    msg: flashMsg(req)
  });
});

function requireAdminOrVoiceToken(req, res, next) {
  // Peran Cindy HANYA dari identitas terbukti. Token staf Bearer
  // yang sah menang atas cookie sesi peran lain yang basi (cookie
  // kasir lama menimpa token admin = 403 di screenshot Imam
  // 2026-12-25); header Authorization tidak bisa dipasang form
  // lintas situs. Token voice bersama = layanan terbatas, BUKAN
  // admin, dan field role/isAdmin kiriman client tidak dipercaya.
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  try {
    const auth = require('./customerAPI').__voiceAuth;
    const payload = auth && auth.verifyApiToken(req.headers.authorization || '');
    if (payload && ['admin', 'root', 'cashier', 'tech', 'agent', 'seller'].includes(payload.role) &&
        !payload.scope && !auth.validateStaffPayload(payload)) {
      req.voiceRole = payload.role === 'root' ? 'admin'
        : (payload.role === 'agent' ? 'seller' : payload.role);
      req.voiceAccountId = req.voiceRole + ':' + String(
        payload.techId || payload.cashierId || payload.agentId ||
        payload.adminId || payload.id || payload.username || '');
      req.voiceAiName = typeof payload.name === 'string' ? payload.name : '';
      return next();
    }
  } catch (_) {}
  if (req.session?.isAdmin) {
    req.voiceRole = 'admin';
    req.voiceAccountId = 'admin:' + String(
      (typeof req.session.adminUser === 'string' ? req.session.adminUser
        : req.session.adminUser?.username || req.session.adminUser?.name) || 'admin');
    return next();
  }
  if (req.session?.isCashier) {
    req.voiceRole = 'cashier';
    req.voiceAccountId = 'cashier:' + String(req.session.cashierId || req.session.cashierUsername || 'kasir');
    return next();
  }
  if (req.session?.isAgent || req.session?.agentId) {
    req.voiceRole = 'seller';
    req.voiceAccountId = 'seller:' + String(req.session.agentId || '');
    req.voiceAiName = req.session.agentName || '';
    return next();
  }
  // Sesi web teknisi/kolektor: TTS notifikasi mereka (tanpa ini
  // web teknisi hanya bunyi bel, ucapan 401). Peran tetap terbatas
  // matriks Cindy; nominal teknisi sudah disaring server+klien.
  if (req.session?.isTechnician) {
    req.voiceRole = 'tech';
    req.voiceAccountId = 'tech:' + String(req.session.techId || '');
    return next();
  }
  if (req.session?.isCollector) {
    req.voiceRole = 'collector';
    req.voiceAccountId = 'collector:' + String(req.session.collectorId || '');
    return next();
  }
  const token = typeof req.headers['x-api-token'] === 'string'
    ? req.headers['x-api-token'].trim() : '';
  const configuredToken = String(getSetting('voice_api_token', '') || '').trim();
  const tokenOk = configuredToken && token &&
    Buffer.byteLength(token) === Buffer.byteLength(configuredToken) &&
    require('crypto').timingSafeEqual(Buffer.from(token), Buffer.from(configuredToken));
  if (tokenOk) {
    req.voiceAiAuthorized = true; req.voiceAiName = 'GobesNet Voice AI';
    req.voiceRole = 'voice_service'; req.voiceAccountId = 'voice_service';
    return next();
  }
  if (String(req.path || '').includes('/api/')) {
    return res.status(401).json({ ok: false, error: 'Sesi Cindy tidak terbukti. Login ulang di aplikasi lalu coba lagi.' });
  }
  return res.redirect('/admin/login');
}
function requireVoiceMenuAccess(req, res, next) {
  // Identitas Cindy terbukti (admin/teknisi/kasir dari sesi atau
  // token aplikasi) tidak boleh ditolak hanya karena menu sidebar
  // web disembunyikan/terkunci tampilannya. Matriks tool per peran
  // tetap ditegakkan adminAiTools (kasir/teknisi terbatas, admin
  // penuh). Token layanan bersama tetap lewat guard menu.
  if (['admin', 'tech', 'cashier', 'seller', 'collector'].includes(req.voiceRole)) return next();
  return requireSidebarMenuAccess('voice_assistant')(req, res, next);
}

function requireTechVoiceCheckedIn(req, res, next) {
  // v188 teknisi saja: Cindy tidak bisa ditanya data
  // tugas/jaringan sebelum absen masuk / sesudah pulang.
  // TTS notifikasi tetap bebas (bunyi darurat hidup).
  if (req.voiceRole !== 'tech') return next();
  const techId = Number(String(req.voiceAccountId || '').replace(/^tech:/, '')) ||
    Number(req.session?.techId || 0);
  try {
    const session = require('../services/attendanceService')
      .getAttendanceSessionState('technician', techId);
    if (session.checkedIn) return next();
    return res.status(403).json({ ok: false, code: 'ATTENDANCE_REQUIRED',
      attendanceRequired: true,
      error: session.zombieSession
        ? 'Sesi kemarin belum absen pulang. Absen pulang dulu, lalu absen masuk baru, baru tanya Cindy.'
        : session.status === 'checked_out'
          ? 'Anda sudah absen pulang hari ini. Cindy terkunci; absen masuk lagi bila masih bertugas.'
          : 'Absen masuk wajib dulu (foto kamera + GPS) sebelum bertanya ke Cindy.' });
  } catch (_) {
    return res.status(500).json({ ok: false,
      error: 'Status absensi belum bisa diperiksa. Coba lagi.' });
  }
}
router.post('/api/voice-assistant/ask', requireAdminOrVoiceToken, requireVoiceMenuAccess, requireTechVoiceCheckedIn, express.json({ limit: '16kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  let dedupe = null;
  try {
    const rawQuestion = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!rawQuestion) {
      return res.status(400).json({ ok: false, error: 'Pesan suara atau teks tidak boleh kosong.' });
    }
    if (rawQuestion.length > 2000) {
      return res.status(413).json({ ok: false, error: 'Pesan terlalu panjang, maksimal 2000 karakter.' });
    }
    const senderName = (typeof req.session?.adminUser === 'string' ? req.session.adminUser : req.session?.adminUser?.name) || req.voiceAiName || 'Pengguna Cindy';
    const voiceRole = req.voiceRole || 'voice_service';
    dedupe = moneyPolicy.claimAiQuestion({
      clientRequestId: typeof req.body?.clientRequestId === 'string' ? req.body.clientRequestId : '',
      scope: [voiceRole, req.voiceAccountId || senderName].join('|'),
      question: rawQuestion
    });
    if (dedupe.state === 'done') return res.json({ ...dedupe.result, duplicate: true });
    if (dedupe.state === 'pending') {
      // Audit 20: penanda pending eksplisit agar APK menunggu/
      // poll jawaban clientRequestId yang sama, bukan error dan
      // bukan memproses ulang.
      return res.status(409).json({ ok: false, pending: true,
        code: 'CINDY_PENDING',
        clientRequestId: typeof req.body?.clientRequestId === 'string' ? req.body.clientRequestId : '',
        error: 'Pertanyaan yang sama sedang diproses. Tunggu jawabannya, jangan kirim lagi.' });
    }
    if (dedupe.state === 'conflict') {
      return res.status(409).json({ ok: false, code: 'CINDY_CONFLICT', error: 'clientRequestId sudah dipakai untuk pertanyaan lain.' });
    }
    const answer = await telegramAi.askAi({
      question: rawQuestion,
      senderName,
      isAdmin: voiceRole === 'admin',
      extraContext: {
        phone: req.session?.adminUser?.phone || '',
        adminName: senderName,
        role: voiceRole,
        accountId: req.voiceAccountId || '',
        contextSource: 'admin_portal',
        restrictDangerousTools: voiceRole !== 'admin',
        req
      }
    });
    // Admin utama: jawaban Cindy tampil utuh tanpa sensor dan
    // tanpa pembersih simbol yang merusak nilai persis. Peran
    // lain/token layanan tetap dibersihkan seperti sebelumnya.
    const cleanDisplay = voiceRole === 'admin'
      ? String(answer ?? '')
      : (typeof telegramAi.cleanAiResponse === 'function'
        ? telegramAi.cleanAiResponse(answer) : answer);
    const speechText = voiceTts.cleanTextForSpeech(cleanDisplay);
    const payload = { ok: true, text: cleanDisplay, speechText };
    if (dedupe.complete) dedupe.complete(payload);
    res.json(payload);
  } catch (err) {
    // Semua throw sesudah claim melepaskan dedupe pending.
    try { if (dedupe && dedupe.fail) dedupe.fail(); } catch (_) {}
    logger.error('[VoiceAssistant] Error: ' + moneyPolicy.redactSensitiveText(err.message || err));
    res.status(500).json({ ok: false, error: 'Gagal memproses AI. Coba lagi sebentar.' });
  }
});

async function handleVoiceTts(req, res) {
  try {
    const rawText = typeof (req.body?.text ?? req.query?.text) === 'string'
      ? (req.body?.text ?? req.query?.text).trim() : '';
    if (!rawText) return res.status(400).send('Teks kosong');
    // Admin utama terautentikasi (voiceRole dari sesi/token staf
    // admin di requireAdminOrVoiceToken, bukan field klien): teks
    // dibacakan utuh tanpa sensor. NOC publik tidak lewat route
    // ini; teknisi/kasir/seller/kolektor/token layanan tetap
    // seketat TTS publik.
    const adminUtama = req.voiceRole === 'admin';
    const blocked = nocAiChat.classifyBlocked(rawText, { adminUtama });
    if (blocked.blocked && ['secret', 'injection', 'wrongdoing', 'internal'].includes(blocked.category)) {
      return res.status(403).json({ ok: false, error: 'Teks itu tidak bisa dibacakan.' });
    }
    const text = nocAiChat.redactSensitiveOutput(rawText, { adminUtama });
    if (text.length > nocAiChat.LIMITS.ttsTextMax) {
      return res.status(413).json({
        ok: false,
        error: `Teks suara terlalu panjang, maksimal ${nocAiChat.LIMITS.ttsTextMax} karakter.`
      });
    }
    const audioBuffer = await voiceTts.generateIndonesianSpeech(text);
    if (!audioBuffer) return res.status(500).send('Gagal membuat audio');
    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': audioBuffer.length,
      'Cache-Control': 'private, no-store'
    });
    res.send(audioBuffer);
  } catch (err) {
    logger.error('[VoiceTTS Route] Error: ' + moneyPolicy.redactSensitiveText(err.message || err));
    res.status(500).send('Error generate TTS');
  }
}
// POST utama (teks tidak masuk URL/log); GET dipertahankan kompatibilitas.
router.post('/api/voice-assistant/tts', requireAdminOrVoiceToken, requireVoiceMenuAccess, express.json({ limit: '16kb' }), handleVoiceTts);
router.get('/api/voice-assistant/tts', requireAdminOrVoiceToken, requireVoiceMenuAccess, handleVoiceTts);

router.get('/api/soundbox/poll', requireAdminSession, (req, res) => {
  try {
    const soundboxSvc = require('../services/soundboxService');
    const afterId = Number(req.query.afterId || 0);
    const role = req.session?.isCashier ? 'cashier' : 'admin';
    const events = soundboxSvc.getLatestEvents(afterId, 15, role);
    // latestId eksplisit (0 = belum ada event peran ini): client
    // baseline dari sini dan baseline ulang bila cursor > latest.
    const latestId = soundboxSvc.getLatestEventId(role);
    res.json({ success: true, events, latestId });
  } catch (err) {
    logger.error('[Soundbox Route] Poll error: ' + err.message);
    res.status(500).json({ success: false, message: err.message, events: [] });
  }
});

// Audit 26 #4: tes soundbox teks TETAP server (speechText dan
// amount kiriman diabaikan — kasir tidak bisa mengumumkan
// pembayaran palsu/teks bebas ke speaker admin), dibatasi
// 5x/menit per akun+IP. Tombol tes kasir/admin sah tetap jalan
// (UI hanya mengirim amount tetap, kini tidak dipakai).
const soundboxTestHits = new Map();
router.post('/api/soundbox/test', requireAdminSession, (req, res) => {
  try {
    const now = Date.now();
    const who = req.session?.isAdmin ? 'admin'
      : 'cashier:' + String(req.session?.cashierId || req.session?.cashierUsername || '');
    const key = who + '|' + String(req.ip || req.socket?.remoteAddress || 'unknown');
    const hits = (soundboxTestHits.get(key) || []).filter(t => now - t < 60000);
    if (hits.length >= 5) {
      soundboxTestHits.set(key, hits);
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ success: false,
        message: 'Terlalu sering tes soundbox. Tunggu 1 menit lalu coba lagi.' });
    }
    hits.push(now);
    soundboxTestHits.set(key, hits);
    if (soundboxTestHits.size > 5000) {
      for (const [k, v] of soundboxTestHits.entries()) {
        if (!v.some(t => now - t < 60000)) soundboxTestHits.delete(k);
      }
    }
    const soundboxSvc = require('../services/soundboxService');
    const id = soundboxSvc.queueSoundboxEvent({
      type: 'test',
      title: 'Uji Suara Kasir',
      speechText: 'Uji coba speaker kasir berhasil.',
      amount: 0,
      customerName: 'Admin Soundbox'
    });
    res.json({ success: true, eventId: id });
  } catch (err) {
    logger.error('[Soundbox Route] Test error: ' + err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/whatsapp/templates', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp_templates'), async (req, res) => {
  const comp = company();
  const defaultAutoBilling = `{{sapaan}}\n\n👤 *Pelanggan:* {{nama}}\n\nIni adalah pengingat sebelum tanggal jatuh tempo/isolir.\n\n📦 *Paket:* {{paket}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS:* Rp {{qris_nominal}}\n📅 *Periode:* {{rincian}}\n\nMohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\nTerima kasih atas kerja samanya.\nSalam,\nAdmin ${comp}`;
  
  const defaultQris = `{{sapaan}}\n\n👤 *Pelanggan:* {{nama}}\n\nBerikut rincian tagihan manual + Kode Bayar QRIS Anda:\n\n📦 *Paket:* {{paket}}\n📅 *Periode:* {{periode}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}\n\n{{qris_qr}}\n\nPortal pelanggan: {{link}}\n\nTerima kasih.`;

  const defaultSuccess = whatsappService.DEFAULT_PAYMENT_SUCCESS_TEMPLATE;

  const defaultIsolir = whatsappService.DEFAULT_ISOLIR_TEMPLATE;

  const templates = {
    whatsapp_auto_billing_message: whatsappService.normalizeReminderTemplate(db.getAppSetting('whatsapp_auto_billing_message', defaultAutoBilling)),
    whatsapp_billing_qris_message: whatsappService.normalizeQrisManualTemplate(db.getAppSetting('whatsapp_billing_qris_message', defaultQris)),
    whatsapp_payment_success_message: whatsappService.normalizePaymentSuccessTemplate(db.getAppSetting('whatsapp_payment_success_message', defaultSuccess)),
    whatsapp_broadcast_paid_message: whatsappService.normalizeBroadcastPaidTemplate(db.getAppSetting('whatsapp_broadcast_paid_message', '')),
    whatsapp_isolir_message: whatsappService.normalizeIsolirTemplate(db.getAppSetting('whatsapp_isolir_message', defaultIsolir)),
    whatsapp_ticket_new_message: db.getAppSetting('whatsapp_ticket_new_message', '') ||
      require('../utils/ticketGreeting').DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_new_message,
    whatsapp_ticket_assigned_message: db.getAppSetting('whatsapp_ticket_assigned_message', '') ||
      require('../utils/ticketGreeting').DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_assigned_message,
    whatsapp_ticket_status_message: db.getAppSetting('whatsapp_ticket_status_message', '') ||
      require('../utils/ticketGreeting').DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_status_message,
    whatsapp_ticket_completed_message: db.getAppSetting('whatsapp_ticket_completed_message', '') ||
      require('../utils/ticketGreeting').DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_completed_message,
    whatsapp_gangguan_message: whatsappService.normalizeCustomerTemplate('whatsapp_gangguan_message', db.getAppSetting('whatsapp_gangguan_message', '')),
    whatsapp_broadcast_message: whatsappService.normalizeCustomerTemplate('whatsapp_broadcast_message', db.getAppSetting('whatsapp_broadcast_message', '')),
    whatsapp_voucher_message: whatsappService.normalizeCustomerTemplate('whatsapp_voucher_message', db.getAppSetting('whatsapp_voucher_message', '')),
    whatsapp_topup_message: whatsappService.normalizeCustomerTemplate('whatsapp_topup_message', db.getAppSetting('whatsapp_topup_message', '')),
    whatsapp_registration_message: whatsappService.normalizeCustomerTemplate('whatsapp_registration_message', db.getAppSetting('whatsapp_registration_message', '')),
    whatsapp_otp_message: whatsappService.normalizeCustomerTemplate('whatsapp_otp_message', db.getAppSetting('whatsapp_otp_message', '')),
    whatsapp_birthday_message: whatsappService.normalizeCustomerTemplate('whatsapp_birthday_message', db.getAppSetting('whatsapp_birthday_message', '')),
    whatsapp_briefing_message: whatsappService.normalizeCustomerTemplate('whatsapp_briefing_message', db.getAppSetting('whatsapp_briefing_message', '')),
    whatsapp_briefing_admin_message: whatsappService.normalizeCustomerTemplate('whatsapp_briefing_admin_message', db.getAppSetting('whatsapp_briefing_admin_message', '')),
    whatsapp_briefing_teknisi_message: whatsappService.normalizeCustomerTemplate('whatsapp_briefing_teknisi_message', db.getAppSetting('whatsapp_briefing_teknisi_message', '')),
    whatsapp_briefing_seller_message: whatsappService.normalizeCustomerTemplate('whatsapp_briefing_seller_message', db.getAppSetting('whatsapp_briefing_seller_message', ''))
  };

  res.render('admin/whatsapp_templates', {
    title: 'Templat WhatsApp', waTab: 'templates',
    company: comp,
    activePage: 'whatsapp_templates',
    msg: flashMsg(req),
    templates
  });
});

router.post('/whatsapp/templates', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp_templates'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const {
      whatsapp_auto_billing_message,
      whatsapp_billing_qris_message,
      whatsapp_payment_success_message,
      whatsapp_broadcast_paid_message,
      whatsapp_isolir_message,
      whatsapp_ticket_new_message,
      whatsapp_ticket_assigned_message,
      whatsapp_ticket_status_message,
      whatsapp_ticket_completed_message,
      whatsapp_gangguan_message,
      whatsapp_broadcast_message,
      whatsapp_voucher_message,
      whatsapp_topup_message,
      whatsapp_registration_message,
      whatsapp_otp_message,
      whatsapp_birthday_message,
      whatsapp_briefing_message,
      whatsapp_briefing_admin_message,
      whatsapp_briefing_teknisi_message,
      whatsapp_briefing_seller_message
    } = req.body;

    db.saveAppSetting('whatsapp_auto_billing_message', whatsappService.normalizeReminderTemplate(whatsapp_auto_billing_message || ''));
    db.saveAppSetting('whatsapp_billing_qris_message', whatsappService.normalizeQrisManualTemplate(whatsapp_billing_qris_message || ''));
    db.saveAppSetting('whatsapp_payment_success_message', whatsappService.normalizePaymentSuccessTemplate(whatsapp_payment_success_message || ''));
    db.saveAppSetting('whatsapp_broadcast_paid_message', whatsappService.normalizeBroadcastPaidTemplate(whatsapp_broadcast_paid_message || ''));
    db.saveAppSetting('whatsapp_isolir_message', whatsappService.normalizeIsolirTemplate(whatsapp_isolir_message || ''));
    for (const [key, value] of Object.entries({
      whatsapp_ticket_new_message, whatsapp_ticket_assigned_message,
      whatsapp_ticket_status_message, whatsapp_ticket_completed_message
    })) {
      db.saveAppSetting(key, String(value || '').trim().slice(0, 4000));
    }
    for (const [key, value] of Object.entries({
      whatsapp_gangguan_message, whatsapp_broadcast_message,
      whatsapp_voucher_message, whatsapp_topup_message,
      whatsapp_registration_message, whatsapp_otp_message,
      whatsapp_birthday_message, whatsapp_briefing_message,
      whatsapp_briefing_admin_message,
      whatsapp_briefing_teknisi_message,
      whatsapp_briefing_seller_message
    })) {
      db.saveAppSetting(key, whatsappService
        .normalizeCustomerTemplate(key, value || ''));
    }

    req.session._msg = { type: 'success', text: 'Template WhatsApp berhasil disimpan ke database.' };
  } catch (e) {
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan template: ' + e.message };
  }
  res.redirect('/admin/whatsapp/templates');
});

async function whatsappConnectionSnapshot() {
  if (!require('../utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_enabled', true), true)) return { connection: 'close', connected: false, reason: 'WhatsApp dimatikan di pengaturan.' };
  const gatewayType = getSetting('wa_gateway_type', 'baileys');
  if (gatewayType === 'fonnte') {
    const ok = !!getSetting('fonnte_token', '');
    return { connection: ok ? 'open' : 'close', connected: ok, gateway: gatewayType, reason: ok ? '' : 'Token Fonnte belum diatur.' };
  }
  if (gatewayType === 'meta') {
    const ok = !!(getSetting('meta_phone_number_id', '') && getSetting('meta_access_token', ''));
    return { connection: ok ? 'open' : 'close', connected: ok, gateway: gatewayType, reason: ok ? '' : 'Meta WhatsApp belum lengkap diatur.' };
  }
  try {
    const { getWhatsappStatusSnapshot } = await import('../services/whatsappBot.mjs');
    const snap = getWhatsappStatusSnapshot() || {};
    return { ...snap, connected: snap.connection === 'open', gateway: gatewayType, reason: snap.connection === 'open' ? '' : 'WhatsApp belum terhubung. Pindai QR di menu WhatsApp dulu.' };
  } catch (_) {
    return { connection: 'close', connected: false, gateway: gatewayType, reason: 'Status WhatsApp belum terbaca.' };
  }
}

router.get('/whatsapp/broadcast', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), async (req, res) => {
  const comp = company();
  const defaultAutoBillingMsg =
    `{{sapaan}}\n\n👤 *Pelanggan:* {{nama}}\n\n` +
    `Ini adalah pengingat sebelum tanggal jatuh tempo/isolir.\n\n` +
    `📦 *Paket:* {{paket}}\n` +
    `💰 *Total Tagihan:* Rp {{tagihan}}\n` +
    `💰 *Nominal QRIS:* Rp {{qris_nominal}}\n` +
    `📅 *Periode:* {{rincian}}\n\n` +
    `Mohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\n` +
    `Terima kasih atas kerja samanya.\n` +
    `Salam,\nAdmin ${comp}`;
  const autoBillingMsg = whatsappService.normalizeReminderTemplate(db.getAppSetting('whatsapp_auto_billing_message', defaultAutoBillingMsg));
  const broadcastPaidMsg = whatsappService.normalizeBroadcastPaidTemplate(db.getAppSetting('whatsapp_broadcast_paid_message', ''));
  const gangguanMsg = whatsappService.normalizeCustomerTemplate('whatsapp_gangguan_message', db.getAppSetting('whatsapp_gangguan_message', ''));
  const broadcastGeneralMsg = whatsappService.normalizeCustomerTemplate('whatsapp_broadcast_message', db.getAppSetting('whatsapp_broadcast_message', ''));

  res.render('admin/broadcast', {
    title: 'Kirim Massal WhatsApp', waTab: 'broadcast', company: comp, activePage: 'broadcast', msg: flashMsg(req),
    broadcastStatus: global.broadcastStatus, waGuardPaused: broadcastStatusPayload().waGuardPaused, getSetting, broadcastDelay: getBroadcastDelaySeconds(), autoBillingMsg, broadcastPaidMsg, gangguanMsg, broadcastGeneralMsg, waConnection: await whatsappConnectionSnapshot()
  });
});

// Audit35 integrasi: status broadcast jujur + Pause Darurat WA
// agar banner/tombol UI baru sinkron dari polling (bukan hanya
// render awal). remaining dihitung dari angka nyata.
function broadcastStatusPayload() {
  const st = global.broadcastStatus || {};
  let waGuardPaused = false;
  try {
    const v = db.getAppSetting('wa_guard_paused', 0);
    waGuardPaused = require('../utils/backupSchedule').parseBooleanSetting(v, false); // Audit44 #1
  } catch (_) {}
  const total = Number(st.total) || 0;
  const sent = Number(st.sent) || 0;
  const failed = Number(st.failed) || 0;
  // Audit38 #3: klaim lama (sudah pernah dikirim campaign sama)
  // dihitung dilewati, BUKAN terkirim pada proses ini.
  const skipped = Number(st.skipped) || 0;
  // Audit36 integrasi: nama field server = UI persis
  // (stopping/stopRequested), bukan hanya state turunan.
  const stopping36 = Boolean(st.active && st.stopped);
  return { ...st, skipped, waGuardPaused, wa_guard_paused: waGuardPaused,
    stopping: stopping36, stopRequested: stopping36,
    stop_requested: stopping36,
    remaining: Math.max(0, total - sent - failed - skipped),
    state: st.active ? (st.stopped ? 'stopping' : st.paused ? 'paused' : 'active')
      : (st.stopped && total > 0 ? 'stopped' : total > 0 ? 'finished' : 'idle') };
}
router.get('/api/whatsapp/broadcast-status', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), async (req, res) => {
  // Audit38 S2: status koneksi WA ikut polling agar banner +
  // tombol kirim broadcast mengikuti WA putus/nyambung tanpa
  // muat ulang halaman.
  res.json({ ...broadcastStatusPayload(),
    waConnection: await whatsappConnectionSnapshot() });
});

// API: Pause Broadcast
router.post('/api/whatsapp/broadcast-pause', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), express.json(), (req, res) => {
  if (!['1', 'true', 'on', 'yes'].includes(String(req.body?.confirm_money_settings || req.query?.confirm_money_settings || '').trim().toLowerCase()))
    return res.status(409).json({ ok: false, error: 'Pause broadcast wajib konfirmasi (confirm_money_settings=1); status lama tidak diubah.' });
  if (!global.broadcastStatus.active) {
    return res.status(409).json({ ok: false, error: 'Tidak ada broadcast yang sedang berjalan.', status: broadcastStatusPayload() });
  }
  if (global.broadcastStatus.stopped) {
    return res.status(409).json({ ok: false, error: 'Broadcast sedang berhenti; tidak bisa dijeda.', status: broadcastStatusPayload() });
  }
  const wasPaused = global.broadcastStatus.paused === true;
  global.broadcastStatus.paused = true;
  logger.info('[Broadcast] Broadcast dipause oleh admin.');
  res.json({ ok: true, alreadyPaused: wasPaused,
    message: wasPaused ? 'Broadcast sudah dalam keadaan jeda.' : 'Broadcast berhasil dijeda.',
    status: broadcastStatusPayload() });
});

// API: Resume Broadcast
router.post('/api/whatsapp/broadcast-resume', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), express.json(), (req, res) => {
  // Audit38 #2: melanjutkan broadcast manual juga ditahan
  // selama maintenance restore (pause/stop tetap boleh).
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'broadcast manual');
  } catch (e) {
    return res.status(503).json({ ok: false, maintenance: true, error: e.message,
      status: broadcastStatusPayload() });
  }
  if (!global.broadcastStatus.active) {
    return res.status(409).json({ ok: false, error: 'Tidak ada broadcast yang sedang berjalan.', status: broadcastStatusPayload() });
  }
  if (global.broadcastStatus.stopped) {
    return res.status(409).json({ ok: false, error: 'Broadcast sudah diminta berhenti; tidak bisa dilanjutkan.', status: broadcastStatusPayload() });
  }
  const wasPaused = global.broadcastStatus.paused === true;
  global.broadcastStatus.paused = false;
  logger.info('[Broadcast] Broadcast dilanjutkan oleh admin.');
  res.json({ ok: true, wasPaused,
    message: wasPaused ? 'Broadcast dilanjutkan.' : 'Broadcast memang sedang berjalan (tidak dalam jeda).',
    status: broadcastStatusPayload() });
});

// API: Stop Broadcast
router.post('/api/whatsapp/broadcast-stop', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), express.json(), (req, res) => {
  if (!global.broadcastStatus.active) {
    return res.status(409).json({ ok: false, error: 'Tidak ada broadcast yang sedang berjalan.', status: broadcastStatusPayload() });
  }
  const alreadyStopping = global.broadcastStatus.stopped === true;
  global.broadcastStatus.stopped = true;
  global.broadcastStatus.paused = false;
  logger.info('[Broadcast] Broadcast dihentikan oleh admin.');
  // Jujur: loop berhenti di penerima berikutnya; pesan yang
  // sedang dikirim bisa tetap terkirim. Status polling yang
  // membuktikan berhenti penuh (active=false).
  res.json({ ok: true, alreadyStopping,
    message: alreadyStopping
      ? 'Permintaan henti sudah diterima sebelumnya; menunggu loop broadcast berhenti.'
      : 'Permintaan henti diterima; broadcast berhenti sebelum penerima berikutnya (pesan yang sedang dikirim bisa tetap terkirim).',
    status: broadcastStatusPayload() });
});

router.post('/whatsapp/broadcast', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    // Audit38 #2: broadcast manual ditahan selama maintenance
    // restore, sebelum delay disimpan/pesan apa pun dikirim.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'broadcast manual');
    const { target, message, delay: customDelay, batchSize: customBatchSize, hourlyLimit: customHourlyLimit } = req.body;
    if (!message) throw new Error('Pesan tidak boleh kosong');
    // Audit33 F6 preset: isi gangguan/promo kolom terpisah
    // (preset_type + preset_content/isi_gangguan/isi_promo untuk
    // UI kelompok tampilan). {{rincian}} preset TIDAK diisi
    // periode tagihan/strip; isi kosong = tolak kirim.
    const presetType = String(req.body.preset_type || req.body.presetType || '').trim().toLowerCase();
    // Isi dipilih SESUAI preset aktif: form mengirim kedua kolom
    // (gangguan+promo), isi lama kolom lain yang tersembunyi tidak
    // boleh menang atas isi preset yang sedang dipilih.
    const presetContent = String(
      presetType === 'gangguan'
        ? (req.body.isi_gangguan || req.body.preset_content || req.body.presetContent || '')
        : presetType === 'promo'
          ? (req.body.isi_promo || req.body.preset_content || req.body.presetContent || '')
          : (req.body.preset_content || req.body.presetContent ||
             req.body.isi_gangguan || req.body.isi_promo || req.body.rincian_isi || '')).trim();
    const looksGangguanPreset = /info gangguan|gangguan \/ pemeliharaan/i.test(message) &&
      /\{\{rincian\}\}/i.test(message);
    const looksPromoPreset = presetType === 'promo';
    if ((presetType === 'gangguan' || looksGangguanPreset) && !presetContent)
      throw new Error('Isi gangguan wajib diisi dulu (kolom isi gangguan) sebelum broadcast preset gangguan dikirim. Periode tagihan tidak dipakai sebagai isi gangguan.');
    if (looksPromoPreset && !presetContent)
      throw new Error('Isi promo wajib diisi dulu (kolom isi promo) sebelum broadcast preset promo dikirim. Periode tagihan tidak dipakai sebagai isi promo.');
    const isPreset = ['gangguan', 'promo'].includes(presetType) || looksGangguanPreset;
    const waConnection = await whatsappConnectionSnapshot();
    if (!waConnection.connected) throw new Error(waConnection.reason || 'WhatsApp belum terhubung. Broadcast tidak dijalankan.');
    
    // Smart Rate Limit Settings
    // Audit40 #5: jeda broadcast manual adalah pengaturan
    // sensitif yang sama dengan Pengaturan/auto-billing.
    // Nilainya TIDAK disimpan di sini: dulu tersimpan sebelum
    // cek broadcast aktif/penerima, jadi broadcast yang gagal
    // tetap mengubah jeda permanen tanpa konfirmasi/audit.
    const currentDelay40 = getBroadcastDelaySeconds();
    const hasCustomDelay40 = customDelay !== undefined && customDelay !== '';
    const newDelay40 = hasCustomDelay40
      ? normalizeBroadcastDelaySeconds(customDelay) : currentDelay40;
    const delayChanged40 = hasCustomDelay40 && newDelay40 !== currentDelay40;
    const baseDelayMs = newDelay40 * 1000;
    // Audit41: batchSize/hourlyLimit berbatas keras; naik di atas
    // aman 15/80 wajib konfirmasi (dicek sesudah penerima valid
    // di bawah bersama jeda), nilai rusak ditolak bukan ditebak.
    const rate41 = require('../services/moneyAudit35Service')
      .broadcastRateDecision41({ batchSize: customBatchSize,
        hourlyLimit: customHourlyLimit, confirm: true });
    if (!rate41.ok && !rate41.confirmRequired) throw new Error(rate41.message);
    const batchSize = rate41.batchSize;
    const batchPauseMs = 120000; // Pause 2 menit setelah setiap batch (lebih aman)
    const hourlyLimit = rate41.hourlyLimit;

    if (global.broadcastStatus.active) {
      throw new Error('Ada proses broadcast yang sedang berjalan. Silakan tunggu hingga selesai.');
    }

    let customers = [];
    const allCust = customerSvc.getAllCustomers();
    
    if (target === 'all') {
      customers = allCust;
    } else if (target === 'active') {
      customers = allCust.filter(c =>
        require('../utils/moneyStatus').isCustomerActiveStatus(c.status));
    } else if (target === 'suspended') {
      // Audit41 integrasi: target "Terisolir" mencakup ejaan
      // legacy isolated/isolir, sama definisi pusat status.
      customers = allCust.filter(c =>
        require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(c.status));
    } else if (target === 'unpaid') {
      // Audit34 S22: target tertagih saja (periode depan/Rp0 keluar).
      const money33due = require('../services/moneyAudit33Service');
      const nowWib = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
      customers = allCust.filter(c =>
        money33due.dueSummaryForCustomer(c,
          billingSvc.getUnpaidInvoicesByCustomerId(c.id) || [], nowWib).total > 0);
    }

    // Audit33 F6: kelompokkan per nomor (08..=628..). Satu nomor
    // banyak pelanggan: sapaan Kak + rincian nama, bukan nama
    // pelanggan pertama saja.
    const money33bc = require('../services/moneyAudit33Service');
    const uniqueCustomers = money33bc.groupRecipientsByPhone(customers)
      .map((g) => ({ ...g.customers[0], _groupCustomers: g.customers,
        _groupNames: g.names, _greetingName: g.greetingName }));

    if (uniqueCustomers.length === 0) {
      throw new Error('Tidak ada nomor pelanggan yang valid untuk target tersebut.');
    }

    // Audit40 #5: sesudah cek broadcast aktif + penerima valid,
    // perubahan jeda wajib konfirmasi; tanpa konfirmasi tidak
    // ada jeda tersimpan dan tidak ada pesan terkirim.
    const rateConfirm41 = require('../services/moneyAudit35Service')
      .broadcastRateDecision41({ batchSize: customBatchSize,
        hourlyLimit: customHourlyLimit,
        confirm: req.body.confirm_money_settings });
    if (!rateConfirm41.ok) throw new Error(rateConfirm41.message);
    if (delayChanged40 && !['1', 'true', 'on', 'yes'].includes(
        String(req.body.confirm_money_settings || '').trim().toLowerCase())) {
      throw new Error('Perubahan jeda broadcast (' + currentDelay40 +
        ' -> ' + newDelay40 + ' detik) wajib konfirmasi: centang ' +
        'konfirmasi pengaturan pembayaran lalu kirim lagi. ' +
        'Jeda lama tidak diubah dan broadcast tidak dijalankan.');
    }
    if (delayChanged40) {
      saveBroadcastDelaySeconds(newDelay40);
      try { require('../services/auditTrailService').logAuditTrail({
        action: 'MONEY_SETTINGS_CHANGE', entity_type: 'settings',
        entity_id: 'whatsapp_broadcast',
        actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
        details: { changedKeys: ['whatsapp_broadcast_delay'],
          oldDelay: currentDelay40, newDelay: newDelay40,
          source: 'broadcast_manual' } }); } catch (_) {}
    }
    
    if (rateConfirm41.raised) {
      try { require('../services/auditTrailService').logAuditTrail({
        action: 'BROADCAST_RATE_RAISED', entity_type: 'settings',
        entity_id: 'whatsapp_broadcast', actor_type: 'admin',
        actor_name: req.session.adminUser || 'Admin',
        details: { batchSize, hourlyLimit,
          defaults: rateConfirm41.defaults, target: String(target || ''),
          recipients: uniqueCustomers.length } }); } catch (_) {}
    }
    // Initialize Tracker dengan Smart Rate Limit
    global.broadcastStatus = {
      active: true,
      total: uniqueCustomers.length,
      sent: 0,
      failed: 0,
      skipped: 0,
      startTime: new Date(),
      paused: false,
      stopped: false,
      currentBatch: 0,
      messagesPerHour: 0,
      hourlyLimit: hourlyLimit
    };

    const sendMessageAsync = async () => {
      let batchCount = 0;
      let windowStartTime = Date.now();
      let messagesInCurrentHour = 0;

      let guardHeld = false;
      for (let i = 0; i < uniqueCustomers.length; i++) {
        if (guardHeld) break;
        if (global.broadcastStatus.stopped) {
          logger.info('[Broadcast] Dihentikan oleh admin.');
          break;
        }

        while (global.broadcastStatus.paused) {
          await new Promise(r => setTimeout(r, 1000));
          if (global.broadcastStatus.stopped) break;
        }
        if (global.broadcastStatus.stopped) break;

        // Rate Limiting: Cek batas per jam
        const now = Date.now();
        if (now - windowStartTime >= 3600000) {
          windowStartTime = now;
          messagesInCurrentHour = 0;
          global.broadcastStatus.messagesPerHour = 0;
        }

        if (messagesInCurrentHour >= hourlyLimit) {
          const waitTimeMs = 3600000 - (now - windowStartTime);
          logger.info(`[Broadcast] Batas per jam tercapai (${hourlyLimit} pesan). Menunggu ${Math.ceil(waitTimeMs / 60000)} menit...`);
          await new Promise(r => setTimeout(r, waitTimeMs));
          windowStartTime = Date.now();
          messagesInCurrentHour = 0;
          global.broadcastStatus.messagesPerHour = 0;
        }

        const cust = uniqueCustomers[i];
        let bcClaims34 = null;
        let attemptCount = 0;
        const maxAttempts = 3;

        while (attemptCount < maxAttempts) {
          try {
            // Smart Random Delay
            const randomDelay = getRandomDelay(baseDelayMs, 2000);
            await new Promise(r => setTimeout(r, randomDelay));

            // Format Pesan dengan Spintax
            const bcGreeting = require('../utils/ticketGreeting');
            const groupCust = cust._groupCustomers && cust._groupCustomers.length
              ? cust._groupCustomers : [cust];
            const duePerCust = groupCust.map((gc) => money33bc.dueSummaryForCustomer(
              gc, billingSvc.getUnpaidInvoicesByCustomerId(gc.id) || [],
              new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }))));
            const groupTotal = duePerCust.reduce((sum, d) => sum + d.total, 0);
            const rincianPerNama = groupCust.length > 1
              ? duePerCust.map((d) => `• *${d.name || 'Pelanggan'}*: ` +
                  `${d.periodText || 'tidak ada tunggakan tertagih'}` +
                  ` (Rp ${d.total.toLocaleString('id-ID')})`).join('\n')
              : (duePerCust[0]?.periodText || '-');
            // Audit38 integrasi: nilai fakta pelanggan ditandai
            // kurungnya; isi preset admin tetap template (spintax
            // sah diurai parseSpintax di bawah), replacer fungsi
            // mencegah $& di fakta/preset merusak pesan.
            const bcFact = (v) => bcGreeting.protectFactBraces(v ?? '');
            let formattedMsg = message
              .replace(/\{\{sapaan\}\}|\{sapaan\}/gi,
                () => bcFact(bcGreeting.sapaanPelanggan(cust._greetingName || '')))
              .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi,
                () => bcGreeting.waktuSapaan())
              .replace(/{{nama}}/gi, () => bcFact((cust._groupNames && cust._groupNames.join(', ')) || cust.name || 'Pelanggan'))
              .replace(/{{tagihan}}/gi, () => groupTotal.toLocaleString('id-ID'))
              .replace(/{{rincian}}/gi, () => isPreset ? presetContent : bcFact(rincianPerNama))
              .replace(/{{paket}}/gi, () => bcFact(cust.package_name || '-'))
              .replace(/{{periode}}/gi, () => bcFact(rincianPerNama))
              .replace(/{{rincian_detail}}/gi, () => bcFact(groupCust.length > 1 ? rincianPerNama : ''))
              .replace(/{{link_portal}}/gi, () => (getSetting('public_base_url', '') || 'https://www.gobes.my.id') + '/customer/login')
              .replace(/{{link}}/gi, () => (getSetting('public_base_url', '') || 'https://www.gobes.my.id') + '/customer/login');

            const { parseSpintax } = await import('../services/whatsappBot.mjs');
            formattedMsg = parseSpintax(formattedMsg);
            formattedMsg = addMessageVariation(formattedMsg, i);

            // Audit34 S22: claim persisten per pelanggan+nomor sama
            // broadcast28; retry/klik ulang tidak dobel.
            if (!bcClaims34) {
              // Audit38 #3: kunci campaign memuat target + preset
              // (jenis + isi) selain pesan+tanggal. Pesan template
              // sama untuk target/preset berbeda bukan campaign
              // sama, penerimanya tidak boleh terblokir klaim lama.
              const bcCampaign = 'broadcast-manual:' +
                require('../services/moneyAudit34Service').wibDateString(new Date()) + ':' +
                require('../services/moneyAudit32Service').fingerprint([
                  String(target || ''), presetType || 'manual',
                  presetContent || '', message]).slice(0, 16);
              bcClaims34 = groupCust.map((gc) =>
                require('../services/moneyAudit34Service').claimBroadcastRecipient(db, {
                  campaign: bcCampaign, customerId: gc.id, phone: gc.phone || cust.phone }));
              if (!bcClaims34.some((cl) => cl.claimed)) {
                // Klaim lama = sudah dikirim campaign yang sama
                // sebelumnya; status proses ini jujur dilewati,
                // tidak dihitung terkirim lagi.
                global.broadcastStatus.skipped =
                  (Number(global.broadcastStatus.skipped) || 0) + 1;
                break;
              }
            }
            const bcClaims = bcClaims34;
            // Audit akhir WA: preset gangguan/promo memakai
            // konteksnya sendiri agar unsur sopan wajib
            // (mohon maaf gangguan) dipastikan corong sapaan,
            // bukan konteks broadcast umum.
            const bcOk = await waSvc.sendWhatsAppMessage(cust.phone, formattedMsg, { category: 'broadcast', dedupeKey: bcClaims[0].key, recipientRole: 'customer', customerName: cust._greetingName || '', customerContext: presetType === 'gangguan' || looksGangguanPreset ? 'gangguan' : presetType === 'promo' ? 'promo' : 'broadcast' });
            if (!bcOk || bcOk.sent !== true) throw new Error('Gagal kirim pesan broadcast');
            global.broadcastStatus.sent++;
            messagesInCurrentHour++;
            global.broadcastStatus.messagesPerHour = messagesInCurrentHour;
            batchCount++;
            
            // Batch Processing: Pause setelah N pesan
            if (batchCount >= batchSize && i < uniqueCustomers.length - 1) {
              logger.info(`[Broadcast] Selesai batch ${global.broadcastStatus.currentBatch + 1} (${batchSize} pesan). Pause ${Math.floor(batchPauseMs / 1000)} detik...`);
              global.broadcastStatus.currentBatch++;
              await new Promise(r => setTimeout(r, batchPauseMs));
              batchCount = 0;
            }
            
            break; // Sukses, keluar dari retry loop
          } catch (e) {
            attemptCount++;
            const errorMsg = e.message || e.toString();

            if (/WA_GUARD_HELD/.test(errorMsg)) {
              // Ditahan penjaga anti-spam: berhenti, jangan retry dan
              // jangan lanjut membanjiri antrean ke pelanggan berikutnya.
              logger.warn(`[Broadcast] Berhenti: ${moneyPolicy.redactSensitiveText(errorMsg)}`);
              guardHeld = true;
              // Terbukti belum terkirim: lepas claim agar kirim
              // ulang sah sesudah penjaga pulih tidak terblokir.
              if (bcClaims34) for (const cl of bcClaims34) {
                if (cl.claimed) { try {
                  require('../services/moneyAudit34Service')
                    .releaseBroadcastClaim(db, cl.key);
                } catch (_) {} }
              }
              global.broadcastStatus.failed++;
              break;
            }
            // Cek apakah error permanent (tidak perlu retry)
            if (isPermanentError(errorMsg)) {
              logger.warn(`[Broadcast] SKIP: Error permanent untuk ${moneyPolicy.maskIdForLog(cust.phone)} - ${moneyPolicy.redactSensitiveText(errorMsg)}`);
              // Audit38 #3: gagal permanen = terbukti tidak
              // terkirim; klaim dilepas agar sesudah nomor/data
              // diperbaiki kirim ulang sah tidak terblokir klaim
              // campaign ini selamanya.
              if (bcClaims34) for (const cl of bcClaims34) {
                if (cl.claimed) { try {
                  require('../services/moneyAudit34Service')
                    .releaseBroadcastClaim(db, cl.key);
                } catch (_) {} }
              }
              global.broadcastStatus.failed++;
              break; // Skip retry langsung ke pelanggan berikutnya
            }
            
            // Error temporary, bisa retry
            logger.error(`[Broadcast] Gagal kirim ke ${moneyPolicy.maskIdForLog(cust.phone)} (attempt ${attemptCount}/${maxAttempts}): ${moneyPolicy.redactSensitiveText(errorMsg)}`);
            
            if (attemptCount >= maxAttempts) {
              logger.warn(`[Broadcast] Max attempts tercapai untuk ${moneyPolicy.maskIdForLog(cust.phone)}`);
              global.broadcastStatus.failed++;
            } else {
              // Exponential backoff untuk retry
              const backoffDelay = getBackoffDelay(attemptCount);
              logger.info(`[Broadcast] Retry ke ${moneyPolicy.maskIdForLog(cust.phone)} dalam ${Math.floor(backoffDelay / 1000)} detik...`);
              await new Promise(r => setTimeout(r, backoffDelay));
            }
          }
        }
      }
      
      global.broadcastStatus.active = false;
      logger.info(`[Broadcast] Selesai. Terkirim: ${global.broadcastStatus.sent}, Gagal: ${global.broadcastStatus.failed}, Dilewati klaim lama: ${Number(global.broadcastStatus.skipped) || 0}`);
    };
    
    sendMessageAsync(); 

    req.session._msg = { type: 'success', text: `Broadcast sedang diproses untuk dikirim ke ${uniqueCustomers.length} pelanggan dengan smart rate limit.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal Broadcast: ' + e.message };
  }
  res.redirect('/admin/whatsapp/broadcast');
});

router.post('/whatsapp/auto-billing', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('broadcast'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    // Audit39 #3: sama POST /settings — ditahan selama
    // maintenance, perubahan sensitif wajib konfirmasi
    // (confirm_money_settings) + audit nama kunci saja.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'perubahan broadcast tagihan otomatis');
    const enabled = req.body && req.body.enabled ? true : false;
    const billingEnabled = req.body && req.body.billing_enabled ? true : false;
    const next = { whatsapp_auto_billing_enabled: enabled, whatsapp_billing_to_customer_enabled: billingEnabled };
    if (req.body && req.body.delay !== undefined && req.body.delay !== '') {
      next.whatsapp_broadcast_delay = normalizeBroadcastDelaySeconds(req.body.delay);
    }
    const msg = req.body && typeof req.body.message === 'string' ? req.body.message.trim() : '';
    if (msg) {
      next.whatsapp_auto_billing_message =
        whatsappService.normalizeReminderTemplate(msg);
    }
    const paidMsg = req.body && typeof req.body.paid_message === 'string' ? req.body.paid_message.trim() : '';
    if (paidMsg) {
      next.whatsapp_broadcast_paid_message =
        whatsappService.normalizeBroadcastPaidTemplate(paidMsg);
    }
    const currentAutoBilling = {
      whatsapp_auto_billing_enabled: getSetting('whatsapp_auto_billing_enabled', false),
      whatsapp_billing_to_customer_enabled: getSetting('whatsapp_billing_to_customer_enabled', true),
      whatsapp_broadcast_delay: getBroadcastDelaySeconds(),
      // Templat tersimpan dibandingkan sesudah normalisasi yang
      // sama agar simpan ulang tanpa ubah tidak palsu berubah.
      whatsapp_auto_billing_message: whatsappService.normalizeReminderTemplate(
        db.getAppSetting('whatsapp_auto_billing_message', '')),
      whatsapp_broadcast_paid_message: whatsappService.normalizeBroadcastPaidTemplate(
        db.getAppSetting('whatsapp_broadcast_paid_message', '')),
    };
    const changedAutoBillingKeys = require('../services/moneyAudit35Service')
      .changedSensitiveSettings35(next, currentAutoBilling);
    if (changedAutoBillingKeys.length &&
        !['1', 'true', 'on', 'yes'].includes(String(req.body.confirm_money_settings || '').trim().toLowerCase())) {
      throw new Error('Perubahan broadcast tagihan otomatis (' + changedAutoBillingKeys.join(', ') +
        ') wajib konfirmasi: centang konfirmasi pengaturan pembayaran lalu simpan lagi. Pengaturan lama tidak diubah.');
    }
    // Templat tetap di app_settings DB (pembaca memakai
    // getAppSetting); saklar/jeda di settings.json. Keduanya
    // hanya ditulis sesudah lolos maintenance + konfirmasi.
    const templateNext = {};
    for (const k of ['whatsapp_auto_billing_message', 'whatsapp_broadcast_paid_message']) {
      if (next[k] !== undefined) { templateNext[k] = next[k]; delete next[k]; }
    }
    saveSettings(next);
    for (const [k, v] of Object.entries(templateNext)) db.saveAppSetting(k, v);
    if (changedAutoBillingKeys.length) {
      try { require('../services/auditTrailService').logAuditTrail({
        action: 'MONEY_SETTINGS_CHANGE', entity_type: 'settings', entity_id: 'whatsapp_auto_billing',
        actor_type: 'admin', actor_name: req.session.adminUser || 'Admin',
        details: { changedKeys: changedAutoBillingKeys } }); } catch (_) {}
    }
    req.session._msg = { type: 'success', text: `Broadcast tagihan otomatis tanggal 28 ${enabled ? 'diaktifkan' : 'dimatikan'}. Notifikasi tagihan ke pelanggan ${billingEnabled ? 'diaktifkan' : 'dimatikan'}.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menyimpan pengaturan: ' + e.message };
  }
  res.redirect('/admin/whatsapp/broadcast');
});

router.get('/api/whatsapp/status', requireAdmin, async (req, res) => {
    try {
      if (!require('../utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_enabled', true), true)) {
        return res.json({ connection: 'close', gateway: getSetting('wa_gateway_type', 'baileys'), enabled: false, message: 'WhatsApp dimatikan di pengaturan.' });
      }
      const gatewayType = getSetting('wa_gateway_type', 'baileys');
      if (gatewayType === 'fonnte') {
        const token = getSetting('fonnte_token', '');
        res.json({
          connection: token ? 'open' : 'close',
          gateway: 'fonnte',
          user: { id: 'fonnte_gateway', name: 'Fonnte Gateway' },
          lastUpdate: new Date().toISOString()
        });
      } else if (gatewayType === 'meta') {
        const phoneId = getSetting('meta_phone_number_id', '');
        const token = getSetting('meta_access_token', '');
        res.json({ connection: (phoneId && token) ? 'open' : 'connecting', gateway: 'meta' });
      } else {
        const { getWhatsappStatusSnapshot, startWhatsAppBot, isBotRunning } = await import('../services/whatsappBot.mjs');
        let snapshot = getWhatsappStatusSnapshot();
        if (require('../utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_enabled', true), true) && !isBotRunning() && snapshot.connection !== 'open' && snapshot.connection !== 'qr' && !snapshot.nextReconnectAt) {
          startWhatsAppBot().catch(err => logger.error('Auto start Baileys error: ' + err.message));
          snapshot = getWhatsappStatusSnapshot();
        }
        res.json(snapshot);
      }
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

router.post('/whatsapp/test-notification', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), async (req, res) => {
  try {
    // Tombol uji tidak boleh aktif/mengirim saat sesi putus: server
    // memeriksa ulang, bukan percaya tombol UI saja.
    if (!require('../utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_enabled', true), true)) throw new Error('WhatsApp dimatikan di pengaturan.');
    const gatewayType = getSetting('wa_gateway_type', 'baileys');
    if (gatewayType === 'baileys') {
      const { getWhatsappStatusSnapshot } = await import('../services/whatsappBot.mjs');
      if (getWhatsappStatusSnapshot().connection !== 'open') {
        throw new Error('WhatsApp belum terhubung. Tunggu status Terhubung, lalu coba lagi.');
      }
    } else if (gatewayType === 'fonnte' && !getSetting('fonnte_token', '')) {
      throw new Error('Token Fonnte belum diatur.');
    } else if (gatewayType === 'meta' && !(getSetting('meta_phone_number_id', '') && getSetting('meta_access_token', ''))) {
      throw new Error('Meta WhatsApp belum lengkap diatur.');
    }
    const waSvc = require('../services/whatsappService');
    const adminNumbers = getSetting('whatsapp_admin_numbers', []);
    const legacyNumbers = getSetting('admins', []);
    let adminPhone = getSetting('company_phone', '');
    if (Array.isArray(adminNumbers) && adminNumbers.length > 0) {
      adminPhone = adminNumbers[0];
    } else if (Array.isArray(legacyNumbers) && legacyNumbers.length > 0) {
      adminPhone = legacyNumbers[0];
    }
    if (!adminPhone) {
      throw new Error('Nomor WhatsApp admin belum dikonfigurasi di Pengaturan WhatsApp / Perusahaan.');
    }

    logger.info('[WA Test] Mengirim test notifikasi ke nomor admin.');
    const msg =
      `🧪 *TEST NOTIFIKASI WHATSAPP*\n\n` +
      `✅ Jika pesan ini masuk, berarti notifikasi WhatsApp dari Billing System sudah berfungsi dengan baik.\n` +
      `📅 Waktu: ${getNowLocal()}`;
    const ok = await waSvc.sendWhatsAppMessage(adminPhone, msg, { category: 'manual' });
    if (!ok || ok.sent !== true) throw new Error('Gagal mengirim pesan test WhatsApp.');
    logger.info('[WA Test] Test notifikasi sukses terkirim ke admin.');
    req.session._msg = { type: 'success', text: 'Test notifikasi WhatsApp berhasil dikirim ke nomor admin.' };
  } catch (e) {
    logger.error(`[WA Test] Gagal mengirim test notifikasi: ${e.message}`);
    req.session._msg = { type: 'error', text: 'Gagal kirim test WhatsApp: ' + e.message };
  }
  res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/reset', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), (req, res) => {
  try {
    const authFolder = getSetting('whatsapp_auth_folder', 'auth_info_baileys');
    // Pagar audit20: hanya subfolder sesi sah di dalam aplikasi
    // yang boleh dihapus rekursif. Nilai '.'/'database'/keluar
    // aplikasi (mis. dari restore backup) ditolak, tidak dihapus.
    const folderPath = resolveWaAuthFolder(path.join(__dirname, '..'), authFolder);
    if (!folderPath) {
      logger.error('[WA] Reset sesi ditolak: whatsapp_auth_folder tidak sah.');
      req.session._msg = { text: 'Reset sesi dibatalkan: folder sesi WhatsApp di pengaturan tidak sah, tidak ada yang dihapus. Periksa whatsapp_auth_folder (bawaan: auth_info_baileys).', type: 'danger' };
      return res.redirect('/admin/whatsapp');
    }
    
    if (fs.existsSync(folderPath)) {
      fs.rmSync(folderPath, { recursive: true, force: true });
      logger.info(`[WA] Session reset by admin. Folder ${path.basename(folderPath)} deleted.`);
      
      // Trigger restart bot secara asinkron
      import('../services/whatsappBot.mjs').then(m => m.restartWhatsAppBot()).catch(e => {
        logger.error('Failed to trigger WA restart:', e.message);
      });

      req.session._msg = { text: 'Sesi WhatsApp berhasil dihapus. Bot sedang memulai ulang, silakan tunggu QR Code muncul.', type: 'success' };
    } else {
      req.session._msg = { text: 'Folder sesi tidak ditemukan atau sudah dihapus.', type: 'warning' };
    }
    res.redirect('/admin/whatsapp');
  } catch (e) {
    logger.error('Failed to reset WA session:', e.message);
    req.session._msg = { text: 'Gagal menghapus sesi: ' + e.message, type: 'danger' };
    res.redirect('/admin/whatsapp');
  }
});

router.post('/whatsapp/repair-keys', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), async (req, res) => {
  try {
    const { cleanStaleSessionKeys, restartWhatsAppBot } = await import('../services/whatsappBot.mjs');
    const cleaned = cleanStaleSessionKeys();
    await restartWhatsAppBot();
    req.session._msg = {
      text: `Berhasil membersihkan ${cleaned} cache session/pre-key usang. Bot Baileys telah di-refresh tanpa perlu scan QR ulang.`,
      type: 'success'
    };
    res.redirect('/admin/whatsapp');
  } catch (e) {
    logger.error('Failed to repair WA session keys:', e.message);
    req.session._msg = { text: 'Gagal memperbaiki session keys: ' + e.message, type: 'danger' };
    res.redirect('/admin/whatsapp');
  }
});

// ─── ROUTERS (MULTI-ROUTER) ──────────────────────────────────────────────────
router.get('/routers', requireAdminSession, requireSidebarMenuAccess('routers'), (req, res) => {
  res.render('admin/routers', {
    title: 'Manajemen Router', company: company(), activePage: 'routers',
    // Password router tampil penuh khusus admin login (Imam
    // 2026-12-22); kasir terhalang guard dan tidak menerima field ini.
    // role/roleLabel: label sumber PPPoE vs Hotspot Voucher yang sama
    // dengan Monitoring/NOC, supaya kartu tidak tercampur peran.
    routers: mikrotikService.getAllRouters().map((r) => {
      const role = routerRoleOf(r.id);
      return {
        id: r.id, name: r.name, host: r.host, port: r.port, user: r.user,
        password_display: req.session?.isAdmin ? String(r.password || '') : '',
        description: r.description || '', is_active: r.is_active,
        role, roleLabel: routerRoleLabel(role, r.name),
      };
    }), msg: flashMsg(req)
  });
});

// ─── PROMO SLIDES ─────────────────────────────────────────────────────────────
router.get('/promo-slides', requireAdminSession, requireSidebarMenuAccess('promo_slides'), (req, res) => {
  try {
    const slides = db.prepare(`
      SELECT * FROM promo_slides 
      ORDER BY sort_order ASC, id ASC
    `).all().map((slide) => ({
      ...slide,
      image_exists: slide.image_path ? uploadExists(slide.image_path) : false
    }));
    
    res.render('admin/promo_slides', {
      title: 'Manajemen Gambar Promo',
      company: company(),
      activePage: 'promo_slides',
      slides: slides || [],
      msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
    res.redirect('/admin');
  }
});

router.get('/api/promo-slides/:id', requireAdminSession, requireSidebarMenuAccess('promo_slides'), (req, res) => {
  try {
    const slide = db.prepare('SELECT * FROM promo_slides WHERE id = ?').get(Number(req.params.id));
    if (!slide) return res.status(404).json({ error: 'Gambar promo tidak ditemukan' });
    res.json({ ...slide, image_exists: slide.image_path ? uploadExists(slide.image_path) : false });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function validatePromoInput(body) {
  const title = String(body.title || '').trim();
  if (!title) throw new Error('Judul promo wajib diisi');
  const url = String(body.url || '').trim();
  if (url && !/^https?:\/\//i.test(url) &&
      !(url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\'))) {
    throw new Error('Tautan promo harus diawali http://, https://, atau jalur lokal /');
  }
  const sd = String(body.start_date || ''), ed = String(body.end_date || '');
  const okDate = (v) => !v || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00').getTime()));
  if (!okDate(sd) || !okDate(ed)) throw new Error('Tanggal promo tidak valid');
  if (sd && ed && sd > ed) throw new Error('Tanggal mulai tidak boleh sesudah tanggal akhir');
  const sortRaw = String(body.sort_order ?? '').trim();
  const sortOrder = sortRaw === '' ? 0 : Number(sortRaw);
  if (!Number.isSafeInteger(sortOrder) || Math.abs(sortOrder) > 100000) {
    throw new Error('Urutan promo harus bilangan bulat.');
  }
  return { title, url, start_date: sd || null, end_date: ed || null, sort_order: sortOrder };
}
function promoImageFilePath(imagePath) {
  // Hanya file di folder promo yang boleh dihapus dari disk.
  const base = path.resolve(__dirname, '..', 'public', 'uploads', 'promo_slides');
  const full = path.resolve(__dirname, '..', 'public', String(imagePath || ''));
  return full.startsWith(base + path.sep) ? full : null;
}

router.post('/promo-slides', requireAdminSession, requireSidebarMenuAccess('promo_slides'), verifiedAdminImage(promoUpload.single('image'), ['.jpg', '.png', '.gif', '.webp'], () => '/admin/promo-slides', 'Gambar promo'), (req, res) => {
  try {
    const { description, open_in_new_tab, is_active } = req.body;
    const { title, url, start_date, end_date, sort_order } = validatePromoInput(req.body);

    if (!req.file) throw new Error('Gambar wajib diunggah');
    
    const imagePath = `/uploads/promo_slides/${req.file.filename}`;
    
    db.prepare(`
      INSERT INTO promo_slides (title, description, image_path, url, open_in_new_tab, sort_order, start_date, end_date, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      title,
      String(description || '').trim(),
      imagePath,
      url,
      parseSettingBool(open_in_new_tab) === true ? 1 : 0,
      sort_order,
      start_date,
      end_date,
      parseSettingBool(is_active) === true ? 1 : 0
    );
    
    req.session._msg = { type: 'success', text: 'Gambar promo berhasil ditambahkan' };
  } catch (e) {
    removeUploadedFile(req);
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/promo-slides');
});

router.post('/promo-slides/:id/update', requireAdminSession, requireSidebarMenuAccess('promo_slides'), verifiedAdminImage(promoUpload.single('image'), ['.jpg', '.png', '.gif', '.webp'], () => '/admin/promo-slides', 'Gambar promo'), (req, res) => {
  try {
    const { description, open_in_new_tab, is_active } = req.body;
    const { title, url, start_date, end_date, sort_order } = validatePromoInput(req.body);
    const slideId = Number(req.params.id);
    
    const slide = db.prepare('SELECT * FROM promo_slides WHERE id = ?').get(slideId);
    if (!slide) throw new Error('Gambar promo tidak ditemukan');
    
    let imagePath = slide.image_path;
    let oldImagePath = null;
    
    if (req.file) {
      oldImagePath = slide.image_path;
      imagePath = `/uploads/promo_slides/${req.file.filename}`;
    }
    
    db.prepare(`
      UPDATE promo_slides SET 
        title = ?, description = ?, image_path = ?, url = ?, 
        open_in_new_tab = ?, sort_order = ?, start_date = ?, end_date = ?, is_active = ?,
        updated_at = NOW_LOCAL()
      WHERE id = ?
    `).run(
      title,
      String(description || '').trim(),
      imagePath,
      url,
      parseSettingBool(open_in_new_tab) === true ? 1 : 0,
      sort_order,
      start_date,
      end_date,
      parseSettingBool(is_active) === true ? 1 : 0,
      slideId
    );
    
    // Cleanup old image file if new one was uploaded
    if (oldImagePath && oldImagePath !== imagePath) {
      const oldFilePath = promoImageFilePath(oldImagePath);
      try {
        if (oldFilePath && fs.existsSync(oldFilePath)) {
          fs.unlinkSync(oldFilePath);
          logger.info(`[PromoSlides] Deleted old image: ${oldFilePath}`);
        }
      } catch (err) {
        logger.warn(`[PromoSlides] Failed to delete old image: ${err.message}`);
        // Don't fail the request, just log warning
      }
    }
    
    req.session._msg = { type: 'success', text: 'Gambar promo berhasil diperbarui' };
  } catch (e) {
    removeUploadedFile(req); // gambar baru yatim dibersihkan, gambar lama utuh
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/promo-slides');
});

router.post('/promo-slides/:id/delete', requireAdminSession, requireSidebarMenuAccess('promo_slides'), (req, res) => {
  try {
    const slideId = Number(req.params.id);
    
    // Get slide data to retrieve image path for cleanup
    const slide = db.prepare('SELECT * FROM promo_slides WHERE id = ?').get(slideId);
    
    // Delete from database
    db.prepare('DELETE FROM promo_slides WHERE id = ?').run(slideId);
    
    // Cleanup image file
    if (slide && slide.image_path) {
      const filePath = promoImageFilePath(slide.image_path);
      try {
        if (filePath && fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          logger.info(`[PromoSlides] Deleted image: ${filePath}`);
        }
      } catch (err) {
        logger.warn(`[PromoSlides] Failed to delete image: ${err.message}`);
        // Don't fail the request, just log warning
      }
    }
    
    req.session._msg = { type: 'success', text: 'Gambar promo berhasil dihapus' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/promo-slides');
});

router.post('/routers', requireAdminSession, requireSidebarMenuAccess('routers'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    mikrotikService.createRouter(req.body);
    req.session._msg = { type: 'success', text: `Router "${req.body.name}" berhasil ditambahkan.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/routers');
});

router.post('/routers/:id/update', requireAdminSession, requireSidebarMenuAccess('routers'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    mikrotikService.updateRouter(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Router berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/routers');
});

router.post('/routers/:id/delete', requireAdminSession, requireSidebarMenuAccess('routers'), (req, res) => {
  try {
    mikrotikService.deleteRouter(req.params.id);
    req.session._msg = { type: 'success', text: 'Router berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/routers');
});

router.get('/api/routers/:id/test', requireAdmin, async (req, res) => {
  try {
    const conn = await mikrotikService.getConnection(req.params.id);
    if (conn && conn.api) {
      conn.api.close();
      return res.json({ success: true, message: 'Koneksi ke Router Berhasil!' });
    }
    throw new Error('Gagal terhubung ke router');
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

router.get('/api/routers/:id/details', requireAdmin, async (req, res) => {
  try {
    const routerId = req.params.id;
    const routerConfig = mikrotikService.getRouterById(routerId);
    if (!routerConfig) return res.status(404).json({ success: false, error: 'Router tidak ditemukan' });

    let liveData = {
      connected: false,
      identity: routerConfig.name || 'MikroTik',
      version: '-',
      boardName: '-',
      cpuLoad: null,
      resourceAvailable: false,
      freeMemory: 0,
      totalMemory: 0,
      freeHdd: 0,
      totalHdd: 0,
      uptime: '-',
      architecture: '-',
      cpuCount: 1,
      cpuFrequency: 0,
      // null = belum terbaca (router offline/gagal query), bukan 0 sesi.
      activePppoe: null,
      activeHotspot: null,
      customersCount: 0,
      error: null
    };

    // Pelanggan legacy router_id NULL/0 adalah pelanggan PPPoE lama:
    // hanya dihitung pada router berperan PPPoE (atau dual), bukan pada
    // router pertama menurut abjad yang bisa MikroTik Voucher.
    const role = routerRoleOf(routerId);
    liveData.role = role;
    liveData.roleLabel = routerRoleLabel(role, routerConfig.name);
    try {
      const countRes = (role === 'pppoe' || role === 'dual')
        ? db.prepare('SELECT COUNT(*) as total FROM customers WHERE router_id = ? OR router_id IS NULL OR router_id = 0').get(routerId)
        : db.prepare('SELECT COUNT(*) as total FROM customers WHERE router_id = ?').get(routerId);
      liveData.customersCount = countRes ? countRes.total : 0;
    } catch (e) {
      liveData.customersCount = 0;
    }

    try {
      const resource = await mikrotikService.getSystemResource(routerId);
      if (resource) {
        liveData.connected = true;
        liveData.resourceAvailable = true;
        const _cpu = Number(resource['cpu-load'] !== undefined ? resource['cpu-load'] : resource.cpuLoad);
        liveData.cpuLoad = (Number.isFinite(_cpu) && _cpu >= 0 && _cpu <= 100) ? Math.round(_cpu) : null;
        liveData.freeMemory = parseInt(resource['free-memory'] || resource.freeMemory || 0);
        liveData.totalMemory = parseInt(resource['total-memory'] || resource.totalMemory || 0);
        liveData.freeHdd = parseInt(resource['free-hdd-space'] || resource.freeHddSpace || 0);
        liveData.totalHdd = parseInt(resource['total-hdd-space'] || resource.totalHddSpace || 0);
        liveData.version = resource.version || '-';
        liveData.boardName = resource['board-name'] || resource.boardName || '-';
        liveData.uptime = resource.uptime || '-';
        liveData.architecture = resource['architecture-name'] || resource.architectureName || '-';
        liveData.cpuCount = resource['cpu-count'] || resource.cpuCount || 1;
        liveData.cpuFrequency = resource['cpu-frequency'] || resource.cpuFrequency || 0;
      }

      try {
        const identity = await mikrotikService.getSystemIdentity(routerId);
        if (identity) liveData.identity = identity;
      } catch (e) {}

      try {
        const activePpp = await mikrotikService.getPppoeActive(routerId);
        liveData.activePppoe = activePpp ? activePpp.length : 0;
        liveData.activePppoeList = Array.isArray(activePpp) ? activePpp.slice(0, 50).map(s => ({
          name: s.name || s['name'] || '-',
          address: s.address || s['address'] || '-',
          uptime: s.uptime || s['uptime'] || '-',
          callerId: s['caller-id'] || s.callerId || '-'
        })) : [];
      } catch (e) {
        liveData.activePppoe = null;
        liveData.activePppoeList = [];
      }

      try {
        const activeHs = await mikrotikService.getHotspotActive(routerId);
        liveData.activeHotspot = activeHs ? activeHs.length : 0;
        liveData.activeHotspotList = Array.isArray(activeHs) ? activeHs.slice(0, 50).map(h => ({
          user: h.user || h['user'] || '-',
          address: h.address || h['address'] || '-',
          mac: h['mac-address'] || h.mac || '-',
          uptime: h.uptime || h['uptime'] || '-'
        })) : [];
      } catch (e) {
        // Gagal membaca hotspot di router INI: jujur null, bukan 0.
        liveData.activeHotspot = null;
        liveData.activeHotspotList = [];
      }

    } catch (e) {
      liveData.connected = false;
      liveData.error = e.message;
    }

    // Password API router tidak pernah keluar lewat JSON detail.
    const { password: _pw, ...safeRouter } = routerConfig;
    res.json({
      success: true,
      router: { ...safeRouter, role: liveData.role, roleLabel: liveData.roleLabel },
      live: liveData
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/api/routers/:id/setup-firewall', requireAdmin, async (req, res) => {
  try {
    const result = await mikrotikService.setupIsolirFirewall(req.params.id);
    res.json(result);
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

// Skrip firewall/dstnat MikroTik siap paste: Admin utama saja
// (audit28). requireAdmin menerima kasir, jadi restrictToAdmin
// wajib menyertai; guard kasir terpusat juga menjangkau rute ini.
router.get('/api/isolir-portal-script', requireAdmin, restrictToAdmin, async (req, res) => {
  try {
    const data = await mikrotikService.generateIsolirPortalScript();
    res.json({ success: true, ...data });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.get('/api/mikrotik/profiles/:routerId', requireAdmin, async (req, res) => {
  try {
    const profiles = await mikrotikService.getPppoeProfiles(req.params.routerId);
    res.json(profiles);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Bentuk lama /users/:routerId disamakan persis endpoint utama:
// onlyUnused/excludeCustomerId, pelanggan legacy router PPPoE,
// dan penyaringan password non-admin yang sama.
router.get('/api/mikrotik/users/:routerId', requireAdmin, async (req, res) => {
  return handleMikrotikPppoeUsers(req, res, req.params.routerId);
});
// ─── ATTENDANCE MANAGEMENT ───────────────────────────────────────────────────

// Attendance dashboard
router.get('/attendance', requireAdminSession, requireSidebarMenuAccess('attendance'), (req, res) => {
  try {
    const _rawDate = String(req.query.date || '');
    const _d = /^\d{4}-\d{2}-\d{2}$/.test(_rawDate) ? new Date(_rawDate + 'T00:00:00Z') : null;
    const date = (_d && !isNaN(_d.getTime()) && _d.toISOString().slice(0, 10) === _rawDate)
      ? _rawDate : getNowLocal().split(' ')[0];
    const attendances = annotateAttendancePhotos(attendanceSvc.getAttendanceByDate(date));
    const stats = attendanceSvc.getAttendanceStats(date);
    const lateCheckIns = annotateAttendancePhotos(attendanceSvc.getLateCheckIns(date));
    const notCheckedOut = annotateAttendancePhotos(attendanceSvc.getNotCheckedOut(date));
    
    res.render('admin/attendance', {
      title: 'Absensi Karyawan',
      company: company(),
      activePage: 'attendance',
      session: req.session,
      attendances,
      stats,
      lateCheckIns,
      notCheckedOut,
      selectedDate: date,
      msg: flashMsg(req),
      t: (key, defaultVal) => defaultVal || key
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat data absensi: ' + e.message };
    res.redirect('/admin');
  }
});

// Get attendance by date range (API)
router.get('/api/attendance/range', requireAdminSession, (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    if (!startDate || !endDate) {
      return res.json({ success: false, message: 'Start date dan end date wajib diisi' });
    }
    
    const attendances = annotateAttendancePhotos(attendanceSvc.getAttendanceByDateRange(startDate, endDate));
    res.json({ success: true, data: attendances });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Get employee attendance history
router.get('/api/attendance/employee/:type/:id', requireAdminSession, (req, res) => {
  try {
    const { type, id } = req.params;
    const limit = req.query.limit ? parseInt(req.query.limit) : 30;
    const history = annotateAttendancePhotos(attendanceSvc.getAttendanceHistory(type, parseInt(id), limit));
    res.json({ success: true, data: history });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Get monthly summary
router.get('/api/attendance/summary/:type/:id/:year/:month', requireAdminSession, (req, res) => {
  try {
    const { type, id, year, month } = req.params;
    const summary = attendanceSvc.getMonthlyAttendanceSummary(
      type, 
      parseInt(id), 
      parseInt(year), 
      parseInt(month)
    );
    res.json({ success: true, data: summary });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Update attendance (admin correction)
router.post('/attendance/:id/update', requireAdminSession, express.json(), (req, res) => {
  try {
    const { id } = req.params;
    const { check_in_time, check_in_note, check_out_time, check_out_note } = req.body || {};
    // Audit36 #1: validasi+status/durasi sinkron di service;
    // ID tidak ada 404, pulang<masuk 400, bukan sukses palsu.
    const result = attendanceSvc.updateAttendance(parseInt(id, 10), {
      check_in_time,
      check_in_note: check_in_note || '',
      check_out_time: check_out_time || null,
      check_out_note: check_out_note || ''
    });
    auditSvc.log('admin', req.session.username || 'admin', 'update_attendance', `Updated attendance #${id}`);
    res.json({ success: true, message: 'Absensi berhasil diperbarui',
      data: result.attendance || null });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false,
      message: e.statusCode ? e.message : 'Gagal update absensi: ' + e.message });
  }
});

// Delete attendance
router.post('/attendance/:id/delete', requireAdminSession, (req, res) => {
  try {
    const { id } = req.params;
    attendanceSvc.deleteAttendance(id); // Audit41 #11: ID persis, 404 bila tidak ada
    auditSvc.log('admin', req.session.username || 'admin', 'delete_attendance', `Deleted attendance #${id}`);
    req.session._msg = { type: 'success', text: 'Absensi berhasil dihapus' };
    res.redirect('/admin/attendance');
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus absensi: ' + e.message };
    res.redirect('/admin/attendance');
  }
});

// Export attendance to Excel
router.get('/attendance/export', requireAdminSession, (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    if (!startDate || !endDate) {
      req.session._msg = { type: 'error', text: 'Tanggal mulai dan akhir wajib diisi' };
      return res.redirect('/admin/attendance');
    }
    
    const attendances = attendanceSvc.getAttendanceByDateRange(startDate, endDate);
    
    // Prepare data for Excel
    const data = attendances.map(a => ({
      'ID': a.id,
      'Tipe Karyawan': a.employee_type,
      'Nama': a.employee_name,
      'Check In': a.check_in_time,
      'Lokasi Check In': a.check_in_lat && a.check_in_lng ? `${a.check_in_lat}, ${a.check_in_lng}` : '-',
      'Catatan Check In': a.check_in_note || '-',
      'Foto Check In': a.check_in_photo || '-',
      'Check Out': a.check_out_time || '-',
      'Lokasi Check Out': a.check_out_lat && a.check_out_lng ? `${a.check_out_lat}, ${a.check_out_lng}` : '-',
      'Catatan Check Out': a.check_out_note || '-',
      'Foto Check Out': a.check_out_photo || '-',
      'Durasi (menit)': a.work_duration_minutes || 0,
      'Status': a.status
    }));
    
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Absensi');
    
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    
    res.setHeader('Content-Disposition', `attachment; filename=absensi_${startDate}_${endDate}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal export: ' + e.message };
    res.redirect('/admin/attendance');
  }
});


// ─── PAYROLL / GAJI KARYAWAN ───────────────────────────────────────────────

router.get('/payroll', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  const now = new Date();
  // Audit42 #12: periode query tidak sah kembali ke bulan ini,
  // bukan halaman error / periode mustahil.
  let month = now.getMonth() + 1;
  let year = now.getFullYear();
  try {
    ({ month, year } = payrollSvc.validatePayrollPeriod(
      req.query.month === undefined ? month : req.query.month,
      req.query.year === undefined ? year : req.query.year));
  } catch (_) { /* tetap bulan/tahun berjalan */ }

  const employees = payrollSvc.getAllEmployees();
  const slips = payrollSvc.getSlipsByPeriod(month, year);
  const summary = payrollSvc.getPayrollSummary(month, year);

  res.render('admin/payroll', {
    title: 'Gaji Karyawan',
    company: company(),
    employees,
    slips,
    summary,
    selectedMonth: month,
    selectedYear: year,
    msg: req.session._msg || null
  });
  req.session._msg = null;
});

router.post('/payroll/settings', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.upsertPayrollSetting(req.body);
    req.session._msg = { type: 'success', text: 'Pengaturan gaji berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/payroll');
});

router.post('/payroll/generate', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  let month; let year; let result;
  try {
    ({ month, year } = payrollSvc.validatePayrollPeriod(
      req.body.month, req.body.year));
    result = payrollSvc.generateAllSlips(month, year);
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
    return res.redirect('/admin/payroll');
  }
  req.session._msg = { 
    type: 'success', 
    text: `Generate selesai: ${result.generated} berhasil, ${result.skipped} dilewati, ${result.errors.length} error.` 
  };
  res.redirect(`/admin/payroll?month=${month}&year=${year}`);
});

router.post('/payroll/slip/:id/deduction', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), express.json(), (req, res) => {
  try {
    const { other_deduction, other_deduction_note } = req.body;
    payrollSvc.updateSlipDeductions(req.params.id, other_deduction, other_deduction_note);
    res.json({ success: true, message: 'Potongan diperbarui' });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

router.post('/payroll/slip/:id/approve', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.approveSlip(req.params.id);
    req.session._msg = { type: 'success', text: 'Slip berhasil di-approve.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/payroll/slip/:id/paid', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.markSlipPaid(req.params.id);
    req.session._msg = { type: 'success', text: 'Slip ditandai lunas (paid).' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/payroll/slip/:id/delete', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.deleteSlip(req.params.id);
    req.session._msg = { type: 'success', text: 'Slip berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/payroll/bulk-approve', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.bulkApprove(req.body.month, req.body.year);
    req.session._msg = { type: 'success', text: 'Semua slip draft berhasil di-approve.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/payroll/bulk-paid', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.bulkMarkPaid(req.body.month, req.body.year);
    req.session._msg = { type: 'success', text: 'Semua slip approved ditandai lunas.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/payroll/delete-drafts', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.deleteSlipsByPeriod(req.body.month, req.body.year);
    req.session._msg = { type: 'success', text: 'Semua slip draft dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.post('/payroll/slip/:id/update', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    payrollSvc.updateSlip(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Rincian slip gaji berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui slip: ' + e.message };
  }
  res.redirect(safeBackRedirect(req, '/admin'));
});

router.get('/payroll/slip/:id/json', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    const slip = payrollSvc.getSlipById(req.params.id);
    if (!slip) return res.status(404).json({ success: false, message: 'Slip tidak ditemukan' });
    res.json({ success: true, slip });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/payroll/slip/:id/print', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  const slip = payrollSvc.getSlipById(req.params.id);
  if (!slip) return res.status(404).send('Slip tidak ditemukan');
  
  res.render('admin/print_payslip', {
    company: company(),
    slip,
    getNowLocal,
    formatDateLocal
  });
});

router.post('/payroll/slip/:id/send-wa', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), async (req, res) => {
  try {
    const slip = payrollSvc.getSlipById(req.params.id);
    if (!slip) throw new Error('Slip tidak ditemukan');
    
    const phone = payrollSvc.getEmployeePhone(slip.employee_type, slip.employee_id);
    if (!phone) throw new Error('Nomor HP karyawan tidak diset');

    const { getSettingsWithCache } = require('../config/settingsManager');
    const settings = getSettingsWithCache();
    if (!require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) throw new Error('WhatsApp bot tidak aktif di pengaturan');

    const waSvc = require('../services/whatsappService');
    const monthNames = ['','Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
    
    const msg = `🧾 *SLIP GAJI KARYAWAN*\n\n` +
      `👤 *Nama:* ${slip.employee_name}\n` +
      `📅 *Periode:* ${moneyPolicy.periodLabel(slip.period_month, slip.period_year)}\n` +
      `🏢 *Status:* ${slip.status.toUpperCase()}\n\n` +
      `*PENDAPATAN:*\n` +
      `- Gaji Pokok: Rp ${slip.base_salary.toLocaleString('id-ID')}\n` +
      (slip.transport_allowance ? `- Tunj. Transport: Rp ${slip.transport_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.meal_allowance ? `- Tunj. Makan: Rp ${slip.meal_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.phone_allowance ? `- Tunj. Pulsa: Rp ${slip.phone_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.other_allowance ? `- Tunj. Lain: Rp ${slip.other_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.ticket_bonus ? `- Bonus Tiket: +Rp ${slip.ticket_bonus.toLocaleString('id-ID')}\n` : '') +
      (slip.collection_commission ? `- Komisi Tagihan: +Rp ${slip.collection_commission.toLocaleString('id-ID')}\n` : '') +
      (slip.overtime_bonus ? `- Lembur: +Rp ${slip.overtime_bonus.toLocaleString('id-ID')}\n` : '') +
      `*Total Pendapatan: Rp ${slip.gross_salary.toLocaleString('id-ID')}*\n\n` +
      `*POTONGAN:*\n` +
      (slip.absence_deduction ? `- Potongan Absen: -Rp ${slip.absence_deduction.toLocaleString('id-ID')}\n` : '') +
      (slip.late_deduction ? `- Potongan Terlambat: -Rp ${slip.late_deduction.toLocaleString('id-ID')}\n` : '') +
      (slip.other_deduction ? `- Potongan Lain: -Rp ${slip.other_deduction.toLocaleString('id-ID')}\n` : '') +
      `*Total Potongan: Rp ${slip.total_deductions.toLocaleString('id-ID')}*\n\n` +
      `💰 *GAJI BERSIH: Rp ${slip.net_salary.toLocaleString('id-ID')}*\n\n` +
      `Terima kasih atas kerja keras Anda! 🙏`;

    const ok = await waSvc.sendWhatsAppMessage(phone, msg, { category: 'manual', dedupeKey: 'payroll-slip:' + slip.id });
    if (!ok || ok.sent !== true) throw new Error('Gagal mengirim WhatsApp. Periksa gateway WhatsApp.');
    res.json({ success: true, message: 'Terkirim' });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

router.use('/acs', acsPortal);

// Mount Finance Portal
router.use('/finance', require('./financePortal'));
// ─── ONU PROVISION ─────────────────────────────────────────────────────────
const onuProvisionSvc = require('../services/onuProvisionService');

function getEffectiveOltConfig() {
  let oltConfig = {
    vendor: getSetting('olt_vendor', ''),
    host: getSetting('olt_host', ''),
    port: getSetting('olt_port', 22),
    username: getSetting('olt_username', ''),
    password: getSetting('olt_password', '')
  };
  
  if (!oltConfig.host) {
    try {
      const activeOlt = db.prepare('SELECT * FROM olts WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
      if (activeOlt) {
        const brandUpper = (activeOlt.brand || 'zte').toUpperCase();
        let vendor = 'ZTE';
        if (brandUpper.includes('HUAWEI')) vendor = 'Huawei';
        else if (brandUpper.includes('FIBERHOME')) vendor = 'Fiberhome';
        else if (brandUpper.includes('VSOL')) vendor = 'VSOL';
        else if (brandUpper.includes('CDATA')) vendor = 'CData';
        else if (brandUpper.includes('HSGQ')) vendor = 'HSGQ';
        else if (brandUpper.includes('HIOSO')) vendor = 'Hioso';

        oltConfig = {
          vendor,
          host: activeOlt.host || '',
          // Halaman ini konek via SSH: port bawaan 22. telnet_port OLT
          // (biasanya 23) BUKAN port SSH, jangan dipakai di sini.
          port: 22,
          username: activeOlt.web_user || 'admin',
          password: activeOlt.web_password || ''
        };
      }
    } catch (e) {
      logger.error('Error fetching fallback OLT from database:', e);
    }
  }
  return oltConfig;
}

router.get('/onu-provision', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), (req, res) => {
  const effective = getEffectiveOltConfig();
  // Password OLT tampil PENUH khusus admin (halaman ini
  // restrictToAdmin, Imam 2026-12-23); form dikosongkan tetap
  // berarti password tersimpan tidak diubah.
  const oltConfig = { ...effective, hasPassword: !!effective.password };
  
  res.render('admin/onu_provision', {
    title: 'ONU Provision',
    company: company(),
    activePage: 'onu_provision',
    msg: flashMsg(req),
    oltConfig,
    lang: req.session?.lang || 'id'
  });
});

router.post('/onu-provision/configure-olt', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { vendor, host, port, username, action } = req.body;
    const submittedPassword = String(req.body.password || '').trim();
    const password = (!submittedPassword || submittedPassword === '••••••')
      ? getEffectiveOltConfig().password
      : submittedPassword;
    if (!password) throw new Error('Password OLT wajib diisi (belum ada password tersimpan)');
    
    if (action === 'test') {
      // Test connection
      const oltConfig = { vendor, host, port: parseInt(port), username, password };
      
      try {
        const conn = await onuProvisionSvc.connectSSH(oltConfig);
        conn.end();
        req.session._msg = { type: 'success', text: `Koneksi ke OLT ${vendor} berhasil!` };
      } catch (error) {
        req.session._msg = { type: 'error', text: `Gagal koneksi: ${error.message}` };
      }
    } else if (action === 'save') {
      // Save configuration
      const currentSettings = getSettings();
      const success = saveSettings({
        ...currentSettings,
        olt_vendor: vendor,
        olt_host: host,
        olt_port: parseInt(port),
        olt_username: username,
        olt_password: password
      });
      
      if (success) {
        try {
          const existingOlt = db.prepare('SELECT id FROM olts WHERE host = ? LIMIT 1').get(host);
          if (existingOlt) {
            db.prepare('UPDATE olts SET brand = ?, web_user = ?, web_password = ?, is_active = 1 WHERE id = ?')
              .run(vendor.toLowerCase(), username, password, existingOlt.id);
          } else {
            db.prepare('INSERT INTO olts (name, host, brand, snmp_community, snmp_port, is_active, web_user, web_password) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
              .run(`OLT ${vendor}`, host, vendor.toLowerCase(), 'public', 161, username, password);
          }
        } catch (e) {
          logger.error('Error syncing OLT table:', e);
        }
        oltSvc.invalidateOltStats();
        req.session._msg = { type: 'success', text: 'Konfigurasi OLT berhasil disimpan.' };
      } else {
        req.session._msg = { type: 'error', text: 'Gagal menyimpan konfigurasi OLT.' };
      }
    }
  } catch (error) {
    req.session._msg = { type: 'error', text: 'Error: ' + error.message };
  }
  
  res.redirect('/admin/onu-provision');
});

router.post('/onu-provision/scan-unconfigured', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.json(), async (req, res) => {
  try {
    const oltConfig = getEffectiveOltConfig();
    
    if (!oltConfig.host) {
      return res.json({ success: false, error: 'OLT belum dikonfigurasi' });
    }
    
    let onus = [];
    
    if (oltConfig.vendor === 'ZTE') {
      const { pon } = req.body;
      if (!pon) {
        return res.json({ success: false, error: 'PON interface harus diisi' });
      }
      onus = await onuProvisionSvc.zteGetUnconfiguredONUs(oltConfig, pon);
    } else if (oltConfig.vendor === 'Huawei') {
      const { frame, slot, pon } = req.body;
      onus = await onuProvisionSvc.huaweiGetUnconfiguredONUs(oltConfig, frame, slot, pon);
    } else if (oltConfig.vendor === 'HSGQ' || oltConfig.vendor === 'Hioso') {
      const { pon } = req.body;
      if (!pon) {
        return res.json({ success: false, error: 'PON interface harus diisi' });
      }
      onus = await onuProvisionSvc.hsgqGetUnconfiguredONUs(oltConfig, pon);
    } else {
      return res.json({ success: false, error: 'Vendor OLT tidak didukung untuk scanning otomatis' });
    }
    
    res.json({ success: true, onus });
  } catch (error) {
    logger.error('Scan unconfigured ONUs error:', error);
    res.json({ success: false, error: error.message });
  }
});

router.post('/onu-provision/scan-configured', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.json(), async (req, res) => {
  try {
    let host = getSetting('olt_host', '');
    let olt = null;
    
    if (host) {
      olt = db.prepare('SELECT * FROM olts WHERE host = ? LIMIT 1').get(host);
    }
    
    if (!olt) {
      olt = db.prepare('SELECT * FROM olts WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    }
    
    if (!olt) {
      return res.json({ 
        success: false, 
        error: 'OLT belum didaftarkan di sistem. Silakan simpan konfigurasi OLT atau daftarkan di halaman "Manajemen OLT".' 
      });
    }
    
    const oltSvc = require('../services/oltService');
    const stats = await oltSvc.getOltStats(olt.id, true);
    
    res.json({ success: true, onus: stats.onus || [], oltId: olt.id });
  } catch (error) {
    logger.error('Scan configured ONUs error:', error);
    res.json({ success: false, error: error.message });
  }
});

router.post('/onu-provision/provision', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const oltConfig = getEffectiveOltConfig();
    
    if (!oltConfig.host) {
      throw new Error('OLT belum dikonfigurasi');
    }
    
    const { vendor, createMikrotikPPPoE, mikrotikPppoeUsername, mikrotikPppoePassword, mikrotikProfile } = req.body;
    let result;
    let messages = [];
    
    // Check if need to create MikroTik PPPoE
    if (createMikrotikPPPoE === 'on' && mikrotikPppoeUsername && mikrotikPppoePassword) {
      // Validate PPPoE username not already in use
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const existingCustomer = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? LIMIT 1').get(routerId, mikrotikPppoeUsername);
      
      if (existingCustomer) {
        throw new Error(`PPPoE Username "${mikrotikPppoeUsername}" sudah digunakan oleh pelanggan: ${existingCustomer.name}`);
      }
      
      // Use full provision with MikroTik integration
      const mikrotikConfig = {
        host: getSetting('mikrotik_host', ''),
        user: getSetting('mikrotik_user', ''),
        password: getSetting('mikrotik_password', ''),
        port: getSetting('mikrotik_port', 8728)
      };
      
      if (mikrotikConfig.host) {
        // Prepare params for full provision
        const provisionParams = {
          ...req.body,
          pppoeUsername: mikrotikPppoeUsername,
          pppoePassword: mikrotikPppoePassword,
          bandwidth: mikrotikProfile || req.body.bandwidth
        };
        
        result = await onuProvisionSvc.fullProvision(oltConfig, mikrotikConfig, provisionParams);
        
        if (result.results.onu) {
          messages.push(`✅ ONU ${req.body.name} berhasil di-provision`);
        }
        if (result.results.pppoe) {
          messages.push(`✅ PPPoE ${mikrotikPppoeUsername} berhasil dibuat di MikroTik`);
        }
        if (result.results.errors && result.results.errors.length > 0) {
          messages.push(`⚠️ ${result.results.errors.join(', ')}`);
        }
      } else {
        throw new Error('MikroTik belum dikonfigurasi di settings');
      }
    } else {
      // Standard provision (ONU only)
      if (vendor === 'ZTE') {
        result = await onuProvisionSvc.zteProvisionONU(oltConfig, req.body);
      } else if (vendor === 'Huawei') {
        result = await onuProvisionSvc.huaweiProvisionONU(oltConfig, req.body);
      } else if (vendor === 'Fiberhome') {
        result = await onuProvisionSvc.fiberhomeProvisionONU(oltConfig, req.body);
      } else if (vendor === 'VSOL') {
        result = await onuProvisionSvc.vsolProvisionONU(oltConfig, req.body);
      } else if (vendor === 'CData') {
        result = await onuProvisionSvc.cdataProvisionONU(oltConfig, req.body);
      } else if (vendor === 'HSGQ') {
        result = await onuProvisionSvc.hsgqProvisionONU(oltConfig, req.body);
      } else if (vendor === 'Hioso') {
        result = await onuProvisionSvc.hiosoProvisionONU(oltConfig, req.body);
      } else {
        throw new Error('Vendor tidak didukung');
      }
      
      messages.push(`✅ ONU ${req.body.name} berhasil di-provision`);
    }
    
    if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
      auditSvc.logAuditTrail({
        action: 'CREATE',
        entity_type: 'onu_provision',
        entity_id: req.body.sn,
        actor_type: 'admin',
        actor_id: String(req.session?.adminUser || ''),
        actor_name: req.session?.adminUser || 'Admin',
        details: {
          vendor,
          params: req.body,
          mikrotikIntegration: createMikrotikPPPoE === 'on'
        },
        ip_address: req.ip,
        user_agent: req.get('user-agent')
      });
    }
    
    oltSvc.invalidateOltStats();
    req.session._msg = { type: 'success', text: messages.join(' | ') };
  } catch (error) {
    logger.error('Provision ONU error:', error);
    req.session._msg = { type: 'error', text: 'Gagal provision ONU: ' + error.message };
  }
  
  res.redirect('/admin/onu-provision');
});

router.post('/onu-provision/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.json(), async (req, res) => {
  try {
    const oltConfig = getEffectiveOltConfig();
    
    const { vendor, params } = req.body;
    const result = await onuProvisionSvc.deleteONU(oltConfig, vendor, params);
    
    if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
      auditSvc.logAuditTrail({
        action: 'DELETE',
        entity_type: 'onu_provision',
        entity_id: params.sn || 'unknown',
        actor_type: 'admin',
        actor_id: String(req.session?.adminUser || ''),
        actor_name: req.session?.adminUser || 'Admin',
        details: { vendor, params },
        ip_address: req.ip,
        user_agent: req.get('user-agent')
      });
    }
    
    oltSvc.invalidateOltStats();
    res.json({ success: true, message: result.message });
  } catch (error) {
    logger.error('Delete ONU error:', error);
    res.json({ success: false, error: error.message });
  }
});

// --- RADIUS SERVER MANAGEMENT ---
const radiusSvc = require('../services/radiusServerService');

router.get('/radius-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const radiusStatus = { ...radiusSvc.getStatus() }; // halaman admin saja: secret tampil penuh, kosong saat simpan = tetap
    const onlineSessions = radiusSvc.getOnlineSessions();
    const acctLogs = radiusSvc.getAccountingLogs(100);
    const nasList = db.prepare(`SELECT id, nasname, shortname, secret, description, is_active, created_at, updated_at FROM radius_nas ORDER BY id DESC`).all() || [];

    const todayStats = db.prepare(`
      SELECT 
        COUNT(1) as total_events,
        COALESCE(SUM(input_octets + output_octets), 0) as total_bytes
      FROM radius_accounting
      WHERE DATE(created_at) = DATE('now', 'localtime')
    `).get() || { total_events: 0, total_bytes: 0 };

    const todayTrafficMB = (todayStats.total_bytes / (1024 * 1024)).toFixed(1);
    const todayEvents = todayStats.total_events;

    const msg = req.session._msg || null;
    req.session._msg = null;

    let detectedServerIp = ''; // kosong = belum terdeteksi, admin isi sendiri (jangan karang IP)
    try {
      const ifaces = os.networkInterfaces();
      for (const ifaceName in ifaces) {
        for (const alias of ifaces[ifaceName]) {
          if (alias.family === 'IPv4' && !alias.internal && alias.address !== '127.0.0.1') {
            detectedServerIp = alias.address;
            break;
          }
        }
        if (detectedServerIp) break;
      }
    } catch (e) {}

    res.render('admin/radius-settings', {
      title: 'Pengaturan RADIUS',
      company: company(),
      activePage: 'radius_settings',
      session: req.session,
      radiusStatus,
      onlineSessions,
      acctLogs,
      nasList,
      todayTrafficMB,
      todayEvents,
      serverIp: detectedServerIp,
      msg
    });
  } catch (error) {
    logger.error('Error rendering RADIUS settings page:', error);
    res.status(500).send('Internal Server Error: ' + error.message);
  }
});

router.post('/radius-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const {
      radius_enabled,
      radius_secret,
      radius_auth_port,
      radius_acct_port,
      radius_isolir_action,
      radius_isolir_pool,
      radius_isolir_rate_limit,
      radius_isolir_ip_pool_enabled,
      radius_isolir_ip_pool_start,
      radius_isolir_ip_pool_end,
      radius_limit_simultaneous,
      radius_default_rate_limit,
      radius_ip_pool_enabled,
      radius_ip_pool_start,
      radius_ip_pool_end,
      radius_framed_pool
    } = req.body;

    // Audit34 S23: secret RADIUS konfirmasi setara walau belum dipakai.
    if (String(radius_secret || '').trim() &&
        String(radius_secret).trim() !== String(getSetting('radius_secret', '') || '') &&
        !['1', 'true', 'on', 'yes'].includes(String(req.body.confirm_money_settings || '').trim().toLowerCase()))
      throw new Error('Perubahan secret RADIUS wajib konfirmasi pengaturan pembayaran. Pengaturan lama tidak diubah.');
    saveSettings({
      radius_enabled: radius_enabled === '1' ? '1' : '0',
      ...(String(radius_secret || '').trim() ? { radius_secret: String(radius_secret).trim() } : {}), // kosong = secret tersimpan tetap
      radius_auth_port: String(radius_auth_port || '1812').trim(),
      radius_acct_port: String(radius_acct_port || '1813').trim(),
      radius_isolir_action: String(radius_isolir_action || 'pool').trim(),
      radius_isolir_pool: String(radius_isolir_pool || 'isolir').trim(),
      radius_isolir_rate_limit: String(radius_isolir_rate_limit || '512k/512k').trim(),
      radius_isolir_ip_pool_enabled: radius_isolir_ip_pool_enabled === '1' ? '1' : '0',
      radius_isolir_ip_pool_start: String(radius_isolir_ip_pool_start || '10.10.99.2').trim(),
      radius_isolir_ip_pool_end: String(radius_isolir_ip_pool_end || '10.10.99.254').trim(),
      radius_limit_simultaneous: radius_limit_simultaneous === '1' ? '1' : '0',
      radius_default_rate_limit: String(radius_default_rate_limit || '5M/10M').trim(),
      radius_ip_pool_enabled: radius_ip_pool_enabled === '1' ? '1' : '0',
      radius_ip_pool_start: String(radius_ip_pool_start || '10.10.10.2').trim(),
      radius_ip_pool_end: String(radius_ip_pool_end || '10.10.10.254').trim(),
      radius_framed_pool: String(radius_framed_pool || 'pool-pppoe').trim()
    });

    // Kontrol background service UDP RADIUS
    radiusSvc.stop();
    if (radius_enabled === '1') {
      radiusSvc.start();
    }

    req.session._msg = { type: 'success', text: 'Pengaturan RADIUS Server berhasil diperbarui.' };
  } catch (error) {
    logger.error('Error saving RADIUS settings:', error);
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan pengaturan: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/disconnect', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { username, session_id, nas_ip } = req.body;
    if (!username) throw new Error('Username tidak boleh kosong');

    await radiusSvc.disconnectSession(username, session_id, nas_ip);
    req.session._msg = { type: 'success', text: `Sesi aktif RADIUS untuk user "${username}" berhasil diputus.` };
  } catch (e) {
    logger.error('Error disconnecting RADIUS session:', e);
    req.session._msg = { type: 'danger', text: 'Gagal memutus sesi RADIUS: ' + e.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/clear-stale', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const result = db.prepare(`
      UPDATE radius_accounting
      SET status_type = 2, terminate_cause = 10, updated_at = NOW_LOCAL()
      WHERE status_type IN (1, 3) AND updated_at < datetime('now', 'localtime', '-2 hours')
    `).run();
    req.session._msg = { type: 'success', text: `Berhasil membersihkan ${result.changes} sesi kadaluarsa / ghost.` };
  } catch (e) {
    logger.error('Error clearing stale RADIUS sessions:', e);
    req.session._msg = { type: 'danger', text: 'Gagal membersihkan sesi: ' + e.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/restart', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    radiusSvc.stop();
    await new Promise(r => setTimeout(r, 500));
    radiusSvc.start();
    req.session._msg = { type: 'success', text: 'Layanan RADIUS Server (UDP Port 1812/1813) berhasil direstart.' };
  } catch (e) {
    logger.error('Error restarting RADIUS service:', e);
    req.session._msg = { type: 'danger', text: 'Gagal merestart layanan RADIUS: ' + e.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/add', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { nasname, shortname, secret, description } = req.body;
    if (!nasname || !secret) {
      throw new Error('IP NAS & Shared Secret wajib diisi.');
    }

    db.prepare(`
      INSERT INTO radius_nas (nasname, shortname, secret, description, is_active)
      VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(nasname) DO UPDATE SET
        shortname = excluded.shortname,
        secret = excluded.secret,
        description = excluded.description,
        is_active = 1
    `).run(
      String(nasname).trim(),
      String(shortname || '').trim(),
      String(secret).trim(),
      String(description || '').trim()
    );

    req.session._msg = { type: 'success', text: `NAS ${nasname} berhasil ditambahkan.` };
  } catch (error) {
    logger.error('Error adding NAS:', error);
    req.session._msg = { type: 'danger', text: 'Gagal menambah NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/edit', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { id, nasname, shortname, secret, description, is_active } = req.body;
    if (!id || !nasname) {
      throw new Error('ID & IP NAS wajib diisi.');
    }
    // Secret tidak ditanam di halaman edit: kosong = secret tersimpan tetap.
    const existingNas = db.prepare('SELECT secret FROM radius_nas WHERE id = ?').get(id);
    const effectiveSecret = String(secret || '').trim() || (existingNas && existingNas.secret) || '';
    if (!effectiveSecret) throw new Error('Shared Secret wajib diisi (belum ada secret tersimpan).');

    db.prepare(`
      UPDATE radius_nas
      SET nasname = ?, shortname = ?, secret = ?, description = ?, is_active = ?, updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(
      String(nasname).trim(),
      String(shortname || '').trim(),
      effectiveSecret,
      String(description || '').trim(),
      is_active === '1' || is_active === 1 ? 1 : 0,
      id
    );

    req.session._msg = { type: 'success', text: `Data NAS ${nasname} berhasil diperbarui.` };
  } catch (error) {
    logger.error('Error updating NAS:', error);
    req.session._msg = { type: 'danger', text: 'Gagal memperbarui NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/toggle', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { id } = req.body;
    const nas = db.prepare(`SELECT id, nasname, is_active FROM radius_nas WHERE id = ?`).get(id);
    if (nas) {
      const newStatus = nas.is_active ? 0 : 1;
      db.prepare(`UPDATE radius_nas SET is_active = ?, updated_at = (NOW_LOCAL()) WHERE id = ?`).run(newStatus, id);
      req.session._msg = { type: 'success', text: `Status NAS ${nas.nasname} diubah menjadi ${newStatus ? 'Aktif' : 'Non-Aktif'}.` };
    }
  } catch (error) {
    logger.error('Error toggling NAS status:', error);
    req.session._msg = { type: 'danger', text: 'Gagal mengubah status NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { id } = req.body;
    db.prepare(`DELETE FROM radius_nas WHERE id = ?`).run(id);
    req.session._msg = { type: 'success', text: 'NAS Client berhasil dihapus.' };
  } catch (error) {
    logger.error('Error deleting NAS:', error);
    req.session._msg = { type: 'danger', text: 'Gagal menghapus NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router._csvCell = csvCell;
router.resumeCreatingVoucherBatches = resumeCreatingVoucherBatches;
router._cashierAdminOnlyGuard = cashierAdminOnlyGuard;
router._CASHIER_ADMIN_ONLY = CASHIER_ADMIN_ONLY;
module.exports = router;
