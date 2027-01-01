const express = require('express');
const router = express.Router();
const techSvc = require('../services/techService');
const customerSvc = require('../services/customerService');
const odpSvc = require('../services/odpService');
const topologySvc = require('../services/topologyService');
const securityWatchdog = require('../services/securityWatchdogService');
const { getSetting, getNowLocal, getCurrentDateInTimezone, getNowLocalISO, formatDateLocal, getSettings, formatTimeLocal, parseDateInTimezone } = require('../config/settingsManager');
const mikrotikService = require('../services/mikrotikService');
const db = require('../config/database');
const oltSvc = require('../services/oltService');
const attendanceSvc = require('../services/attendanceService');
const adminNotify = require('../services/adminNotifyService');
const techWaNotify = require('../services/techWaNotifyService');
const techStockReports = require('../services/techStockReportService');
const techStockHoldings = require('../services/techStockHoldingService');
const sopChecklist = require('../utils/techSopChecklist');
const attendanceSelfie = require('../utils/attendanceSelfie');
const techMapPrivacy = require('../utils/techMapPrivacy');
const techInstallGuard = require('../utils/techInstallGuard');
const techAudit32 = require('../utils/techAudit32Guard');
const { safeBackRedirect } = require('../utils/safeRedirect');
const crypto = require('crypto');
const inventorySvc = require('../services/inventoryService');
const gudangV194 = require('../services/gudangV194Service');
const gudangPolicy = require('../utils/gudangV194Policy');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { uploadAttendance, verifyAttendanceImageFile, removeAttendanceFile, annotateAttendancePhotos } = require('../middleware/attendanceUpload');
const { validateAttendanceGps, formatAttendanceDuration } = require('../utils/attendanceRules');
const { logoutRoles, preservedRoleData, stampSessionCredential,
  revokeStaleSessionRoles } = require('../utils/roleSession');
const genieacsApi = require('../config/genieacs');
const { isLocalAcsUrl } = require('../utils/acsSources');
const rawAxios = require('axios');

// URL "local/..." hanya proxy ACS bawaan bila use_builtin_acs
// aktif; bawaan mati ditolak jujur (audit putaran 21).
function builtinLocalInstance(url) {
  const u = String(url || '');
  if (!(u === 'local' || u.startsWith('local/'))) return null;
  if (!genieacsApi.isBuiltinAcsEnabled()) {
    throw new Error('ACS bawaan nonaktif; server local tidak dipakai. Gunakan ACS eksternal.');
  }
  return { instance: genieacsApi.createAxiosInstance({ id: 'builtin', url: 'local' }), path: u.replace(/^local/, '') || '/' };
}
const axios = {
  get: async (url, config = {}) => {
    const local = builtinLocalInstance(url);
    if (local) return local.instance.get(local.path, config);
    return rawAxios.get(url, config);
  },
  post: async (url, data, config = {}) => {
    const local = builtinLocalInstance(url);
    if (local) return local.instance.post(local.path, data, config);
    return rawAxios.post(url, data, config);
  },
  delete: async (url, config = {}) => {
    const local = builtinLocalInstance(url);
    if (local) return local.instance.delete(local.path, config);
    return rawAxios.delete(url, config);
  },
  put: async (url, data, config = {}) => {
    const local = builtinLocalInstance(url);
    if (local) return local.instance.put(local.path, data, config);
    return rawAxios.put(url, data, config);
  }
};

// Unggahan gambar: nama acak kuat (128-bit, tidak tertebak dari
// waktu), ekstensi dari mimetype, lalu isi diverifikasi magic bytes
// dan ekstensi disamakan dengan isi terdeteksi. Berkas yang isinya
// bukan gambar dihapus dan ditolak. Folder tetap publik agar tautan
// bukti sah (WA/admin) tidak putus; nama tak tertebak adalah pagar
// utamanya — pemindahan ke penyimpanan privat + endpoint auth
// dicatat sebagai sisa karena konsumen tautan ada di banyak modul.
const IMAGE_EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/png': '.png',
  'image/gif': '.gif', 'image/webp': '.webp'
};
function detectImageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buf.toString('ascii', 0, 4) === 'GIF8') {
    return { ext: '.gif', mime: 'image/gif' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}
function verifyUploadedImageFile(file) {
  const fd = fs.openSync(file.path, 'r');
  const head = Buffer.alloc(16);
  let read = 0;
  try { read = fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
  const kind = detectImageKind(head.subarray(0, read));
  if (!kind) throw new Error('Isi berkas bukan gambar yang valid (JPEG, PNG, GIF, WebP).');
  if (!String(file.filename || '').toLowerCase().endsWith(kind.ext)) {
    const renamed = String(file.filename || 'upload').replace(/\.[^.]*$/, '') + kind.ext;
    const target = path.join(path.dirname(file.path), renamed);
    fs.renameSync(file.path, target);
    file.filename = renamed;
    file.path = target;
  }
  file.mimetype = kind.mime;
  return file;
}
function collectUploadedFiles(req) {
  const files = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) files.push(...req.files);
  else if (req.files && typeof req.files === 'object') {
    for (const v of Object.values(req.files)) {
      if (Array.isArray(v)) files.push(...v);
    }
  }
  return files;
}
function verifiedImageUpload(multerMiddleware, fallbackPath) {
  return (req, res, next) => {
    multerMiddleware(req, res, (err) => {
      const files = collectUploadedFiles(req);
      const reject = (message) => {
        for (const f of files) {
          if (f && f.path) fs.promises.unlink(f.path).catch(() => {});
        }
        if (req.xhr || String(req.headers.accept || '').includes('json')) {
          return res.status(400).json({ ok: false, success: false, message });
        }
        if (req.session) req.session._msg = { type: 'danger', text: message };
        // Audit 26: pathname Referer //host/backslash ditolak.
        return res.redirect(safeBackRedirect(req, fallbackPath));
      };
      if (err) return reject(err.message || 'Unggahan ditolak.');
      try {
        for (const f of files) verifyUploadedImageFile(f);
      } catch (e) {
        return reject(e.message);
      }
      return next();
    });
  };
}

// Configure multer for photo uploads
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, '../public/uploads/tickets');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    cb(null, 'ticket-' + crypto.randomBytes(16).toString('hex') +
      (IMAGE_EXT_BY_MIME[file.mimetype] || '.jpg'));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 12, fields: 64, fieldSize: 64 * 1024 },
  fileFilter: function (req, file, cb) {
    const allowedTypes = /jpeg|jpg|png|gif|webp/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    if (mimetype && extname) {
      return cb(null, true);
    } else {
      cb(new Error('Hanya file gambar yang diperbolehkan (JPEG, PNG, GIF, WebP)'));
    }
  }
});

const waSendDedup = new Map();
function normalizeWaDigits(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  if (digits.length < 8) return '';
  return digits;
}
function shouldSendWa(key, ttlMs = 15000) {
  const now = Date.now();
  const last = waSendDedup.get(key);
  if (last && (now - last) < ttlMs) return false;
  waSendDedup.set(key, now);
  if (waSendDedup.size > 5000) {
    for (const [k, t] of waSendDedup.entries()) {
      if ((now - t) > 10 * 60 * 1000) waSendDedup.delete(k);
    }
  }
  return true;
}

function requireTechSession(req, res, next) {
  revokeStaleSessionRoles(req.session, ['tech']);
  if (!(req.session && req.session.isTechnician && req.session.techId)) {
    return res.redirect('/tech/login');
  }
  // Audit 21 #4: gerbang absensi portal web SAMA dengan API
  // teknisi (customerAPI requireTechCheckedIn): tugas terkunci
  // sebelum absen masuk / sesudah absen pulang, sesi kemarin
  // yang belum pulang lewat tengah malam tetap terbuka.
  // Pengecualian: absensi itu sendiri (jangan kunci absen),
  // monitoring baca-saja, darurat/chat seperlunya.
  const pathOnly = String(req.path || '');
  // v188: chat/monitoring/perangkat TR-069 web tidak lagi
  // bebas absen (sama API APK). Bebas hanya absensi,
  // riwayat absensi sendiri, dan darurat.
  const attendanceExempt =
    pathOnly === '/attendance' || pathOnly.startsWith('/attendance/') ||
    pathOnly === '/api/attendance/history' ||
    pathOnly === '/emergency' || pathOnly.startsWith('/emergency/');
  // Audit 22 #6: /api/wifi-settings TIDAK dikecualikan gerbang
  // absensi (dulu bisa dibaca sebelum absen masuk/pulang) dan
  // endpointnya sendiri cek area sama perangkat lain.
  if (attendanceExempt) return next();
  let session;
  try {
    session = attendanceSvc.getAttendanceSessionState(
      'technician', req.session.techId);
  } catch (e) {
    if (pathOnly.startsWith('/api/') || req.xhr ||
        String(req.headers.accept || '').includes('json')) {
      return res.status(500).json({ success: false,
        message: 'Gagal memeriksa absensi: ' + e.message });
    }
    req.session._msg = { type: 'error',
      text: 'Gagal memeriksa absensi: ' + e.message };
    return res.redirect('/tech/attendance');
  }
  if (session.checkedIn) {
    req.techAttendance = session.active;
    req.techAttendanceSession = session;
    return next();
  }
  const message = session.zombieSession
    ? `Anda masih absen masuk sejak ${session.sessionDate} dan belum absen pulang. Absen pulang dulu untuk menutup sesi ${session.sessionDate}, baru absen masuk lagi hari ini.`
    : session.status === 'checked_out'
      ? 'Anda sudah absen pulang hari ini. Tugas terkunci; absen masuk lagi bila masih bertugas.'
      : 'Absen masuk wajib dulu (foto kamera + GPS) sebelum membuka tugas dan laporan kegiatan.';
  if (pathOnly.startsWith('/api/') || req.xhr ||
      String(req.headers.accept || '').includes('json')) {
    return res.status(403).json({ success: false,
      code: 'ATTENDANCE_REQUIRED', attendanceRequired: true,
      attendanceStatus: session.status, tasksLocked: true,
      sessionDate: session.sessionDate, message });
  }
  req.session._msg = { type: 'error', text: message };
  return res.redirect('/tech/attendance');
}

function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

function company() { return getSetting('company_header', 'GobesNet'); }

function parseTechWebStockItems(body = {}) {
  const arr = v => Array.isArray(v) ? v : [v];
  const ids = arr(body.stock_item_id);
  const qtys = arr(body.stock_qty);
  const rolls = arr(body.stock_rolls);
  const meters = arr(body.stock_meters);
  const items = [];
  ids.forEach((id, i) => {
    const itemId = Number(id || 0);
    const quantity = Number(qtys[i] || 0);
    const r = Number(rolls[i] || 0); const m = Number(meters[i] || 0);
    if (!itemId && !quantity && !r && !m) return;
    if (!itemId || (!Number.isInteger(quantity) && !r && !m) ||
        quantity < 0 || r < 0 || m < 0 ||
        (!quantity && !r && !m)) {
      throw new Error('Setiap bahan wajib dipilih barangnya dan jumlahnya minimal 1 (dropcore boleh roll/meter).');
    }
    items.push({ itemId, quantity: quantity || undefined,
      rolls: r || undefined, meters: m || undefined });
  });
  return items;
}
function parseTechWebOldItems(body = {}) {
  const arr = v => Array.isArray(v) ? v : (v === undefined ? [] : [v]);
  const ids = arr(body.old_item_id); const qtys = arr(body.old_item_qty);
  const disps = arr(body.old_item_disposition);
  const serials = arr(body.old_item_serial);
  const out = [];
  ids.forEach((id, i) => {
    const itemId = Number(id || 0);
    const quantity = Number(qtys[i] || 0);
    if (!itemId && !quantity) return;
    if (!itemId || !Number.isInteger(quantity) || quantity < 1) {
      throw new Error('Barang lama wajib dipilih dan jumlahnya minimal 1.');
    }
    out.push({ itemId, quantity,
      disposition: String(disps[i] || 'return_warehouse'),
      serialNumber: String(serials[i] || '').trim() || undefined });
  });
  return out;
}
// Konfirmasi barang simpel web (sama APK): daftar barang diterima
// (nama, jumlah, kondisi baik/rusak, centang diterima) ATAU centang
// tidak ada barang (no_goods). Tanpa foto/GPS tugas.
function parseTechWebGoodsConfirmation(body = {}) {
  const arr = v => Array.isArray(v) ? v : (v === undefined || v === null ? [] : [v]);
  const names = arr(body.goods_name);
  const qtys = arr(body.goods_qty);
  const conds = arr(body.goods_condition);
  const received = new Set(arr(body.goods_received).map(v => String(v).trim()));
  const noGoods = ['1', 'true', 'on', 'yes'].includes(
    String(body.no_goods ?? body.noGoods ?? '').trim().toLowerCase());
  const items = [];
  names.forEach((rawName, i) => {
    const name = String(rawName || '').trim().slice(0, 200);
    const qtyRaw = qtys[i];
    const hasQty = qtyRaw !== undefined && qtyRaw !== null && String(qtyRaw).trim() !== '';
    if (!name && !hasQty) return;
    if (!name) throw new Error(`Nama barang konfirmasi baris ${i + 1} wajib diisi.`);
    const qty = Number(qtyRaw);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
      throw new Error(`Jumlah barang "${name}" tidak valid.`);
    }
    const cond = String(conds[i] || '').trim().toLowerCase();
    if (!['baik', 'rusak'].includes(cond)) {
      throw new Error(`Kondisi barang "${name}" wajib baik/rusak.`);
    }
    if (!received.has(String(i))) {
      throw new Error(`Barang "${name}" belum dicentang diterima.`);
    }
    items.push({ name, qty, condition: cond, received: true });
  });
  if (items.length && noGoods) {
    throw new Error('Konfirmasi barang bertentangan: ada daftar barang tetapi "tidak ada barang" dicentang.');
  }
  if (!items.length && !noGoods) {
    throw new Error('Konfirmasi barang wajib: isi daftar barang diterima, atau centang tidak ada barang.');
  }
  return { items, noGoods };
}
function techWebInventoryItems(techId) {
  try {
    const items = inventorySvc.getAllItems() || [];
    const mine = new Map(
      techStockHoldings.listHoldings({ technicianId: techId })
        .map(h => [Number(h.item_id), Number(h.quantity || 0)])
    );
    // Harga beli/nilai stok khusus admin: jangan ke teknisi.
    return items.map(item => {
      const { purchase_price, price, ...safe } = item;
      return { ...safe, stock_mine: mine.get(Number(item.id)) || 0 };
    });
  } catch (_) { return []; }
}

router.use((req, res, next) => {
  res.locals.session = req.session;
  // Pengaturan penuh (token/rahasia) tidak pernah masuk halaman teknisi.
  const allSettings = getSettings() || {};
  res.locals.settings = {
    ...techMapPrivacy.safeTechMapSettings(allSettings),
    timezone: allSettings.timezone || 'Asia/Jakarta'
  };
  res.locals.formatDateLocal = formatDateLocal;
  res.locals.formatTimeLocal = formatTimeLocal;
  res.locals.parseDateInTimezone = parseDateInTimezone;
  res.locals.formatAttendanceDuration = formatAttendanceDuration;
  res.locals.getNowLocal = getNowLocal;
  next();
});

let loginRateLimiter = (req, res, next) => next();
try {
  const rlMod = require('../middleware/rateLimiter');
  if (rlMod && typeof rlMod.loginRateLimiter === 'function') {
    loginRateLimiter = rlMod.loginRateLimiter;
  }
} catch (e) {}

// --- AUTH ---
// Audit 25 #1: wilayah ODP diturunkan dari pelanggan yang
// dilayaninya (ODP tidak punya kolom area; filter lama
// "!o.area || cocok" meloloskan SEMUA ODP). Teknisi tidak
// terbaca = terbatas tanpa wilayah (gagal tertutup).
function techOdpScope(req) {
  const tech = req.session?.techId
    ? techSvc.getTechById(req.session.techId) : null;
  if (!tech) return { tech: null, filter: { isRestricted: true, areas: [] } };
  return { tech, filter: techSvc.getTechAreaWhere(tech, 'c') };
}
function allCustomerAreas() {
  try {
    return db.prepare('SELECT area, odp_id FROM customers').all();
  } catch (_) { return []; }
}

router.get('/login', (req, res) => {
  revokeStaleSessionRoles(req.session, ['tech']);
  if (req.session && req.session.isTechnician) return res.redirect('/tech');
  res.render('tech/login', { title: 'Teknisi Login', company: company(), error: null });
});

router.post('/login', loginRateLimiter, express.urlencoded({ extended: true }), async (req, res) => {
  const ip = req.ip || req.connection?.remoteAddress || '127.0.0.1';
  if (securityWatchdog.isIpBlocked(ip)) {
    return res.render('tech/login', { 
      title: 'Teknisi Login', 
      company: company(), 
      error: 'Akses login diblokir sementara karena terdeteksi percobaan login berulang kali. Silakan hubungi administrator.' 
    });
  }

  const { username, password } = req.body;
  const tech = techSvc.authenticate(username, password);
  if (tech) {
    await securityWatchdog.recordAppLoginAttempt({ type: 'technician', username, ip, success: true });
    // Session fixation: ID sesi baru sesudah login berhasil,
    // peran lain di browser sama dipertahankan.
    const preserved = preservedRoleData(req.session, ['tech']);
    await new Promise((resolve) => {
      if (req.session && typeof req.session.regenerate === 'function') {
        req.session.regenerate(() => resolve());
      } else resolve();
    });
    Object.assign(req.session, preserved);
    req.session.isTechnician = true;
    req.session.techId = tech.id;
    req.session.techName = tech.name;
    stampSessionCredential(req.session, 'tech', tech.id);
    return res.redirect('/tech');
  }

  await securityWatchdog.recordAppLoginAttempt({ 
    type: 'technician', 
    username: username || '', 
    ip, 
    success: false, 
    userAgent: req.get('user-agent') 
  });
  res.render('tech/login', { title: 'Teknisi Login', company: company(), error: 'Username atau password salah!' });
});

// POST saja + CSRF Origin/Referer global (audit putaran 24).
router.post('/logout', (req, res) => {
  logoutRoles(req, res, ['tech'], '/tech/login');
});

// --- DASHBOARD (My Tickets) ---
router.get('/', requireTechSession, (req, res) => {
  const techId = req.session.techId;
  const stats = techSvc.getTechStats(techId);
  const myTickets = techSvc.getAssignedTickets(techId);
  // Checklist per tiket satu definisi server (berpelanggan =
  // pelanggan 8 + ekstra, tanpa pelanggan = umum 5), sama APK.
  const extraLabelsDash = sopChecklist.configuredExtraLabels();
  for (const t of myTickets) {
    const info = sopChecklist.checklistKindForTicket(t);
    t.checklist_type = info.checklistType;
    t.checklist_labels = sopChecklist.checklistLabelsForTicket(
      t, extraLabelsDash);
    t.checklist_base_count = info.isConsumer
      ? sopChecklist.SOP_CHECKLIST_ITEMS.length
      : t.checklist_labels.length;
  }
  
  res.render('tech/dashboard', {
    title: 'Dashboard Teknisi',
    company: company(),
    techName: req.session.techName,
    activePage: 'dashboard',
    stats,
    tickets: myTickets,
    inventoryItems: techWebInventoryItems(techId),
    checklistExtraLabels: sopChecklist.configuredExtraLabels(),
    myStockHoldings: (() => { try { return techStockHoldings.listHoldings({ technicianId: techId }); } catch (_) { return []; } })(),
    stockClientReportId: `tech-web-stock-${techId}-${Date.now()}`,
    installTemplate: gudangV194.installTemplate(),
    taskCategories: gudangPolicy.TASK_CATEGORIES,
    expenseCategories: gudangPolicy.EXPENSE_CATEGORIES,
    myExpenses: gudangV194.listExpenses(
      { role: 'technician', technicianId: techId }, { limit: 20 }),
    msg: flashMsg(req)
  });
});

// --- OPEN TICKETS (Pool) ---
router.get('/pool', requireTechSession, (req, res) => {
  const openTickets = techSvc.getOpenTickets(req.session.techId);
  res.render('tech/pool', {
    title: 'Tiket Baru', 
    company: company(), 
    activePage: 'pool',
    tickets: openTickets,
    msg: flashMsg(req)
  });
});

// --- HISTORY TICKETS ---
router.get('/history', requireTechSession, (req, res) => {
  const techId = req.session.techId;
  const historyTickets = techSvc.getResolvedTickets(techId);
  res.render('tech/history', {
    title: 'Riwayat Tiket', 
    company: company(), 
    activePage: 'history',
    tickets: historyTickets,
    msg: flashMsg(req)
  });
});

// --- NETWORK MAP ---
router.get('/map', requireTechSession, (req, res) => {
  // Audit 25 #1: peta web memakai penyaring wilayah yang sama
  // dengan peta APK (audit 24 #2): pelanggan/AP/ODP wilayah
  // lain + ODP kosong tidak dikirim ke teknisi terbatas;
  // rantai induk ODC wilayahnya tetap agar garis utuh.
  const { filter } = techOdpScope(req);
  const rawCustomers = customerSvc.getAllCustomers();
  const scoped = techMapPrivacy.filterTechMapArea(
    { customers: rawCustomers, odps: odpSvc.getAllOdps(), apItems: [] },
    filter);
  const customers = techMapPrivacy.safeTechMapCustomers(scoped.customers);
  const odps = scoped.odps;
  
  res.render('tech/map', { 
    title: 'Peta PPPoE', 
    company: company(), 
    activePage: 'map', 
    customers, 
    odps,
    msg: flashMsg(req),
    settings: getSetting('office_lat') ? { office_lat: getSetting('office_lat'), office_lng: getSetting('office_lng') } : {}
  });
});

// --- LAPORAN STOK MANDIRI ---
router.post('/stock-usage', requireTechSession, verifiedImageUpload(upload.single('photo'), '/tech'), (req, res) => {
  try {
    const items = parseTechWebStockItems(req.body || {});
    const note = String(req.body.purpose || req.body.note || '').trim();
    const report = techStockReports.createTechStockReport({
      technicianId: req.session.techId,
      technicianName: req.session.techName || 'Teknisi',
      usageStatus: 'used',
      taskCategory: req.body.task_category,
      items,
      oldItems: parseTechWebOldItems(req.body || {}),
      note,
      photoPath: req.file ? '/uploads/tickets/' + req.file.filename : '',
      photoSource: req.body.photo_source,
      isLiveCamera: req.body.is_live_camera,
      capturedAt: req.body.photo_captured_at,
      lat: req.body.gps_lat,
      lng: req.body.gps_lng,
      accuracy: req.body.gps_accuracy,
      source: 'tech_web_standalone',
      clientReportId: String(req.body.client_report_id || '').trim() || null,
      // Konfirmasi barang simpel: foto/GPS tidak wajib.
      requirePhoto: false,
      requireNote: true
    });
    if (report.duplicate && req.file && report.photo_path !== '/uploads/tickets/' + req.file.filename) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
    req.session._msg = {
      type: 'success',
      text: report.duplicate
        ? 'Laporan stok sudah pernah diterima, stok tidak dipotong lagi.'
        : 'Laporan stok tercatat, stok berkurang, menunggu verifikasi admin.'
    };
  } catch (e) {
    if (req.file) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
    req.session._msg = { type: 'error', text: 'Gagal laporan stok: ' + e.message };
  }
  res.redirect('/tech');
});

// Pengeluaran lapangan teknisi web: foto bukti wajib, admin verifikasi.
router.post('/expenses', requireTechSession, verifiedImageUpload(upload.single('photo'), '/tech'), (req, res) => {
  try {
    if (!req.file) throw new Error('Pengeluaran lapangan wajib foto bukti.');
    const data = gudangV194.createExpense({ ...(req.body || {}),
      photoPath: '/uploads/tickets/' + req.file.filename,
      clientRef: req.body.client_ref ||
        ('tech-web-expense-' + req.session.techId + '-' + Date.now()),
      actor: { role: 'technician', name: req.session.techName || 'Teknisi',
        id: req.session.techId, technicianId: req.session.techId } });
    if (data.duplicate && data.expense.photo_path !== '/uploads/tickets/' + req.file.filename) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
    req.session._msg = { type: 'success', text: data.duplicate
      ? 'Pengeluaran sudah pernah tercatat, tidak dicatat lagi.'
      : 'Pengeluaran lapangan tercatat, menunggu verifikasi admin.' };
  } catch (e) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
    req.session._msg = { type: 'error', text: 'Gagal pengeluaran: ' + e.message };
  }
  res.redirect('/tech');
});

// --- ACTIONS ---
router.post('/tickets/:id/take', requireTechSession, (req, res) => {
  try {
    const taken = techSvc.takeTicket(req.params.id, req.session.techId);
    // Audit 31: ambil ulang milik sendiri idempotent, WA
    // status tidak dikirim lagi untuk duplicate.
    if (!taken.duplicate) {
      try { techWaNotify.notifyTicketStatusChanged({ ticketId: Number(req.params.id),
        fromStatus: 'open', toStatus: 'in_progress',
        actorName: req.session.techName || 'Teknisi' }); } catch (_) {}
    }
    req.session._msg = { type: 'success', text: taken.duplicate
      ? 'Tiket ini sudah Anda ambil. Silakan lanjutkan pengerjaan.'
      : 'Tiket berhasil diambil. Silakan mulai kerjakan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mengambil tiket: ' + e.message };
  }
  res.redirect('/tech');
});

router.post('/tickets/:id/update', requireTechSession, verifiedImageUpload(upload.fields([{ name: 'photos', maxCount: 10 }, { name: 'rx_screenshot', maxCount: 1 }, { name: 'speedtest_screenshot', maxCount: 1 }]), '/tech'), async (req, res) => {
  try {
    const status = String(req.body.status || '').trim().toLowerCase();
    const notes = req.body.notes;
    if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(status)) {
      throw new Error('Status tiket tidak valid.');
    }
    const ticketId = req.params.id;
    const techId = req.session.techId;
    const prevTicketStatus = db.prepare('SELECT status FROM tickets WHERE id=?').get(ticketId)?.status || '';
    let webGoods = null;
    let ticketStatusDone = false;

    // Prepare photo data
    let photoPaths = [];
    let photoMetadata = [];
    const uploadedPhotos = Array.isArray(req.files) ? req.files : (req.files?.photos || []);
    const rxScreenshotFile = Array.isArray(req.files) ? null : (req.files?.rx_screenshot?.[0] || null);
    const speedtestScreenshotFile = Array.isArray(req.files) ? null : (req.files?.speedtest_screenshot?.[0] || null);

    if (uploadedPhotos.length > 0) {
      photoPaths = uploadedPhotos.map(f => '/uploads/tickets/' + f.filename);
      photoMetadata = uploadedPhotos.map((f, idx) => ({
        filename: f.filename,
        originalName: f.originalname,
        size: f.size,
        uploadedAt: getNowLocalISO(),
        lat: req.body.gps_lat || '',
        lng: req.body.gps_lng || ''
      }));
    }
    
    if (['resolved', 'closed'].includes(status)) {
      const ticket = db.prepare(`
        SELECT t.*, c.name AS customer_name FROM tickets t
        LEFT JOIN customers c ON c.id = t.customer_id WHERE t.id = ?
      `).get(ticketId);
      if (!ticket) throw new Error('Tiket tidak ditemukan.');
      if (Number(ticket.technician_id || 0) !== Number(techId)) {
        throw new Error('Tiket bukan milik Anda; ambil tiket terlebih dahulu.');
      }
      if (!['resolved', 'closed'].includes(String(ticket.status || '').toLowerCase())) {
        // Checklist SOP baku wajib lengkap sebelum selesai; dicek paling
        // awal agar penolakan tidak sempat memotong stok. Checklist
        // lengkap yang sudah tersimpan juga diterima.
        const extraLabels = sopChecklist.configuredExtraLabels();
        // Satu definisi checklist per tiket (berpelanggan =
        // pelanggan, tanpa pelanggan = umum), sama APK/admin.
        const webChecklist = sopChecklist.checklistFromWebForm(
          req.body || {}, extraLabels, ticket);
        let sopResult = sopChecklist.validateChecklistForTicket(
          webChecklist, ticket, extraLabels);
        if (!sopResult.ok) {
          const savedResult = sopChecklist.savedChecklistForTicket(
            ticket.checklist_json, ticket, extraLabels);
          if (savedResult.ok) sopResult = savedResult;
        }
        if (!sopResult.ok) throw new Error(sopChecklist.sopChecklistError(sopResult.missing));
        const stockItems = parseTechWebStockItems(req.body || {});
        const taskCategory = req.body.task_category || ticket.category;
        const noStockTask = !gudangPolicy
          .taskStockRequirement(taskCategory, ticket).askStock;
        let usageStatus = techStockReports.normalizeUsageStatus(req.body || {}, stockItems);
        if (noStockTask && !stockItems.length) usageStatus = 'none';
        if (!usageStatus) {
          throw new Error('Laporan stok wajib: pilih ada bahan terpakai atau Tidak Pakai Barang + alasan sebelum tiket selesai.');
        }
        // Cek Jalur/Cek Gangguan tidak ditanya barang sama sekali.
        webGoods = noStockTask && !stockItems.length
          ? { items: [], noGoods: true }
          : parseTechWebGoodsConfirmation(req.body || {});
        const prior = techStockReports.validTicketStockReport(Number(ticketId));
        if (prior && prior.usage_status !== usageStatus) {
          throw new Error('Deklarasi stok berbeda dengan laporan yang sudah masuk; hubungi admin untuk koreksi.');
        }
        // Audit34: validasi semua dulu, lalu checklist/stok/
        // bukti/goods/status SATU transaksi; status gagal =
        // semua rollback, tidak ada sisa setengah tersimpan.
        const evidenceInput = {
          noMaterialReason: req.body.no_material_reason || req.body.stock_note || '',
          photoSource: req.body.photo_source,
          isLiveCamera: req.body.is_live_camera,
          capturedAt: req.body.photo_captured_at,
          lat: req.body.gps_lat,
          lng: req.body.gps_lng,
          accuracy: req.body.gps_accuracy
        };
        db.transaction(() => {
        db.prepare('UPDATE tickets SET checklist_json = ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
          .run(JSON.stringify(sopResult.checklist), Number(ticketId));
        if (prior && prior.id && !stockItems.length) {
          // Laporan sah (konfirmasi barang tanpa kamera atau foto
          // kamera lama) sudah cukup; tidak dipaksa foto/GPS baru.
        } else if (!prior || stockItems.length) {
          const stockHash = require('crypto').createHash('sha256')
            .update(JSON.stringify({ usageStatus, stockItems })).digest('hex').slice(0, 16);
          techStockReports.createTechStockReport({
            technicianId: techId,
            technicianName: req.session.techName || 'Teknisi',
            ticketId: Number(ticketId),
            customerId: ticket.customer_id || null,
            customerName: ticket.customer_name || '',
            usageStatus,
            taskCategory,
            items: stockItems,
            oldItems: parseTechWebOldItems(req.body || {}),
            note: String(req.body.stock_note || '').trim(),
            noMaterialReason: evidenceInput.noMaterialReason,
            photoPath: '',
            source: 'tech_web_ticket_complete',
            clientReportId: `tech-web-ticket-${ticketId}-${stockHash}`,
            requirePhoto: false
          });
        }
        // Screenshot RX/speedtest + GPS TIDAK wajib (keputusan
        // Imam); berkas yang dikirim sukarela tetap disimpan.
        const evidenceMeta = {
          capturedAt: req.body.photo_captured_at || getNowLocalISO().replace('T', ' ').slice(0, 19),
          lat: Number.isFinite(parseFloat(req.body.gps_lat)) ? parseFloat(req.body.gps_lat) : null,
          lng: Number.isFinite(parseFloat(req.body.gps_lng)) ? parseFloat(req.body.gps_lng) : null,
          accuracy: parseFloat(req.body.gps_accuracy) || null
        };
        const insertEvidence = (phase, file) => {
          if (!file) return;
          const filePath = '/uploads/tickets/' + file.filename;
          db.prepare(`INSERT INTO tech_ticket_photos
            (ticket_id, technician_id, phase, file_path, file_name, mime_type, size_bytes,
             source, is_live_camera, captured_at, lat, lng, accuracy_m, technician_name, customer_name, watermark_text)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'screenshot', 0, ?, ?, ?, ?, ?, ?, ?)`)
            .run(Number(ticketId), techId, phase, filePath, file.filename, file.mimetype || '', file.size || 0,
              evidenceMeta.capturedAt, evidenceMeta.lat, evidenceMeta.lng, evidenceMeta.accuracy,
              req.session.techName || 'Teknisi', ticket.customer_name || '',
              `${req.session.techName || 'Teknisi'} • ${ticket.customer_name || 'Pelanggan'} • ${evidenceMeta.capturedAt}`);
          photoPaths.push(filePath);
          photoMetadata.push({ phase, filename: file.filename, uploadedAt: getNowLocalISO(), lat: evidenceMeta.lat, lng: evidenceMeta.lng });
        };
        insertEvidence('rx', rxScreenshotFile);
        insertEvidence('speedtest', speedtestScreenshotFile);
        // Audit 23 #5 sapu kelas sama: goods web DISIMPAN, bukan
        // hanya diteruskan WA percobaan ini. Retry/scanner/admin
        // memuatnya dari event ini lewat techWaNotifyService.
        if (webGoods) {
          db.prepare(`
            INSERT INTO tech_ticket_events
              (ticket_id, technician_id, event_type, note, metadata_json)
            VALUES (?, ?, 'goods_confirmation', ?, ?)
          `).run(Number(ticketId), techId,
            webGoods.noGoods ? 'Tidak ada barang diterima'
              : 'Konfirmasi barang diterima',
            JSON.stringify({ goodsConfirmation: webGoods.items,
              noGoods: webGoods.noGoods, source: 'tech_web_ticket_complete' }));
        }
        if (!ticketStatusDone) techSvc.updateTicketStatus(ticketId, techId, status, {
          ...(String(notes || '').trim() ? { notes: String(notes).trim() } : {}),
          ...(photoPaths.length ? { photos: JSON.stringify(photoPaths) } : {}),
          ...(photoMetadata.length ? { photoMetadata: JSON.stringify(photoMetadata) } : {})
        });
        })();
        ticketStatusDone = true;
      }
    }

    // Audit 29 #3: tanpa catatan/foto baru, field lama TIDAK
    // ditimpa kosong (service menggabung foto baru ke lama).
    techSvc.updateTicketStatus(ticketId, techId, status, {
      ...(String(notes || '').trim()
        ? { notes: String(notes).trim() } : {}),
      ...(photoPaths.length
        ? { photos: JSON.stringify(photoPaths) } : {}),
      ...(photoMetadata.length
        ? { photoMetadata: JSON.stringify(photoMetadata) } : {})
    });
    try { require('../services/techWaNotifyService').notifyTicketStatusChanged({
      ticketId: Number(ticketId), fromStatus: prevTicketStatus, toStatus: status,
      actorName: req.session.techName || 'Teknisi' }); } catch (_) {}
    
    req.session._msg = { type: 'success', text: 'Status keluhan berhasil diperbarui.' };

    // Tiket selesai (Imam 23 Des): WA admin + WA pelanggan/user +
    // Telegram + aplikasi, satu pintu techWaNotify (dedupe+waGuard).
    if (['resolved', 'closed'].includes(status)) {
      // Retry tiket sudah selesai juga mengantre WA lagi; dedupe
      // per tiket+completed_at+nomor mencegah dobel.
      try {
        const ticketSvc = require('../services/ticketService');
        const ticket = ticketSvc.getTicketById(ticketId);
        if (ticket) {
          require('../services/techWaNotifyService').notifyTicketCompleted({
            ticket, techName: req.session.techName || 'Teknisi', extra: { goodsConfirmation: webGoods ? webGoods.items : [] }
          });
        }
      } catch (tgErr) {
        console.error(`[TechPortal] Ticket resolved notification error: ${tgErr.message}`);
      }
    }

  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal update keluhan: ' + e.message };
  }
  res.redirect('/tech');
});

// --- MONITORING ONU ---
router.get('/monitoring', requireTechSession, async (req, res) => {
  const acsServers = genieacsApi.getAllACSServers();
  let pppoeProfiles = [];
  try {
      // Audit 32 #5: router_id hanya MikroTik PPPoE aktif;
      // router voucher/nonaktif tidak diminta profilnya.
      const selectedRouterId = techInstallGuard.validateInstallRouterId(
        req.query.router_id, mikrotikService.getAllRouters(),
        mikrotikService.voucherRouterInfo());
      pppoeProfiles = await mikrotikService.getPppoeProfiles(selectedRouterId);
  } catch (e) {
      console.error('Failed to load PPPoE profiles from MikroTik:', e.message);
  }
  res.render('tech/monitoring', {
    title: 'Monitoring ONU',
    company: company(),
    activePage: 'monitoring',
    acsServers,
    pppoeProfiles,
    msg: flashMsg(req)
  });
});

// Audit36 #2 + Audit37 #4: allowlist Profile Isolir HANYA
// 'isolir' + setting Admin tervalidasi. Profil pelanggan lama
// tidak menular jadi allowlist. POST juga wajib profil itu
// benar-benar ada di router tujuan.
function techIsolirAllowlist() {
  let settingProfile = '';
  try { settingProfile = getSetting('isolir_profile', 'isolir'); } catch (_) {}
  let packageNames = [];
  try {
    packageNames = customerSvc.getAllPackages().map((pkg) => pkg.name);
  } catch (_) {}
  return techInstallGuard.isolirProfileAllowlist(
    { settingProfile, packageNames });
}
async function resolveTechIsolirProfile(raw, routerId) {
  const allow = techIsolirAllowlist();
  const allowed = techInstallGuard.validateTechIsolirProfile(raw, allow);
  if (!routerId) {
    if (allowed.toLowerCase() !== 'isolir') {
      throw new Error(
        'Profile Isolir "' + allowed + '" wajib memilih router ' +
        'tujuan agar keberadaan profilnya bisa diverifikasi.');
    }
    return allowed;
  }
  let profiles;
  try {
    profiles = await mikrotikService.getPppoeProfiles(routerId);
  } catch (e) {
    throw new Error(
      'Daftar profil router tujuan belum terbaca (' + e.message +
      '); pelanggan belum dibuat. Periksa koneksi MikroTik lalu kirim lagi.');
  }
  return techInstallGuard.validateTechIsolirProfileOnRouter(
    allowed, allow, profiles);
}

// --- CREATE CUSTOMER (Technician) ---
router.get('/customers/new', requireTechSession, (req, res) => {
  // Audit 24 #3: teknisi memilih paket dari nama + kecepatan
  // saja; nominal harga tidak dikirim ke halaman teknisi sama
  // sekali (bukan hanya disembunyikan di tampilan).
  // Audit 31: paket nonaktif tidak ditawarkan pasang baru;
  // router hanya MikroTik PPPoE aktif (voucher/nonaktif
  // disaring, host router tidak dikirim ke teknisi).
  const packages = techInstallGuard.activeInstallPackages(
    customerSvc.getAllPackages()).map(p => ({
    id: p.id, name: p.name,
    speed_down: p.speed_down, speed_up: p.speed_up
  }));
  let odps = odpSvc.getAllOdps();
  const routers = techInstallGuard.installPppoeRouters(
    mikrotikService.getAllRouters(), mikrotikService.voucherRouterInfo())
    .map((r) => ({ id: r.id, name: r.name }));
  const olts = oltSvc.getAllOlts().map((o) => ({ id: o.id, name: o.name, brand: o.brand }));
  const { tech, filter } = techOdpScope(req);
  const areaSvc = require('../services/areaService');
  let masterAreas = areaSvc.getAllAreas();
  if (filter.isRestricted) {
    masterAreas = masterAreas.filter(a => filter.areas.includes(techSvc.normalizeAreaName(a.name)));
    // Audit 25 #1: pilihan ODP hanya yang langsung melayani
    // wilayah tugas; ODP kosong/wilayah lain dibuang.
    odps = techMapPrivacy.directTechOdps(odps, allCustomerAreas(), filter);
  }
  res.render('tech/create_customer', {
    title: 'Tambah Pelanggan',
    company: company(),
    activePage: 'create_customer',
    packages,
    odps,
    routers,
    olts,
    tech,
    masterAreas,
    // Audit36 #8: satu kunci anti-dobel per render form.
    idempotencyKey: crypto.randomUUID(),
    msg: flashMsg(req)
  });
});

router.post('/customers', requireTechSession, express.urlencoded({ extended: true }), async (req, res) => {
  // Audit36 #8: klik dobel / submit ulang form yang sama
  // tidak membuat pelanggan kedua (klaim persisten per
  // teknisi+kunci form, sidik isi lengkap termasuk lat/lng/
  // notes/isolir). Form lama tanpa kunci tetap jalan.
  let idemScopeWeb = '';
  let idemStoreWeb = null;
  let idemCreatedWeb = false;
  try {
    // Audit35 integrasi: pasang baru ditolak selama maintenance
    // restore (data pelanggan baru hilang sesudah restore +
    // profile MikroTik berubah = tidak sinkron).
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pendaftaran pelanggan baru');
    const name = String(req.body.name || '').trim();
    if (!name) throw new Error('Nama pelanggan wajib diisi');

    const { tech, filter } = techOdpScope(req);
    if (!tech) throw new Error('Akun teknisi tidak ditemukan.');
    let area = String(req.body.area || '').trim();
    if (filter.isRestricted) {
      if (!area) {
        area = filter.areas[0] || '';
      } else if (!filter.areas.includes(techSvc.normalizeAreaName(area))) {
        throw new Error(`Anda hanya dapat mendaftarkan pelanggan di wilayah tugas Anda (${tech.area})`);
      }
      if (!area) throw new Error('Wilayah tugas Anda belum ditentukan; hubungi Admin.');
    }
    // Audit 25 #1: odp_id + update_odp divalidasi wilayah
    // SEBELUM pelanggan dibuat/ODP diubah. Teknisi terbatas
    // tidak bisa memasang pelanggan ke ODP wilayah lain/kosong
    // apalagi mengubah koordinat/kapasitas/PON ODP itu.
    const rawOdpId = req.body.odp_id;
    let odpIdValidated = null;
    if (rawOdpId !== undefined && rawOdpId !== null &&
        String(rawOdpId).trim() !== '') {
      odpIdValidated = Number(rawOdpId);
      if (!Number.isInteger(odpIdValidated) || odpIdValidated <= 0) {
        throw new Error('ODP tidak valid.');
      }
      if (!odpSvc.getOdpById(odpIdValidated)) {
        throw new Error('ODP tidak ditemukan.');
      }
      if (!techMapPrivacy.isTechOdpInArea(odpIdValidated,
          odpSvc.getAllOdps(), allCustomerAreas(), filter)) {
        throw new Error('ODP berada di luar wilayah tugas Anda.');
      }
    }
    if (String(req.body.update_odp || '') === '1' && !odpIdValidated) {
      throw new Error('Pilih ODP wilayah tugas Anda sebelum mengubah data ODP.');
    }
    // Audit 32 #6: web memakai guard ODP yang sama dengan API
    // (kapasitas nyata + port PON dobel) SEBELUM MikroTik
    // dihubungi/pelanggan dibuat, dan dicek ulang di transaksi.
    const ponPortWeb = String(req.body.pon_port || '').trim().slice(0, 40);
    if (odpIdValidated) {
      techInstallGuard.assertOdpSlotAvailable(db, odpIdValidated, ponPortWeb);
    }
    // update_odp teknisi hanya koordinat; kapasitas/PON terkunci.
    let techOdpUpdate = null;
    if (String(req.body.update_odp || '') === '1' && odpIdValidated) {
      techOdpUpdate = techInstallGuard.validateTechOdpUpdate(
        odpSvc.getOdpById(odpIdValidated), req.body);
    }

    // Audit 31: paket nonaktif ditolak server walau dikirim
    // paksa; router_id wajib MikroTik PPPoE aktif (voucher/
    // nonaktif/tidak dikenal ditolak); password PPPoE wajib
    // eksplisit; status/auto_isolate/isolate_day dikunci
    // default aman, isian teknisi untuk ketiganya diabaikan.
    const parsedPkgWeb = customerSvc.parsePackageIdInput(req.body.package_id);
    if (!parsedPkgWeb.ok) throw new Error(parsedPkgWeb.message);
    if (parsedPkgWeb.value !== null) {
      const pkgWeb = customerSvc.getPackageById(parsedPkgWeb.value);
      if (!pkgWeb) {
        throw new Error('Paket yang dipilih tidak ditemukan. Muat ulang daftar paket.');
      }
      techInstallGuard.assertInstallPackageActive(pkgWeb);
    }
    const routerIdWeb = techInstallGuard.validateInstallRouterId(
      req.body.router_id, mikrotikService.getAllRouters(),
      mikrotikService.voucherRouterInfo());
    const pppoeUsernameWeb = String(req.body.pppoe_username || '').trim();
    const pppoePasswordWeb = techInstallGuard.validateInstallPppoePassword(
      pppoeUsernameWeb, req.body.pppoe_password);
    const isolirProfileWeb = await resolveTechIsolirProfile(
      req.body.isolir_profile, routerIdWeb);
    const customerData = {
      name,
      phone: String(req.body.phone || '').trim(),
      email: String(req.body.email || '').trim(),
      address: String(req.body.address || '').trim(),
      area,
      package_id: parsedPkgWeb.value,
      pppoe_username: pppoeUsernameWeb,
      pppoe_password: pppoePasswordWeb,
      router_id: routerIdWeb,
      olt_id: req.body.olt_id ? Number(req.body.olt_id) : null,
      odp_id: odpIdValidated,
      pon_port: ponPortWeb,
      lat: String(req.body.lat || '').trim(),
      lng: String(req.body.lng || '').trim(),
      isolir_profile: isolirProfileWeb,
      install_date: req.body.install_date ? String(req.body.install_date).trim() : null,
      notes: String(req.body.notes || '').trim(),
      ...techInstallGuard.techInstallDefaults()
    };

    // VALIDATION: If customer has PPPoE connection, router_id is REQUIRED
    if (customerData.pppoe_username && !customerData.router_id) {
      throw new Error('Router harus dipilih jika menggunakan koneksi PPPoE');
    }

    const idemKeyWeb = String(req.body.idempotency_key ||
      req.body.idempotencyKey || '').trim().slice(0, 128);
    if (idemKeyWeb) {
      idemStoreWeb = require('../utils/moneyRolePolicy')
        .createDbIdempotencyStore(db);
      idemScopeWeb = 'tech-web-customer-create:' +
        (tech.id || req.session.techId || '') + ':' + idemKeyWeb;
      const fpWeb = [name, customerData.phone, customerData.email,
        customerData.address, area, customerData.package_id,
        customerData.pppoe_username, customerData.router_id,
        customerData.olt_id, customerData.odp_id,
        customerData.pon_port, customerData.lat, customerData.lng,
        customerData.isolir_profile, customerData.install_date,
        customerData.notes, String(req.body.update_odp || ''),
        crypto.createHash('sha256')
          .update(String(customerData.pppoe_password || ''))
          .digest('hex').slice(0, 16)].join(':');
      const claimWeb = idemStoreWeb.claim(idemScopeWeb, fpWeb);
      if (claimWeb.state === 'done') {
        const priorWeb = claimWeb.result || {};
        // Profile MikroTik gagal bukan hasil akhir: retry form
        // sama mencoba pasang profile lagi, tanpa pelanggan baru.
        if (priorWeb.mikrotikProfileOk === false &&
            customerData.pppoe_username && customerData.package_id) {
          const pkgRetry = customerSvc.getPackageById(customerData.package_id);
          if (pkgRetry) {
            try {
              await mikrotikService.setPppoeProfile(
                customerData.pppoe_username, pkgRetry.name,
                customerData.router_id);
              const healedWeb = { ...priorWeb, mikrotikProfileOk: true,
                mikrotikProfileError: null,
                text: `Pelanggan "${name}" sudah tersimpan dan profile MikroTik sekarang terpasang.` };
              try {
                db.prepare(`UPDATE money_idempotency_keys
                  SET result_json = ?, updated_at = ?
                  WHERE scope_key = ? AND state = 'done'`)
                  .run(JSON.stringify(healedWeb), Date.now(), idemScopeWeb);
              } catch (_) {}
              req.session._msg = { type: 'success', text: healedWeb.text };
              return res.redirect('/tech/customers/new');
            } catch (retryErr) {
              req.session._msg = { type: 'warning',
                text: `Pelanggan "${name}" tersimpan, TETAPI profile MikroTik masih GAGAL diubah (${retryErr.message}). Kirim form yang sama lagi sesudah MikroTik pulih atau laporkan ke Admin.` };
              return res.redirect('/tech/customers/new');
            }
          }
        }
        req.session._msg = { type: priorWeb.type || 'success',
          text: (priorWeb.text || `Pelanggan "${name}" sudah tersimpan.`) +
            ' (Kirim ulang form yang sama tidak membuat pelanggan kedua.)' };
        return res.redirect('/tech/customers/new');
      }
      if (claimWeb.state === 'pending') {
        req.session._msg = { type: 'warning',
          text: 'Pasang baru ini sedang diproses. Tunggu, jangan simpan lagi.' };
        return res.redirect('/tech/customers/new');
      }
      if (claimWeb.state === 'conflict') {
        req.session._msg = { type: 'error',
          text: 'Isi form berubah untuk kunci anti-dobel yang sama. Muat ulang halaman lalu coba lagi.' };
        return res.redirect('/tech/customers/new');
      }
      idemStoreWeb.beginEffect(idemScopeWeb);
    }

    if (customerData.pppoe_username) {
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? LIMIT 1').get(customerData.router_id ?? null, customerData.pppoe_username);
      if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);

      let conn = null;
      try {
        conn = await mikrotikService.getConnection(customerData.router_id || null);
        const results = await conn.client.menu('/ppp/secret')
          .where('service', 'pppoe')
          .where('name', customerData.pppoe_username)
          .get();
        if (!Array.isArray(results) || results.length === 0) throw new Error('PPPoE Username tidak ditemukan di MikroTik');
        // Audit 31: password yang disimpan wajib sama dengan
        // secret MikroTik yang sudah ada; beda = ditolak jujur
        // (password asli tidak pernah ditampilkan/dibocorkan),
        // bukan DB menyimpan password yang tidak bisa login.
        if (String(results[0].password || '') !== customerData.pppoe_password) {
          throw new Error('Password PPPoE tidak cocok dengan secret di MikroTik. Periksa kembali password pelanggan ini.');
        }
      } finally {
        if (conn && conn.api) conn.api.close();
      }
    }

    // Satu transaksi: slot ODP + pelanggan + used_ports +
    // koreksi koordinat ODP; gagal satu, semua batal.
    const createdWeb = techInstallGuard.createCustomerWithOdpGuard(
      db, customerData.odp_id, customerData.pon_port, () => {
        const inserted = customerSvc.createCustomer(customerData);
        if (techOdpUpdate && customerData.odp_id) {
          odpSvc.updateOdp(customerData.odp_id, techOdpUpdate);
        }
        return inserted;
      });
    const inserted = createdWeb.inserted;
    idemCreatedWeb = true;

    let mikrotikProfileOk = null; let mikrotikProfileError = null;
    if (customerData.pppoe_username) {
      let targetProfile = '';
      // Status pasang baru terkunci aktif (audit 31).
      if (customerData.package_id) {
        const pkg = customerSvc.getPackageById(customerData.package_id);
        if (pkg) targetProfile = pkg.name;
      }
      if (targetProfile) {
        try {
          await mikrotikService.setPppoeProfile(customerData.pppoe_username, targetProfile, customerData.router_id);
          mikrotikProfileOk = true;
        } catch (mErr) { mikrotikProfileOk = false; mikrotikProfileError = mErr.message; }
      }
    }

    // WA pendaftaran admin+pelanggan dedupe per pelanggan.
    let waReg = null;
    try { waReg = techWaNotify.notifyNewRegistration({
      customerId: Number(inserted.lastInsertRowid), name,
      phone: customerData.phone, address: customerData.address,
      packageName: customerData.package_id ? (customerSvc.getPackageById(customerData.package_id)?.name || '') : '',
      lat: customerData.lat, lng: customerData.lng }); } catch (_) {}
    req.session._msg = mikrotikProfileOk === false
      ? { type: 'warning', text: `Pelanggan "${name}" tersimpan di database, TETAPI profile MikroTik GAGAL diubah (${mikrotikProfileError}). Laporkan ke Admin.` }
      : { type: 'success', text: `Pelanggan "${name}" tersimpan di database.` +
          (mikrotikProfileOk ? ' Profile MikroTik terpasang.'
            : customerData.pppoe_username
              ? ' Secret PPPoE terverifikasi di MikroTik; profile tidak diubah (paket/profile belum dipilih).'
              : ' Secret MikroTik tidak diminta (tanpa username PPPoE).') +
          (waReg ? ` WA pendaftaran terantre ${waReg.whatsappQueued}.` : '') };
    if (idemScopeWeb && idemStoreWeb) {
      idemStoreWeb.complete(idemScopeWeb, {
        customerId: Number(inserted.lastInsertRowid),
        mikrotikProfileOk, mikrotikProfileError,
        type: req.session._msg.type, text: req.session._msg.text });
    }
    res.redirect('/tech/customers/new');
  } catch (e) {
    // Gagal sebelum pelanggan tercipta (validasi/secret/
    // transaksi rollback) = terbukti tanpa efek: kunci yang
    // sama boleh retry, isi beda tetap konflik sidik.
    if (idemScopeWeb && idemStoreWeb && !idemCreatedWeb) {
      try {
        idemStoreWeb.resetProvenNoEffect(idemScopeWeb,
          'pasang baru web gagal sebelum pelanggan tercipta');
      } catch (_) {}
    }
    req.session._msg = { type: 'error', text: 'Gagal membuat pelanggan: ' + e.message };
    res.redirect('/tech/customers/new');
  }
});

// API Endpoints for Technician
const customerDevice = require('../services/customerDeviceService');

router.get('/api/mikrotik/pppoe-users', requireTechSession, async (req, res) => {
  try {
    // Audit 24 #1 TINGGI: datalist pelanggan baru dulu membocorkan
    // secret AP voucher + username pelanggan luar wilayah (hanya
    // pelanggan router terpilih yang dibuang, itu pun peka huruf
    // besar/kecil; router kosong = router default MikroTik tetapi
    // query terdaftar hanya router_id NULL). Sekarang sama ketat
    // API APK (filterTechPppoeSecrets audit 23 #2), dibalik untuk
    // tujuan datalist: hanya secret bebas yang tampil. Secret AP
    // terkonfigurasi dan secret terdaftar pelanggan wilayah mana
    // pun dibuang case-insensitive. Router kosong: pelanggan
    // SEMUA router dianggap terdaftar (gagal tertutup). Router
    // terpilih: pelanggan router itu + router belum terpetakan
    // (router_id NULL) dianggap terdaftar.
    const tech = req.session?.techId
      ? techSvc.getTechById(req.session.techId) : null;
    if (!tech) {
      return res.status(403).json({ error: 'Akun teknisi tidak ditemukan.' });
    }
    // Audit 31: routerId kiriman wajib MikroTik PPPoE aktif;
    // router voucher/nonaktif tidak bisa diminta daftarnya.
    let routerId = null;
    try {
      routerId = techInstallGuard.validateInstallRouterId(
        req.query.routerId, mikrotikService.getAllRouters(),
        mikrotikService.voucherRouterInfo());
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    const users = await mikrotikService.getPppoeUsers(routerId);
    const registered = routerId
      ? db.prepare(`SELECT pppoe_username, area FROM customers
          WHERE (router_id = ? OR router_id IS NULL)
            AND pppoe_username IS NOT NULL
            AND TRIM(pppoe_username) != ''`).all(routerId)
      : db.prepare(`SELECT pppoe_username, area FROM customers
          WHERE pppoe_username IS NOT NULL
            AND TRIM(pppoe_username) != ''`).all();
    let apSecretNames = [];
    try {
      apSecretNames = db.prepare(
        `SELECT secret_name FROM ap_voucher_profiles
          WHERE secret_name IS NOT NULL AND TRIM(secret_name) != ''`
      ).all();
    } catch (_) { apSecretNames = []; }
    // Allowlist {name, profile, disabled}: password/id/comment/
    // MAC/IP secret MikroTik tidak dikirim ke Teknisi/klien.
    res.json(techMapPrivacy.filterTechAvailablePppoeSecrets(
      users, registered, apSecretNames));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// dropdown Profile Isolir teknisi hanya berisi allowlist
// (isolir + setting admin tervalidasi) yang benar-benar ada
// di router tujuan (Audit37 #4).
router.get('/api/mikrotik/pppoe-profiles', requireTechSession, async (req, res) => {
  try {
    // Audit 31: sama daftar user, router voucher/nonaktif ditolak.
    let routerId = null;
    try {
      routerId = techInstallGuard.validateInstallRouterId(
        req.query.routerId, mikrotikService.getAllRouters(),
        mikrotikService.voucherRouterInfo());
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    const profiles = await mikrotikService.getPppoeProfiles(routerId);
    // Audit36 #2 + Audit37 #4: dropdown Profile Isolir
    // teknisi hanya allowlist server ('isolir' + setting
    // Admin tervalidasi) yang benar-benar ada di router;
    // profil paket/pelanggan lama tidak ditawarkan.
    const allow = techIsolirAllowlist();
    const onRouter = new Set((Array.isArray(profiles) ? profiles : [])
      .map((pr) => String(pr && pr.name || '').trim().toLowerCase())
      .filter(Boolean));
    const defaultIsolir = techInstallGuard
      .defaultTechIsolirProfile(allow);
    res.json(allow
      .filter((name) => onRouter.has(name.toLowerCase()))
      .map((name) => ({ name, isDefault: name === defaultIsolir })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/odps/:id/ports', requireTechSession, (req, res) => {
  try {
    const odpId = Number(req.params.id);
    if (!Number.isInteger(odpId) || odpId <= 0) return res.status(400).json({ error: 'ODP tidak valid' });
    // Audit 25 #1: ODP wilayah lain/kosong = tidak ditemukan
    // bagi teknisi terbatas (keberadaan/kapasitas tidak bocor).
    const { filter } = techOdpScope(req);
    if (!techMapPrivacy.isTechOdpInArea(odpId,
        odpSvc.getAllOdps(), allCustomerAreas(), filter)) {
      return res.status(404).json({ error: 'ODP tidak ditemukan' });
    }
    const usage = odpSvc.getOdpPortUsage(odpId);
    if (!usage) return res.status(404).json({ error: 'ODP tidak ditemukan' });
    res.json(usage);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function checkTechTagAccess(req, tag) {
  // Audit 22 #6 fail-closed: teknisi terbatas area hanya boleh
  // perangkat yang terpetakan ke pelanggan di areanya; tag tak
  // terpetakan DITOLAK (dulu return true = fail-open, teknisi
  // area A bisa reboot/ganti SSID/password modem siapa pun
  // asal tahu tag-nya). Teknisi tanpa batas area (area kosong/
  // semua) tetap bisa, termasuk perangkat belum terpetakan
  // untuk provisioning. Teknisi tidak ditemukan = tolak.
  const tech = req.session?.techId ? techSvc.getTechById(req.session.techId) : null;
  if (!tech) return false;
  const filter = techSvc.getTechAreaWhere(tech, 'c');
  if (!filter.isRestricted) return true;
  // Audit 32 #1 TINGGI: hanya pemetaan persis tag/PPPoE/MAC
  // utuh; prefix MAC 6 karakter (OUI) dan pemetaan ambigu
  // ditolak, bukan mengenai pelanggan pertama yang cocok.
  const { customer: cust, ambiguous } =
    techAudit32.exactCustomerForDeviceTag(db, tag);
  if (ambiguous || !cust) return false;
  return filter.areas.includes(techSvc.normalizeAreaName(cust.area));
}

router.get('/api/devices', requireTechSession, async (req, res) => {
  try {
    const search = String(req.query.search || '');
    const status = String(req.query.status || '');
    const acs = req.query.acs;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const tech = req.session?.techId ? techSvc.getTechById(req.session.techId) : null;
    const filter = tech ? techSvc.getTechAreaWhere(tech, 'c') : null;
    const customers = db.prepare('SELECT id, name, phone, pppoe_username, genieacs_tag, hotspot_username, mac_address, area, onu_sn FROM customers').all();
    const allowedCustomerIds = new Set();
    for (const c of customers) {
      if (!filter || !filter.isRestricted || filter.areas.includes(techSvc.normalizeAreaName(c.area))) {
        allowedCustomerIds.add(c.id);
      }
    }
    const m35dev = require('../services/moneyAudit35Service');
    const result = await customerDevice.listAllDevices(999999, acs);
    if (!result.ok) return res.json({ error: result.message });
    const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap(
      techInstallGuard.installPppoeRouters(mikrotikService.getAllRouters(),
        mikrotikService.voucherRouterInfo()).map((r) => r.id)).catch(() => new Map());
    const S = (v) => String(v ?? '').toLowerCase();
    const needle = S(search).trim();
    // Filter wilayah/search/acs pada data ringan SEBELUM mapping;
    // mapping berat hanya halaman yang diminta.
    const light = [];
    for (const d of result.devices || []) {
      const rawUser = customerDevice.extractPppoeUser(d);
      const pppoeUser = (typeof rawUser === 'string' ? rawUser : (rawUser && rawUser._value ? String(rawUser._value) : '')).trim();
      // Audit37 #8: identitas daftar sama perintah (tag,
      // deviceId, PPPoE, MAC utuh); ambigu tidak ditebak.
      const resolved35 = techAudit32.resolveDeviceCustomer(customers,
        { pppoeUsername: pppoeUser, deviceId: d._id,
          tags: Array.isArray(d._tags) ? d._tags : [],
          // Audit38 #1: serial + MAC perangkat diteruskan,
          // sama definisi admin ACS/perintah/WA.
          macAddresses: techAudit32.deviceMacAddresses(d),
          identities: [...techAudit32.devicePppoeUsernames(d),
            ...techAudit32.deviceSerialNumbers(d)] });
      const customer = resolved35.customer;
      if (filter && filter.isRestricted && !(customer && allowedCustomerIds.has(customer.id))) continue;
      if (acs && acs !== 'all' && String(d._acs_server_id || 'legacy') !== String(acs)) continue;
      if (needle) {
        const hay = [d._id, ...(Array.isArray(d._tags) ? d._tags : []), pppoeUser,
          customer?.name, customer?.phone].map(S).join(' ');
        if (!hay.includes(needle)) continue;
      }
      light.push({ d, pppoeUser, customer, mappingStatus: resolved35.mappingStatus });
    }
    let page = light;
    // Status butuh mapping; saring status sebelum pagination
    // hanya bila diminta, tetap String aman.
    const mapOne = ({ d, pppoeUser, customer, mappingStatus }) => {
      const isPppoeActive = pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-' && activeSessionsMap.has(pppoeUser.toLowerCase());
      const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id, isPppoeActive) || {};
      return {
        id: d._id, tags: d._tags || [], serialNumber: mapped.serialNumber ?? null,
        lastInform: d._lastInform, status: String(mapped.status || 'offline').toLowerCase(),
        pppoeIP: mapped.pppoeIP ?? null, pppoeUsername: mapped.pppoeUsername ?? null,
        rxPower: mapped.rxPower ?? null, uptime: mapped.uptime ?? null,
        model: mapped.model ?? null, softwareVersion: mapped.softwareVersion ?? null,
        userConnected: mapped.totalAssociations ?? null, ssid: mapped.ssid ?? null,
        customerId: customer ? customer.id : null,
        mappingStatus: mappingStatus || (customer ? 'cocok' : 'belum terikat'),
        customerName: customer ? customer.name
          : (mappingStatus === 'mapping belum cocok' ? 'Mapping belum cocok' : ''),
        // Nomor HP TIDAK dikirim di daftar (field terbatas).
        acsServerName: d._acs_server_name || 'Default ACS',
        acsServerId: d._acs_server_id || 'legacy',
        manufacturer: d._deviceId?._Manufacturer || d._deviceId?.Manufacturer || '-'
      };
    };
    let devices; let total;
    if (status && status !== 'all') {
      const mappedAll = page.map(mapOne).filter((x) => x.status === status);
      total = mappedAll.length;
      devices = mappedAll.slice(offset, offset + limit);
    } else {
      total = page.length;
      devices = page.slice(offset, offset + limit).map(mapOne);
    }
    res.json({ devices, total, limit, offset,
      meta: m35dev.devicesMeta({ total, returned: devices.length, limit, offset,
        partial: result.partial, failedServers: result.failedServers || [] }) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/device/:tag', requireTechSession, async (req, res) => {
  try {
    if (!checkTechTagAccess(req, req.params.tag)) {
      return res.status(403).json({ error: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }
    const data = await customerDevice.getCustomerDeviceData(req.params.tag);
    if (!data || data.status === 'Tidak ditemukan') return res.status(404).json({ error: 'Device not found' });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Failed to get device details' });
  }
});

router.post('/api/device/:tag/ssid', requireTechSession, express.json(), async (req, res) => {
  if (!checkTechTagAccess(req, req.params.tag)) {
    return res.status(403).json({ error: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
  }
  const ssid = String(req.body.ssid || '').trim();
  if (!ssid) return res.status(400).json({ error: 'SSID required' });
  const result = await customerDevice.updateSSID(req.params.tag, ssid);
  const ok = result.ok === true;
  let waStatus = 'not_sent';
  if (ok || result.partial) {
    try {
      const { getSettingsWithCache } = require('../config/settingsManager');
      const settings = getSettingsWithCache();
      if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) {
        const tag = req.params.tag;
        const cust = techAudit32.exactCustomerForDeviceTag(db, tag).customer;
        if (cust && cust.phone) {
          {
            const now = getNowLocal();
            const msg = `📡 *PERUBAHAN SSID WIFI*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `SSID WiFi Anda sudah diperbarui menjadi:\n` +
              `🌐 *${ssid}*\n\n` +
              `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
              (result.ssid5g ? `Nama WiFi 5GHz: *${result.ssid5g}*\n` : '') +
              `⚠️ Jangan bagikan info ini ke orang lain.` +
              customerDevice.wifiPartialNote(result);
            try {
              await require('../services/whatsappService').sendWhatsAppMessage(cust.phone, msg, { category: 'notification', recipientRole: 'customer', customerName: cust.name || '', customerContext: 'wifi', dedupeKey: customerDevice.wifiChangeDedupeKey('ssid', cust.id, ssid, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
              waStatus = 'sent';
            } catch (waErr) { waStatus = /tertahan|pause|jam tenang|dedupe/i.test(waErr.message) ? 'held' : 'failed'; }
          }
        }
      }
    } catch (e) { waStatus = 'failed'; }
  }
  res.json({ success: ok, partial: result.partial === true, ssid5g: result.ssid5g, appliedBands: result.appliedBands, failedBands: result.failedBands, waStatus,
    message: (result.message || '') + (waStatus === 'sent' ? ' WA pelanggan terkirim.' : waStatus === 'held' ? ' Modem berubah, WA pelanggan tertahan antrean.' : waStatus === 'failed' ? ' Modem berubah, WA pelanggan GAGAL terkirim.' : '') });
});

router.post('/api/device/:tag/password', requireTechSession, express.json(), async (req, res) => {
  if (!checkTechTagAccess(req, req.params.tag)) {
    return res.status(403).json({ error: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
  }
  // Audit 29 #7: kanonis dulu, baru validasi/modem/WA.
  const password = customerDevice.normalizeWifiPassword(req.body.password);
  if (password.length < 8 || password.length > 63) return res.status(400).json({ error: 'Password wajib 8-63 karakter (spasi di awal/akhir tidak dihitung)' });
  const result = await customerDevice.updatePassword(req.params.tag, password);
  const ok = result.ok === true;
  let waStatus = 'not_sent';
  if (ok || result.partial) {
    try {
      const { getSettingsWithCache } = require('../config/settingsManager');
      const settings = getSettingsWithCache();
      if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) {
        const tag = req.params.tag;
        const cust = techAudit32.exactCustomerForDeviceTag(db, tag).customer;
        if (cust && cust.phone) {
          {
            const now = getNowLocal();
            const msg = `🔑 *PERUBAHAN PASSWORD WIFI*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `Password WiFi Anda sudah diperbarui menjadi:\n` +
              `🔐 *${password}*\n\n` +
              `Silakan gunakan password baru untuk terhubung.\n` +
              `⚠️ Jangan bagikan password ini ke orang lain.` +
              customerDevice.wifiPartialNote(result);
            try {
              await require('../services/whatsappService').sendWhatsAppMessage(cust.phone, msg, { category: 'alert', recipientRole: 'customer', customerName: cust.name || '', customerContext: 'wifi', dedupeKey: customerDevice.wifiChangeDedupeKey('password', cust.id, password, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
              waStatus = 'sent';
            } catch (waErr) { waStatus = /tertahan|pause|jam tenang|dedupe/i.test(waErr.message) ? 'held' : 'failed'; }
          }
        }
      }
    } catch (e) { waStatus = 'failed'; }
  }
  res.json({ success: ok, partial: result.partial === true, appliedBands: result.appliedBands, failedBands: result.failedBands, waStatus,
    message: (result.message || '') + (waStatus === 'sent' ? ' WA pelanggan terkirim.' : waStatus === 'held' ? ' Modem berubah, WA pelanggan tertahan antrean.' : waStatus === 'failed' ? ' Modem berubah, WA pelanggan GAGAL terkirim.' : '') });
});

router.post('/api/device/:tag/reboot', requireTechSession, async (req, res) => {
  if (!checkTechTagAccess(req, req.params.tag)) {
    return res.status(403).json({ error: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
  }
  const result = await customerDevice.requestReboot(req.params.tag);
  res.json(result);
});

// ─── ATTENDANCE ROUTES ───────────────────────────────────────────────────────

// Get attendance page
router.get('/attendance', requireTechSession, (req, res) => {
  const techId = req.session.techId;
  // Sesi aktif yang sama dengan gerbang/API: sesi kemarin belum
  // pulang tampil sebagai sesi berjalan, bukan "belum absen".
  const attendanceSession = attendanceSvc.getAttendanceSessionState('technician', techId);
  const todayAttendance = annotateAttendancePhotos(attendanceSession.current || undefined);
  const history = annotateAttendancePhotos(attendanceSvc.getAttendanceHistory('technician', techId, 10));
  
  // Get monthly summary
  const now = getCurrentDateInTimezone();
  const summary = attendanceSvc.getMonthlyAttendanceSummary(
    'technician',
    techId,
    now.getFullYear(),
    now.getMonth() + 1
  );
  
  res.render('tech/attendance', {
    title: 'Absensi',
    company: company(),
    activePage: 'attendance',
    techName: req.session.techName,
    techId,
    todayAttendance,
    attendanceSession,
    sessionDate: attendanceSession.sessionDate,
    previousDaySession: attendanceSession.previousDaySession,
    history,
    summary,
    msg: flashMsg(req)
  });
});

// Selfie web: waktu ambil dari berkas asli + akun sesi wajib cocok,
// berkas/cap waktu yang pernah dipakai ditolak (sama seperti APK).
function validateWebSelfie(req, techId) {
  const meta = attendanceSelfie.validateSelfieMeta({
    capturedAt: req.body?.photoCapturedAt,
    photoAccountId: req.body?.photoAccountId,
    accountId: techId
  });
  const buffer = verifyAttendanceImageFile(req.file);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  attendanceSelfie.assertSelfieNotReused(db, {
    sha256, capturedAtText: meta.capturedAtText,
    employeeType: 'technician', employeeId: techId
  });
  return { sha256, capturedAtText: meta.capturedAtText };
}

// Check-in
router.post('/attendance/checkin', requireTechSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const techId = req.session.techId;
    const techName = req.session.techName;

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-in wajib diunggah' });
    }
    
    // Sesi aktif sama API: sesi kemarin belum pulang lewat
    // tengah malam menolak check-in baru dengan pesan jujur;
    // sesudah check-out boleh check-in lagi.
    const sessionIn = attendanceSvc.getAttendanceSessionState('technician', techId);
    // Zombie: checkedIn hari ini false, tetapi sesi lama masih
    // terbuka. Tolak SEBELUM GPS/selfie dengan tanggal sesi +
    // arahan absen pulang dulu (anomali 31 Des: dulu lolos ke
    // service dan hanya dapat pesan generik tanpa tanggal).
    if (sessionIn.zombieSession || sessionIn.previousDaySession) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, code: 'ATTENDANCE_ZOMBIE',
        sessionDate: sessionIn.sessionDate,
        message: `Anda masih absen masuk sejak ${sessionIn.sessionDate} dan belum absen pulang. Absen pulang dulu untuk menutup sesi ${sessionIn.sessionDate}, baru absen masuk lagi hari ini.` });
    }
    if (sessionIn.checkedIn) {
      removeAttendanceFile(req.file);
      return res.json({ success: false,
        message: 'Anda sudah melakukan check-in hari ini' });
    }
    const gps = validateAttendanceGps(req.body || {});
    const locCheck = attendanceSvc.validateLocation(String(gps.lat), String(gps.lng));
    if (!locCheck.valid) throw new Error(locCheck.message);
    
    const selfie = validateWebSelfie(req, techId);
    // Nama berkas sesudah verifikasi isi (ekstensi = isi gambar).
    const photoPath = '/uploads/attendance/' + req.file.filename;
    const result = attendanceSvc.checkIn({
      employee_type: 'technician',
      employee_id: techId,
      employee_name: techName,
      lat: String(gps.lat),
      lng: String(gps.lng),
      note: req.body.note || '',
      photo: photoPath,
      photoSha256: selfie.sha256,
      photoCapturedAt: selfie.capturedAtText
    });
    try {
      const attendanceRow = db.prepare('SELECT * FROM attendance WHERE id = ?')
        .get(Number(result.lastInsertRowid));
      adminNotify.notifyAttendance(attendanceRow, 'in');
      // Absen teknisi (Imam 23 Des): WA admin + Telegram + aplikasi, sama seperti APK.
      techWaNotify.notifyAttendance({
        attendanceId: Number(result.lastInsertRowid), type: 'checkin',
        techName, time: attendanceRow?.check_in_time || '',
        lat: req.body.lat || '', lng: req.body.lng || '',
        note: req.body.note || '', photoPath
      });
    } catch (_) {}
    res.json({ success: true, message: 'Check-in berhasil!', id: result.lastInsertRowid });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-in: ' + e.message });
  }
});

// Check-out
router.post('/attendance/checkout', requireTechSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const techId = req.session.techId;

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-out wajib diunggah' });
    }
    
    // Sesi aktif sama API: check-out dini hari menutup sesi
    // kemarin yang belum pulang, bukan mencari baris hari ini.
    const sessionOut = attendanceSvc.getAttendanceSessionState('technician', techId);
    const today = sessionOut.active;
    if (!today) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: sessionOut.status === 'checked_out'
        ? 'Anda sudah check-out hari ini'
        : 'Anda belum check-in hari ini' });
    }
    // Absen pulang web wajib laporan kegiatan harian (sama API):
    // laporan tanggal check-in sesi ATAU hari berjalan diterima.
    const reportDates = [...new Set(
      [sessionOut.sessionDate, sessionOut.todayDate].filter(Boolean))];
    let dailyReport = null;
    try {
      dailyReport = db.prepare(
        `SELECT id FROM tech_daily_reports WHERE technician_id = ?
           AND report_date IN (${reportDates.map(() => '?').join(',')})
         ORDER BY report_date DESC LIMIT 1`
      ).get(techId, ...reportDates);
    } catch (_) {}
    // v188 sama API: menutup sesi kemarin belum pulang bebas
    // syarat laporan (laporan lama tidak bisa dibuat belakangan).
    if (!dailyReport && !sessionOut.zombieSession) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, code: 'DAILY_REPORT_REQUIRED',
        message: sessionOut.previousDaySession
          ? `Kirim laporan kegiatan harian tanggal ${sessionOut.sessionDate} (atau hari ini) dulu (layar Absensi → Langkah 1 Kirim Laporan Kegiatan), baru absen pulang menutup sesi ${sessionOut.sessionDate}.`
          : 'Kirim laporan kegiatan harian dulu (layar Absensi → Langkah 1 Kirim Laporan Kegiatan), baru absen pulang.' });
    }
    const gps = validateAttendanceGps(req.body || {});
    const locCheck = attendanceSvc.validateLocation(String(gps.lat), String(gps.lng));
    if (!locCheck.valid) throw new Error(locCheck.message);
    
    const selfie = validateWebSelfie(req, techId);
    let photoPath = '/uploads/attendance/' + req.file.filename;
    // Audit 31: checkOut sentral menghentikan lokasi live
    // teknisi, checkout web sama checkout API.
    attendanceSvc.checkOut(today.id, {
      lat: String(gps.lat),
      lng: String(gps.lng),
      note: req.body.note || '',
      photo: photoPath,
      photoSha256: selfie.sha256,
      photoCapturedAt: selfie.capturedAtText
    });
    
    try {
      const attendanceRow = db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id);
      adminNotify.notifyAttendance(attendanceRow, 'out');
      techWaNotify.notifyAttendance({
        attendanceId: today.id, type: 'checkout',
        techName: attendanceRow?.employee_name || req.session.techName,
        time: attendanceRow?.check_out_time || '',
        lat: req.body.lat || '', lng: req.body.lng || '',
        note: req.body.note || '', photoPath,
        durationMinutes: attendanceRow?.work_duration_minutes
      });
    } catch (_) {}
    res.json({ success: true, message: 'Check-out berhasil!' });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-out: ' + e.message });
  }
});

// Get attendance history (API)
router.get('/api/attendance/history', requireTechSession, (req, res) => {
  try {
    const techId = req.session.techId;
    const limit = req.query.limit ? parseInt(req.query.limit) : 30;
    const history = annotateAttendancePhotos(attendanceSvc.getAttendanceHistory('technician', techId, limit));
    res.json({ success: true, data: history });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Helpers for GenieACS Server DB access inside Technician Portal
function getACSServers(id = null) {
    const builtinServer = genieacsApi.isBuiltinAcsEnabled() ? {
        id: 'builtin',
        name: 'Built-in ACS',
        url: 'local',
        location: 'Built-in TR-069 Server',
        status: 'active',
        device_count: (() => {
            try {
                return db.prepare('SELECT count(*) as count FROM acs_devices').get()?.count || 0;
            } catch (_) {
                return 0;
            }
        })()
    } : null;

    if (id === 'builtin') {
        return builtinServer ? [builtinServer] : [];
    }

    const legacyACS = getLegacyACS();
    const legacyServer = (legacyACS.acs_url && !isLocalAcsUrl(legacyACS.acs_url)) ? {
        id: 'legacy', 
        name: 'Default ACS', 
        url: legacyACS.acs_url, 
        username: legacyACS.acs_user, 
        password: legacyACS.acs_pass 
    } : null;

    if (id === 'legacy') return legacyServer ? [legacyServer] : [];

    let query = 'SELECT * FROM genieacs_servers';
    let params = [];
    if (id && id !== 'all') {
        query += ' WHERE id = ?';
        params.push(id);
        const row = db.prepare(query).get(params);
        if (!row) return [];
        if (isLocalAcsUrl(row.url)) return builtinServer ? [builtinServer] : [];
        return [row];
    }

    const rows = db.prepare(query).all(params);
    const allServers = [];
    const seenUrls = new Set();
    for (const srv of [builtinServer, legacyServer, ...rows]) {
        if (!srv) continue;
        if (srv.id !== 'builtin' && isLocalAcsUrl(srv.url)) continue;
        const key = String(srv.url || '').trim().replace(/\/+$/, '').toLowerCase();
        if (!key || seenUrls.has(key)) continue;
        seenUrls.add(key);
        allServers.push(srv);
    }
    return allServers;
}

function getLegacyACS() {
    return {
        acs_url: getSetting('genieacs_url', '') || process.env.GENIEACS_URL || '',
        acs_user: getSetting('genieacs_username', '') || process.env.GENIEACS_USERNAME || '',
        acs_pass: getSetting('genieacs_password', '') || process.env.GENIEACS_PASSWORD || ''
    };
}

function getAxiosConfig(server) {
    const config = {
        timeout: 15000,
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json'
        }
    };
    if (server.username && server.password) {
        config.auth = {
            username: server.username,
            password: server.password
        };
    }
    return config;
}

function normalizeUrl(url) {
    if (!url) return '';
    return url.endsWith('/') ? url.slice(0, -1) : url;
}

function toBool(value) {
    return value === true || value === 'true' || value === 'on' || value === 1 || value === '1';
}

function normalizeSelectionArray(value) {
    const items = Array.isArray(value) ? value : (value ? [value] : []);
    return Array.from(new Set(
        items.map(v => String(v || '').trim()).filter(Boolean)
    ));
}

function buildSingleParamTasks(parameterValues) {
    return (parameterValues || [])
        .filter(pv => Array.isArray(pv) && pv.length >= 2 && pv[0])
        .map(pv => ({
            name: 'setParameterValues',
            payload: { parameterValues: [pv] }
        }));
}

function buildTr069LanWlanBindings(lanPortsArray, wlanSsidsArray, options = {}) {
    const fullPaths = [];
    const lanShort = [];
    const wlanShort = [];

    for (const p of (lanPortsArray || [])) {
        const item = String(p || '').trim();
        if (item.startsWith('InternetGatewayDevice.')) {
            fullPaths.push(item);
            const m = item.match(/LANEthernetInterfaceConfig\.(\d+)/i);
            if (m) lanShort.push(`LAN${m[1]}`);
        } else {
            const num = item.replace(/\D/g, '');
            if (num) {
                fullPaths.push(`InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.${num}`);
                lanShort.push(`LAN${num}`);
            }
        }
    }

    for (const s of (wlanSsidsArray || [])) {
        const item = String(s || '').trim();
        if (item.startsWith('InternetGatewayDevice.')) {
            fullPaths.push(item);
            const m = item.match(/WLANConfiguration\.(\d+)/i);
            if (m) wlanShort.push(`SSID${m[1]}`);
        } else {
            const num = item.replace(/\D/g, '');
            if (num) {
                fullPaths.push(`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${num}`);
                wlanShort.push(`SSID${num}`);
            }
        }
    }

    // Khusus ZTE F670L: tambahkan WAN interface path ke interface binding jika tersedia
    if (options.wanInterfacePath) {
        fullPaths.push(options.wanInterfacePath);
    }

    const uniqueFullPaths = Array.from(new Set(fullPaths));
    return {
        fullPathsString: uniqueFullPaths.join(','),
        lanShortString: Array.from(new Set(lanShort)).join(','),
        wlanShortString: Array.from(new Set(wlanShort)).join(',')
    };
}

function buildBuiltinAddWanWorkflow({
    mode,
    parsedVlan,
    pppoeUser,
    pppoePass,
    dhcp,
    lanPorts,
    wlanSsids,
    configureWifi,
    wifiSsid24,
    wifiPass24,
    wifiSsid5,
    wifiPass5,
    wifiOpen24 = false,
    wifiOpen5 = false,
    manufacturer = '',
    model = '',
    wlanConfig
}) {
    const isPppoe = mode === 'pppoe';
    const connectionType = isPppoe ? 'WANPPPConnection' : 'WANIPConnection';
    const baseConnPath = `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.{{wanDeviceInstance}}.${connectionType}.{{wanConnectionInstance}}`;
    const followup = [];

    const mfg = String(manufacturer || '').toLowerCase();
    const mdl = String(model || '').toLowerCase();
    const isFiberhome = mfg.includes('fiberhome') || mfg.includes('fh') || mdl.includes('an5506') || mdl.includes('hg6');
    const isF670L = mdl.includes('f670');

    // 1. ConnectionType & Enable (sesuai petunjuk menambahkan_wan.txt)
    // Mode Bridge: PPPoE_Bridged pada slot PPP, IP_Bridged pada slot IP
    // Mode PPPoE: IP_Routed (atau PPPoE_Routed untuk Fiberhome)
    const connMode = isPppoe ? (isFiberhome ? 'PPPoE_Routed' : 'IP_Routed') : (isPppoe ? 'PPPoE_Bridged' : 'IP_Bridged');
    const baseParamValues = [
        [`${baseConnPath}.Enable`, true, 'xsd:boolean'],
        [`${baseConnPath}.ConnectionType`, connMode, 'xsd:string']
    ];

    if (isPppoe) {
        baseParamValues.push(
            [`${baseConnPath}.NATEnabled`, true, 'xsd:boolean'],
            [`${baseConnPath}.Username`, pppoeUser, 'xsd:string'],
            [`${baseConnPath}.Password`, pppoePass, 'xsd:string']
        );
    } else {
        baseParamValues.push(
            [`${baseConnPath}.NATEnabled`, false, 'xsd:boolean']
        );
    }

    // 2. ServiceList (INTERNET / TR069,INTERNET sesuai petunjuk menambahkan_wan.txt)
    const serviceList = isPppoe ? (isFiberhome ? 'TR069,INTERNET' : 'INTERNET') : 'INTERNET';
    baseParamValues.push(
        [`${baseConnPath}.ServiceList`, serviceList, 'xsd:string']
    );

    followup.push(...buildSingleParamTasks(baseParamValues));

    // 3. Port & Interface Binding (Format Full TR-069 Path sesuai petunjuk menambahkan_wan.txt)
    const lanPortsArray = normalizeSelectionArray(lanPorts);
    const wlanSsidsArray = normalizeSelectionArray(wlanSsids);
    const bindings = buildTr069LanWlanBindings(lanPortsArray, wlanSsidsArray, {
        wanInterfacePath: isF670L ? baseConnPath : null
    });

    const vendorParamValues = [];

    // ServiceList vendor variants
    vendorParamValues.push(
        [`${baseConnPath}.X_CMCC_ServiceList`, serviceList, 'xsd:string'],
        [`${baseConnPath}.X_CT-COM_ServiceList`, serviceList, 'xsd:string'],
        [`${baseConnPath}.X_CU_ServiceList`, serviceList, 'xsd:string'],
        [`${baseConnPath}.X_BROADCOM_COM_ServiceList`, serviceList, 'xsd:string']
    );

    // Multi-vendor Interface Binding
    if (bindings.fullPathsString) {
        vendorParamValues.push(
            [`${baseConnPath}.X_CMCC_LanInterface`, bindings.fullPathsString, 'xsd:string'],
            [`${baseConnPath}.X_CT-COM_LanInterface`, bindings.fullPathsString, 'xsd:string'],
            [`${baseConnPath}.X_CU_LanInterface`, bindings.fullPathsString, 'xsd:string'],
            [`${baseConnPath}.X_BROADCOM_COM_Default_Bind`, bindings.fullPathsString, 'xsd:string']
        );
    }

    if (mfg.includes('huawei')) {
        vendorParamValues.push(
            [`${baseConnPath}.X_HW_VLAN`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_HW_VLANID`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_HW_VLANMark`, true, 'xsd:boolean'],
            [`${baseConnPath}.X_HW_WANMode`, isPppoe ? 'WAN_PPPOE' : 'WAN_BRIDGE', 'xsd:string']
        );
        if (bindings.lanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_HW_LANBind`, bindings.lanShortString, 'xsd:string']);
        }
        if (bindings.wlanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_HW_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
        }
    } else if (mfg.includes('zte') || mfg.includes('ciot') || mfg.includes('cmdc')) {
        vendorParamValues.push(
            [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_ZTE_VLAN`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_CMCC_VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.X_CMCC_VLANMode`, 1, 'xsd:unsignedInt']
        );
        if (bindings.lanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_ZTE_LANBind`, bindings.lanShortString, 'xsd:string']);
        }
        if (bindings.wlanShortString) {
            vendorParamValues.push([`${baseConnPath}.X_ZTE_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
        }
    } else {
        vendorParamValues.push(
            [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
            [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt']
        );
    }

    followup.push(...buildSingleParamTasks(vendorParamValues));

    // 4. DHCP Server LAN
    followup.push({
        name: 'setParameterValues',
        payload: {
            parameterValues: [[
                'InternetGatewayDevice.LANDevice.1.LANHostConfigManagement.DHCPServerEnable',
                toBool(dhcp),
                'xsd:boolean'
            ]]
        }
    });

    const verifyNames = [
        `${baseConnPath}.Enable`,
        `${baseConnPath}.ConnectionType`,
        `${baseConnPath}.ExternalIPAddress`,
        `${baseConnPath}.Uptime`
    ];
    if (isPppoe) {
        verifyNames.push(`${baseConnPath}.Username`, `${baseConnPath}.NATEnabled`);
    }

    // 5. Wi-Fi (audit 32 #3): sandi kosong = keamanan lama
    // tidak disentuh (hanya SSID dikirim); BeaconType None
    // hanya bila WiFi terbuka dipilih eksplisit.
    const wifiBuilt = techAudit32.addWanWifiParamValues(wlanConfig, {
        configureWifi: toBool(configureWifi),
        wifiSsid24, wifiPass24, wifiOpen24,
        wifiSsid5, wifiPass5, wifiOpen5
    });
    const wifiParamValues = wifiBuilt.values;
    verifyNames.push(...wifiBuilt.verifyNames);
    followup.push(...buildSingleParamTasks(wifiParamValues));
    followup.push({
        name: 'getParameterValues',
        payload: {
            parameterNames: Array.from(new Set(verifyNames))
        }
    });

    return {
        name: 'addObject',
        objectName: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice',
        instanceVariable: 'wanDeviceInstance',
        followup: [{
            name: 'addObject',
            payload: {
                objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.{{wanDeviceInstance}}.${connectionType}`,
                instanceVariable: 'wanConnectionInstance',
                followup
            }
        }]
    };
}

function getNestedValue(obj, path) {
    try {
        const parts = path.split('.');
        let current = obj;
        for (const part of parts) {
            if (!current) return null;
            current = current[part];
        }
        if (current && typeof current === 'object') {
            if ('_value' in current) {
                let val = current._value;
                while (val && typeof val === 'object' && '_value' in val) {
                    val = val._value;
                }
                return (typeof val === 'object' && val !== null) ? null : val;
            }
            return null;
        }
        return current;
    } catch (e) {
        return null;
    }
}

// GET /tech/api/wifi-settings/:deviceId
router.get('/api/wifi-settings/:deviceId', requireTechSession, async (req, res) => {
    // Audit 22 #6: cek area sama perangkat lain SEBELUM ACS
    // dihubungi; gerbang absensi ditegakkan requireTechSession
    // (endpoint ini tidak lagi dikecualikan di atas).
    if (!checkTechTagAccess(req, req.params.deviceId)) {
        return res.status(403).json({ success: false, error: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }
    try {
        const { deviceId } = req.params;
        const { acsId } = req.query;
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.status(404).json({ success: false, message: 'ACS Server not found' });
        
        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        
        const response = await axios.get(`${baseUrl}/devices`, {
            ...getAxiosConfig(server),
            params: {
                query: JSON.stringify({ _id: deviceId }),
                projection: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration'
            }
        });
        
        const deviceData = Array.isArray(response.data) && response.data.length > 0 ? response.data[0] : null;
        if (!deviceData) return res.status(404).json({ success: false, message: 'Device not found' });
        
        const wlanConfig = deviceData.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration || {};
        const bands = [];
        
        // Return all SSID indices (1 to 8) that exist on the ONU
        for (let i = 1; i <= 8; i++) {
            if (wlanConfig[String(i)]) {
                bands.push({
                    index: String(i),
                    ssid: getNestedValue(wlanConfig[String(i)], 'SSID') || `SSID ${i}`,
                    band: techAudit32.wlanSlotBand(wlanConfig[String(i)]),
                    name: (() => { const b = techAudit32.wlanSlotBand(wlanConfig[String(i)]);
                        return b === '24' ? `Wi-Fi 2.4GHz (SSID ${i})`
                            : b === '5' ? `Wi-Fi 5GHz (SSID ${i})`
                            : `Wi-Fi SSID ${i} (band belum terbaca)`; })()
                });
            }
        }
        
        res.json({ success: true, bands });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /tech/api/add-wan/:deviceId
router.post('/api/add-wan/:deviceId', requireTechSession, async (req, res) => {
    // Audit 26 TINGGI: cek wilayah fail-closed SEBELUM ACS/
    // MikroTik dihubungi, sama wifi-settings/perangkat lain.
    // Teknisi terbatas hanya perangkat pelanggan areanya;
    // tak terpetakan ditolak. Tanpa batas area tetap boleh
    // provisioning perangkat belum terpetakan (tanpa auto-create
    // secret bebas, lihat di bawah).
    if (!checkTechTagAccess(req, req.params.deviceId)) {
        return res.status(403).json({ success: false, error: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }
    try {
        const { deviceId } = req.params;
        const {
            acsId,
            mode,
            vlanId,
            pppoeUser,
            pppoePass,
            pppoeProfile,
            autoCreateMikrotik,
            lanPorts,
            wlanSsids,
            configureWifi,
            wifiSsid24,
            wifiPass24,
            wifiSsid5,
            wifiPass5,
            dhcp
        } = req.body;
        
        // 1. Validasi awal
        const normalizedMode = String(mode || '').trim().toLowerCase();
        if (!['pppoe', 'bridge'].includes(normalizedMode)) {
            return res.json({ success: false, message: 'Mode WAN tidak valid' });
        }

        const parsedVlan = parseInt(vlanId, 10);
        if (isNaN(parsedVlan) || parsedVlan < 1 || parsedVlan > 4094) {
            return res.json({ success: false, message: 'VLAN ID tidak valid (harus 1-4094)' });
        }
        
        const trimmedPppoeUser = String(pppoeUser || '').trim();
        const trimmedPppoePass = String(pppoePass || '').trim();
        if (normalizedMode === 'pppoe' && (!trimmedPppoeUser || !trimmedPppoePass)) {
            return res.json({ success: false, message: 'Username dan password PPPoE wajib diisi untuk mode PPPoE' });
        }
        // Audit 32 #3: SSID maks 32 byte, sandi 8-63; sandi
        // kosong tidak membuka WiFi (keamanan lama utuh),
        // terbuka hanya pilihan eksplisit wifiOpen24/wifiOpen5.
        let wifi;
        try {
            wifi = techAudit32.validateAddWanWifi(req.body || {});
        } catch (e) {
            return res.json({ success: false, message: e.message });
        }
        
        const servers = getACSServers(acsId);
        if (servers.length === 0) return res.json({ success: false, message: 'ACS Server tidak ditemukan' });
        
        const server = servers[0];
        const baseUrl = normalizeUrl(server.url);
        const config = getAxiosConfig(server);
        
        // 2. Auto-create MikroTik (audit 26): teknisi biasa TIDAK
        // bisa membuat secret bebas (username/password/profile
        // pilihan sendiri = internet gratis profil apa pun).
        // Hanya untuk pelanggan terpetakan yang username PPPoE
        // + passwordnya persis tercatat di Billing, dan profile
        // DIPAKSA nama paket pelanggan itu (pppoeProfile kiriman
        // diabaikan), router pelanggan itu. Belum terpetakan/
        // belum ada paket/password tercatat = gagal tertutup,
        // minta Admin membuat secret lewat panel Admin/ACS.
        if (normalizedMode === 'pppoe' && toBool(autoCreateMikrotik)) {
            // Audit 32 #1: pemetaan hanya persis tag/PPPoE/MAC
            // utuh; prefix MAC/ambigu tidak jadi pelanggan.
            const mappedByDevice =
              techAudit32.exactCustomerForDeviceTag(db, deviceId);
            const mappedByUser =
              techAudit32.exactCustomerForDeviceTag(db, trimmedPppoeUser);
            const mapped = (!mappedByDevice.ambiguous && mappedByDevice.customer) ||
              (!mappedByUser.ambiguous && mappedByUser.customer) || null;
            const mappedUser = String(mapped?.pppoe_username || '').trim();
            const mappedPass = String(mapped?.pppoe_password ?? '');
            let pkg = null;
            try {
                pkg = mapped && mapped.package_id
                    ? db.prepare('SELECT id, name FROM packages WHERE id = ?').get(mapped.package_id)
                    : null;
            } catch (_) { pkg = null; }
            const forcedProfile = String(pkg?.name || '').trim();
            if (!mapped || mappedUser.toLowerCase() !== trimmedPppoeUser.toLowerCase() ||
                !mappedPass || mappedPass !== trimmedPppoePass || !forcedProfile) {
                return res.status(403).json({ success: false,
                    message: 'Auto-create PPPoE ditolak: perangkat/username belum terpetakan ke pelanggan berpaket dengan kredensial PPPoE tercatat di Billing. Minta Admin membuat secret PPPoE, atau petakan pelanggan + paketnya dulu. Provisioning WAN tanpa auto-create tetap bisa bila secret sudah dibuat Admin.' });
            }
            // Audit 29 #5: secret TIDAK dibuat di sini. Dulu
            // secret dibuat sebelum device dicek; device tidak
            // ditemukan/task gagal -> retry terkunci error
            // secret duplikat. Pembuatan ditunda sesudah device
            // terbukti ada (di bawah) dan memakai upsert.
            req._addWanSecret = {
                username: mappedUser,
                password: mappedPass,
                profile: forcedProfile,
                routerId: mapped.router_id || null
            };
        }
        
        // 3. Ambil data instansi WANConnectionDevice saat ini untuk menghitung nextInstance
        const getDeviceRes = await axios.get(`${baseUrl}/devices`, {
            ...config,
            params: {
                query: JSON.stringify({ _id: deviceId }),
                projection: '_id,_deviceId.Manufacturer,_deviceId._Manufacturer,_deviceId._ProductClass,_deviceId.ProductClass,InternetGatewayDevice.WANDevice.1.WANConnectionDevice,InternetGatewayDevice.LANDevice.1.WLANConfiguration'
            }
        });
        
        const deviceData = Array.isArray(getDeviceRes.data) && getDeviceRes.data.length > 0 ? getDeviceRes.data[0] : null;
        if (!deviceData) return res.json({ success: false, message: 'CPE/Device tidak ditemukan di GenieACS' });

        // Device terbukti ada: baru secret dibuat/di-upsert.
        // Retry sesudah task gagal aman (upsert, bukan duplikat).
        if (req._addWanSecret) {
            try {
                await mikrotikService.upsertPppoeSecret(
                    req._addWanSecret.routerId, {
                        name: req._addWanSecret.username,
                        password: req._addWanSecret.password,
                        profile: req._addWanSecret.profile
                    });
            } catch (mErr) {
                console.error('[TechAddWAN] Failed to create PPPoE Secret in MikroTik:', mErr.message);
                return res.json({ success: false, message: `Gagal membuat akun PPPoE di MikroTik: ${mErr.message}` });
            }
        }

        const manufacturer = (deviceData._deviceId?._Manufacturer || deviceData._deviceId?.Manufacturer || '').toLowerCase();
        const model = (deviceData._deviceId?._ProductClass || deviceData._deviceId?.ProductClass || '').toLowerCase();
        const wlanConfig = deviceData.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration || {};
        // Audit37 #5: band slot WLAN 1-8 terbaca dari modem;
        // band diminta yang slotnya tidak ada = SEBAGIAN jujur.
        const wifiPlan = techAudit32.addWanWifiParamValues(wlanConfig, wifi);
        const wifiFields = {
            wifiAppliedBands: wifiPlan.appliedBands,
            wifiMissingBands: wifiPlan.missingBands,
            wifiEnableBands: wifiPlan.enableBands || [],
            wifiUnknownEnableBands: wifiPlan.unknownEnableBands || [],
            wifiSlots: wifiPlan.slots
        };
        const wifiPartialMessage = (wifiPlan.partial
            ? ' Wi-Fi SEBAGIAN: band ' + wifiPlan.missingBands.join(', ') +
              ' tidak ada slotnya/bandnya belum terbaca di modem, ' +
              'SSID band itu TIDAK dikirim.'
            : '') + ((wifiPlan.enableBands || []).length
            ? ' Slot Wi-Fi band ' + wifiPlan.enableBands.join(', ') +
              ' tadinya mati (Enable=false), perintah menyalakan + ' +
              'verifikasi Enable ikut dikirim; bila task itu gagal ' +
              'hasil dilaporkan SEBAGIAN.'
            : '') + ((wifiPlan.unknownEnableBands || []).length
            ? ' Slot Wi-Fi band ' + wifiPlan.unknownEnableBands.join(', ') +
              ' status Enable-nya belum terbaca/konflik di modem, perintah menyalakan + ' +
              'verifikasi Enable ikut dikirim; bila task/verifikasi itu gagal ' +
              'hasil dilaporkan SEBAGIAN, WiFi band itu belum terbukti menyala.'
            : '');
        const isBuiltinServer = String(server.id || '').trim() === 'builtin' || baseUrl === 'local';
        // Audit 32 #4: retry memakai instance WAN yang sama
        // (username PPPoE sama / instance kosong setengah jadi /
        // bridge VLAN sama), bukan membuat instance baru terus.
        const wanConnObjEarly = deviceData.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice || {};
        const reusableWan = techAudit32.findReusableWanInstance(wanConnObjEarly, {
            mode: normalizedMode, pppoeUser: trimmedPppoeUser, parsedVlan
        });

        if (isBuiltinServer) {
            const task = buildBuiltinAddWanWorkflow({
                mode: normalizedMode,
                parsedVlan,
                pppoeUser: trimmedPppoeUser,
                pppoePass: trimmedPppoePass,
                dhcp,
                lanPorts,
                wlanSsids,
                configureWifi: wifi.configureWifi,
                wifiSsid24: wifi.wifiSsid24,
                wifiPass24: wifi.wifiPass24,
                wifiSsid5: wifi.wifiSsid5,
                wifiPass5: wifi.wifiPass5,
                wifiOpen24: wifi.wifiOpen24,
                wifiOpen5: wifi.wifiOpen5,
                manufacturer,
                model,
                wlanConfig
            });

            if (reusableWan) {
                // Retry idempoten: tulis ulang parameter ke
                // instance lama, jangan buat instance baru.
                const flatTasks = techAudit32.flattenAddWanWorkflow(
                    task, reusableWan.instance, reusableWan.connectionInstance);
                if (!reusableWan.hasConnection) {
                    flatTasks.unshift({ label: 'buat koneksi WAN', critical: true, payload: {
                        name: 'addObject',
                        objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${reusableWan.instance}.${normalizedMode === 'pppoe' ? 'WANPPPConnection' : 'WANIPConnection'}.`
                    } });
                }
                const sendResult = await techAudit32.sendAddWanTasksSequential(
                    (payload) => axios.post(
                        `${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`,
                        payload, config),
                    flatTasks);
                if (!sendResult.ok) {
                    return res.json({ success: false, partial: sendResult.partial || wifiPlan.partial,
                        ...wifiFields,
                        wanInstance: reusableWan.instance, reusedInstance: true,
                        sent: sendResult.sent, failed: sendResult.failed,
                        message: 'Add WAN ' + (sendResult.partial ? 'SEBAGIAN' : 'GAGAL') +
                            ' terkirim ke instance lama ' + reusableWan.instance +
                            ' (' + sendResult.failed.map((f) => f.label).join(', ') +
                            '). Ulangi provisioning yang sama.' + wifiPartialMessage });
                }
                return res.json({ success: !wifiPlan.partial,
                    partial: wifiPlan.partial, ...wifiFields,
                    wanInstance: reusableWan.instance,
                    reusedInstance: true, sent: sendResult.sent,
                    message: 'Add WAN ' + (wifiPlan.partial ? 'SEBAGIAN ' : '') +
                        'berhasil dikirim ulang ke instance WAN ' +
                        reusableWan.instance + ' yang sama (tidak membuat instance baru).' +
                        wifiPartialMessage });
            }
            await axios.post(`${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`, task, config);
            return res.json({ success: !wifiPlan.partial,
                partial: wifiPlan.partial, ...wifiFields,
                message: 'Workflow Add WAN built-in ' +
                    (wifiPlan.partial ? 'SEBAGIAN ' : '') +
                    'berhasil dikirim. Task akan mengikuti instance asli dari ONU.' +
                    wifiPartialMessage });
        }

        const wanConnObj = wanConnObjEarly;
        const existingKeys = Object.keys(wanConnObj).map(Number).filter(n => !isNaN(n));
        const nextInstance = reusableWan ? reusableWan.instance
            : (existingKeys.length > 0 ? Math.max(...existingKeys) + 1 : 2);
        const connectionType = normalizedMode === 'pppoe' ? 'WANPPPConnection' : 'WANIPConnection';
        const connectionInstance = reusableWan && reusableWan.hasConnection
            ? reusableWan.connectionInstance : 1;
        // Task fondasi dikumpulkan dulu, dikirim berurutan dan
        // ditunggu semua di bawah (audit 32 #4).
        const addWanTasks = [];
        if (!reusableWan) {
            addWanTasks.push({ label: 'buat instance WAN', critical: true, payload: {
                name: 'addObject',
                objectName: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.'
            } });
        }
        if (!reusableWan || !reusableWan.hasConnection) {
            addWanTasks.push({ label: 'buat koneksi WAN', critical: true, payload: {
                name: 'addObject',
                objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${nextInstance}.${connectionType}.`
            } });
        }

        const mfg = manufacturer.toLowerCase();
        const mdl = model.toLowerCase();
        const isFiberhome = mfg.includes('fiberhome') || mfg.includes('fh') || mdl.includes('an5506') || mdl.includes('hg6');
        const isF670L = mdl.includes('f670');

        const baseConnPath = `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${nextInstance}.${connectionType}.${connectionInstance}`;
        const coreParamValues = [];
        coreParamValues.push([`${baseConnPath}.Enable`, true, 'xsd:boolean']);

        // 1. ConnectionType, NAT, & Credentials (sesuai petunjuk menambahkan_wan.txt)
        if (normalizedMode === 'pppoe') {
            const connMode = isFiberhome ? 'PPPoE_Routed' : 'IP_Routed';
            coreParamValues.push(
                [`${baseConnPath}.ConnectionType`, connMode, 'xsd:string'],
                [`${baseConnPath}.NATEnabled`, true, 'xsd:boolean'],
                [`${baseConnPath}.Username`, trimmedPppoeUser, 'xsd:string'],
                [`${baseConnPath}.Password`, trimmedPppoePass, 'xsd:string']
            );
        } else {
            const bridgeMode = connectionType === 'WANPPPConnection' ? 'PPPoE_Bridged' : 'IP_Bridged';
            coreParamValues.push(
                [`${baseConnPath}.ConnectionType`, bridgeMode, 'xsd:string'],
                [`${baseConnPath}.NATEnabled`, false, 'xsd:boolean']
            );
        }

        // 2. ServiceList (INTERNET / TR069,INTERNET sesuai petunjuk menambahkan_wan.txt)
        const serviceList = normalizedMode === 'pppoe' ? (isFiberhome ? 'TR069,INTERNET' : 'INTERNET') : 'INTERNET';
        coreParamValues.push(
            [`${baseConnPath}.ServiceList`, serviceList, 'xsd:string']
        );

        addWanTasks.push({ label: 'parameter inti WAN', critical: true, payload: {
            name: 'setParameterValues',
            parameterValues: coreParamValues
        } });

        // 3. Port & Interface Binding (Format Full TR-069 Path sesuai petunjuk menambahkan_wan.txt)
        const lanPortsArray = normalizeSelectionArray(lanPorts);
        const wlanSsidsArray = normalizeSelectionArray(wlanSsids);
        const bindings = buildTr069LanWlanBindings(lanPortsArray, wlanSsidsArray, {
            wanInterfacePath: isF670L ? baseConnPath : null
        });

        const vendorParamValues = [];
        // ServiceList varian vendor
        vendorParamValues.push(
            [`${baseConnPath}.X_CMCC_ServiceList`, serviceList, 'xsd:string'],
            [`${baseConnPath}.X_CT-COM_ServiceList`, serviceList, 'xsd:string'],
            [`${baseConnPath}.X_CU_ServiceList`, serviceList, 'xsd:string'],
            [`${baseConnPath}.X_BROADCOM_COM_ServiceList`, serviceList, 'xsd:string']
        );

        // Binding multi-vendor (Full Path)
        if (bindings.fullPathsString) {
            vendorParamValues.push(
                [`${baseConnPath}.X_CMCC_LanInterface`, bindings.fullPathsString, 'xsd:string'],
                [`${baseConnPath}.X_CT-COM_LanInterface`, bindings.fullPathsString, 'xsd:string'],
                [`${baseConnPath}.X_CU_LanInterface`, bindings.fullPathsString, 'xsd:string'],
                [`${baseConnPath}.X_BROADCOM_COM_Default_Bind`, bindings.fullPathsString, 'xsd:string']
            );
        }

        // 4. VLAN Configuration & Vendor-Specific Binding
        if (mfg.includes('huawei')) {
            vendorParamValues.push(
                [`${baseConnPath}.X_HW_VLAN`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_HW_VLANID`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_HW_VLANMark`, true, 'xsd:boolean'],
                [`${baseConnPath}.X_HW_WANMode`, normalizedMode === 'pppoe' ? 'WAN_PPPOE' : 'WAN_BRIDGE', 'xsd:string']
            );
            if (bindings.lanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_HW_LANBind`, bindings.lanShortString, 'xsd:string']);
            }
            if (bindings.wlanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_HW_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
            }
        } else if (mfg.includes('zte') || mfg.includes('ciot') || mfg.includes('cmdc')) {
            vendorParamValues.push(
                [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_ZTE_VLAN`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_CMCC_VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.X_CMCC_VLANMode`, 1, 'xsd:unsignedInt']
            );
            if (bindings.lanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_ZTE_LANBind`, bindings.lanShortString, 'xsd:string']);
            }
            if (bindings.wlanShortString) {
                vendorParamValues.push([`${baseConnPath}.X_ZTE_SSIDBind`, bindings.wlanShortString, 'xsd:string']);
            }
        } else {
            vendorParamValues.push(
                [`${baseConnPath}.VLANIDMark`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANID`, parsedVlan, 'xsd:unsignedInt'],
                [`${baseConnPath}.VLANMode`, 1, 'xsd:unsignedInt']
            );
        }

        // Vendor params per-parameter: satu tidak didukung
        // tidak menggugurkan yang lain, tetapi kegagalannya
        // dicatat dan dilaporkan parsial (audit 32 #4).
        for (const pv of vendorParamValues) {
            addWanTasks.push({ label: 'parameter vendor ' + String(pv[0]).split('.').pop(), payload: {
                name: 'setParameterValues',
                parameterValues: [pv]
            } });
        }
        addWanTasks.push({ label: 'DHCP LAN', payload: {
            name: 'setParameterValues',
            parameterValues: [[`InternetGatewayDevice.LANDevice.1.LANHostConfigManagement.DHCPServerEnable`, toBool(dhcp), 'xsd:boolean']]
        } });

        // 5. Wi-Fi (audit 32 #3): sandi kosong = keamanan lama
        // utuh; terbuka hanya pilihan eksplisit.
        const wifiParamValues = wifiPlan.values;
        for (const wp of wifiParamValues) {
            addWanTasks.push({ label: 'WiFi ' + String(wp[0]).split('.').slice(-2).join('.'), payload: {
                name: 'setParameterValues',
                parameterValues: [wp]
            } });
        }
        // Audit41 #7: jalur ACS eksternal wajib antre
        // verifikasi getParameterValues (inti WAN + SSID/
        // Enable vendor WiFi) sama jalur built-in; refresh
        // saja bukan bukti parameter terpasang. Task ini
        // gagal = hasil SEBAGIAN di bawah, bukan sukses.
        addWanTasks.push({ label: 'verifikasi hasil provisioning', payload: {
            name: 'getParameterValues',
            parameterNames: Array.from(new Set([
                `${baseConnPath}.Enable`,
                `${baseConnPath}.ConnectionType`,
                `${baseConnPath}.ExternalIPAddress`,
                `${baseConnPath}.Uptime`,
                ...(normalizedMode === 'pppoe'
                    ? [`${baseConnPath}.Username`, `${baseConnPath}.NATEnabled`] : []),
                ...(wifiPlan.verifyNames || [])
            ]))
        } });
        addWanTasks.push({ label: 'refresh perangkat', payload: {
            name: 'refreshObject',
            objectName: ''
        } });

        // Audit 32 #4: TUNGGU semua task; gagal tidak ditelan.
        const sendResult = await techAudit32.sendAddWanTasksSequential(
            (payload) => axios.post(
                `${baseUrl}/devices/${encodeURIComponent(deviceId)}/tasks`,
                payload, config),
            addWanTasks);
        if (!sendResult.ok) {
            return res.json({
                success: false,
                partial: sendResult.partial || wifiPlan.partial,
                ...wifiFields,
                wanInstance: nextInstance,
                reusedInstance: Boolean(reusableWan),
                sent: sendResult.sent,
                failed: sendResult.failed,
                message: 'Add WAN ' + (sendResult.partial ? 'SEBAGIAN' : 'GAGAL') +
                    ' terkirim (' + sendResult.sent.length + ' berhasil, ' +
                    sendResult.failed.length + ' gagal: ' +
                    sendResult.failed.map((f) => f.label).join(', ') +
                    '). WAN belum tentu jadi; ulangi provisioning yang sama, instance WAN ' +
                    nextInstance + ' yang sama akan dipakai lagi.' +
                    wifiPartialMessage
            });
        }
        res.json({ success: !wifiPlan.partial,
            partial: wifiPlan.partial, ...wifiFields,
            wanInstance: nextInstance,
            reusedInstance: Boolean(reusableWan),
            sent: sendResult.sent,
            message: (wifiPlan.partial
                ? 'Antrean tugas Add WAN SEBAGIAN terkirim ke GenieACS.'
                : 'Semua antrean tugas Add WAN (dan Wi-Fi) + verifikasi getParameterValues berhasil dikirimkan ke GenieACS; hasil akhir menunggu modem menjalankan antrean itu.') +
                wifiPartialMessage });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router._buildBuiltinAddWanWorkflow = buildBuiltinAddWanWorkflow;
module.exports = router;
