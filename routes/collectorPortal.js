const express = require('express');
const moneyPolicy = require('../utils/moneyRolePolicy');
const router = express.Router();
const { getSetting, getCurrentDateInTimezone, getSettings, formatDateLocal, getNowLocal, formatTimeLocal, parseDateInTimezone } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const db = require('../config/database');
const billingSvc = require('../services/billingService');
const customerSvc = require('../services/customerService');
const adminSvc = require('../services/adminService');
const auditTrail = require('../services/auditTrailService');
const securityWatchdog = require('../services/securityWatchdogService');
const receivablePeriod = require('../utils/receivablePeriod');
const attendanceSvc = require('../services/attendanceService');
const pdfSvc = require('../services/pdfInvoiceService');
const whatsappService = require('../services/whatsappService');
const { uploadAttendance, verifyAttendanceImageFile, removeAttendanceFile, annotateAttendancePhotos } = require('../middleware/attendanceUpload');
const { validateAttendanceGps, formatAttendanceDuration } = require('../utils/attendanceRules');
const { logoutRoles, preservedRoleData, stampSessionCredential,
  revokeStaleSessionRoles } = require('../utils/roleSession');
const attendanceSelfie = require('../utils/attendanceSelfie');
const crypto = require('crypto');
const moneyIdemStore = moneyPolicy.createDbIdempotencyStore(db);
const fs = require('fs');

// Selfie web kolektor sama ketatnya dengan teknisi: waktu ambil
// segar + akun cocok + berkas/cap waktu belum pernah dipakai.
function validateCollectorSelfie(req, collectorId) {
  const meta = attendanceSelfie.validateSelfieMeta({
    capturedAt: req.body?.photoCapturedAt,
    photoAccountId: req.body?.photoAccountId,
    accountId: collectorId
  });
  const sha256 = crypto.createHash('sha256')
    .update(verifyAttendanceImageFile(req.file)).digest('hex');
  attendanceSelfie.assertSelfieNotReused(db, {
    sha256, capturedAtText: meta.capturedAtText,
    employeeType: 'collector', employeeId: collectorId
  });
  return { sha256, capturedAtText: meta.capturedAtText };
}
function notifyCollectorAttendance(row, action, req) {
  if (!row) return;
  try { require('../services/adminNotifyService').notifyAttendance(row, action); } catch (_) {}
  try {
    require('../services/techWaNotifyService').notifyAttendance({
      attendanceId: Number(row.id),
      type: action === 'in' ? 'checkin' : 'checkout',
      employeeType: 'collector', employeeName: row.employee_name,
      techName: row.employee_name,
      time: action === 'in' ? row.check_in_time : row.check_out_time,
      lat: req.body.lat || '', lng: req.body.lng || '',
      note: req.body.note || '',
      photoPath: '/uploads/attendance/' + req.file.filename,
      durationMinutes: row.work_duration_minutes
    });
  } catch (_) {}
}

function requireCollectorSession(req, res, next) {
  revokeStaleSessionRoles(req.session, ['collector']);
  if (req.session && req.session.isCollector && req.session.collectorId) return next();
  return res.redirect('/collector/login');
}

function company() {
  return getSetting('company_header', 'GobesNet');
}

function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.settings = getSettings();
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

router.get('/login', (req, res) => {
  revokeStaleSessionRoles(req.session, ['collector']);
  if (req.session && req.session.isCollector) return res.redirect('/collector');
  res.render('collector/login', { title: 'Login Kolektor', company: company(), error: null });
});

router.post('/login', loginRateLimiter, express.urlencoded({ extended: true }), async (req, res) => {
  if (securityWatchdog.isIpBlocked(req.ip)) return res.render('collector/login', { title: 'Login Kolektor', company: company(), error: 'Terlalu banyak percobaan login gagal. Coba lagi nanti.' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const collector = adminSvc.authenticateCollector(username, password);
  if (collector) {
    // Session fixation: ID sesi baru sesudah login berhasil,
    // peran lain di browser sama dipertahankan.
    const preserved = preservedRoleData(req.session, ['collector']);
    await new Promise((resolve) => {
      if (req.session && typeof req.session.regenerate === 'function') {
        req.session.regenerate(() => resolve());
      } else resolve();
    });
    Object.assign(req.session, preserved);
    req.session.isCollector = true;
    req.session.collectorId = collector.id;
    req.session.collectorName = collector.name;
    req.session.collectorUsername = collector.username;
    req.session.collectorArea = collector.area || '';
    stampSessionCredential(req.session, 'collector', collector.id);
    return res.redirect('/collector');
  }
  Promise.resolve(securityWatchdog.recordAppLoginAttempt({ type: 'collector', username: String(username).slice(0, 64), ip: req.ip, success: false, userAgent: req.headers['user-agent'] || '' })).catch(() => {});
  return res.render('collector/login', { title: 'Login Kolektor', company: company(), error: 'Username atau password salah!' });
});

// POST saja + CSRF Origin/Referer global (audit putaran 24).
router.post('/logout', (req, res) => {
  logoutRoles(req, res, ['collector'], '/collector/login');
});

// ─── COLLECTOR ATTENDANCE ────────────────────────────────────────────────────
router.get('/attendance', requireCollectorSession, (req, res) => {
  try {
    const collectorId = req.session.collectorId;
    const collectorName = req.session.collectorName;
    
    const todayAttendance = annotateAttendancePhotos(attendanceSvc.getTodayAttendance('collector', collectorId));
    const history = annotateAttendancePhotos(attendanceSvc.getAttendanceHistory('collector', collectorId, 10));
    
    const now = getCurrentDateInTimezone();
    const summary = attendanceSvc.getMonthlyAttendanceSummary(
      'collector', 
      collectorId, 
      now.getFullYear(), 
      now.getMonth() + 1
    );
    
    res.render('collector/attendance', {
      title: 'Absensi',
      company: company(),
      activePage: 'attendance',
      collectorName,
      collectorId,
      todayAttendance,
      history,
      summary,
      msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat absensi: ' + e.message };
    res.redirect('/collector');
  }
});

router.post('/attendance/checkin', requireCollectorSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const collectorId = req.session.collectorId;
    const collectorName = req.session.collectorName;

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-in wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    // Sesudah check-out boleh check-in lagi (sama API/APK).
    if (today && today.status !== 'checked_out') {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah melakukan check-in hari ini' });
    }
    
    const gps = validateAttendanceGps(req.body || {});
    const locCheckCollector = attendanceSvc.validateLocation(String(gps.lat), String(gps.lng));
    if (!locCheckCollector.valid) throw new Error(locCheckCollector.message);
    const selfie = validateCollectorSelfie(req, collectorId);
    const result = attendanceSvc.checkIn({
      employee_type: 'collector',
      employee_id: collectorId,
      employee_name: collectorName,
      lat: String(gps.lat),
      lng: String(gps.lng),
      note: req.body.note || '',
      photo: '/uploads/attendance/' + req.file.filename,
      photoSha256: selfie.sha256,
      photoCapturedAt: selfie.capturedAtText
    });
    const savedIn = db.prepare('SELECT * FROM attendance WHERE id = ?').get(Number(result.lastInsertRowid));
    notifyCollectorAttendance(savedIn, 'in', req);

    res.json({ success: true, message: 'Check-in berhasil!',
      id: Number(result.lastInsertRowid),
      status: savedIn ? savedIn.status : 'checked_in',
      checkInTime: savedIn ? savedIn.check_in_time : null,
      checkOutTime: savedIn ? (savedIn.check_out_time || null) : null });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-in: ' + e.message });
  }
});

router.post('/attendance/checkout', requireCollectorSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const collectorId = req.session.collectorId;

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-out wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    if (!today) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda belum check-in hari ini' });
    }
    
    if (today.status === 'checked_out') {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah check-out hari ini' });
    }
    
    const gps = validateAttendanceGps(req.body || {});
    const locCheckCollector = attendanceSvc.validateLocation(String(gps.lat), String(gps.lng));
    if (!locCheckCollector.valid) throw new Error(locCheckCollector.message);
    const selfie = validateCollectorSelfie(req, collectorId);
    attendanceSvc.checkOut(today.id, {
      lat: String(gps.lat),
      lng: String(gps.lng),
      note: req.body.note || '',
      photo: '/uploads/attendance/' + req.file.filename,
      photoSha256: selfie.sha256,
      photoCapturedAt: selfie.capturedAtText
    });
    const savedOut = db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id);
    notifyCollectorAttendance(savedOut, 'out', req);

    res.json({ success: true, message: 'Check-out berhasil!',
      id: Number(today.id),
      status: savedOut ? savedOut.status : 'checked_out',
      checkInTime: savedOut ? savedOut.check_in_time : null,
      checkOutTime: savedOut ? savedOut.check_out_time : null });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-out: ' + e.message });
  }
});

router.get('/', requireCollectorSession, (req, res) => {
  const now = new Date();
  const monthRaw = Number(req.query.month || (now.getMonth() + 1));
  const month = Number.isInteger(monthRaw) && monthRaw >= 1 && monthRaw <= 12
    ? monthRaw : (now.getMonth() + 1);
  const yearRaw = Number(req.query.year || now.getFullYear());
  const year = Number.isInteger(yearRaw) && yearRaw >= now.getFullYear() - 2 &&
    yearRaw <= Math.max(2040, now.getFullYear() + 14) ? yearRaw : now.getFullYear();
  const status = String(req.query.status || 'all').trim().toLowerCase(); // all, unpaid, paid
  const search = String(req.query.search || '').trim();
  const scope = String(req.query.scope || '').trim().toLowerCase(); // today, unpaid, isolir, multi, all
  const todayDay = now.getDate();

  const collectorId = Number(req.session.collectorId || 0);
  const collectorObj = db.prepare('SELECT id, area FROM collectors WHERE id = ?').get(collectorId);
  const collectorArea = String(collectorObj?.area || req.session.collectorArea || '').trim();
  req.session.collectorArea = collectorArea;

  const { where: collectorWhere, params: collectorParams } = customerSvc.getCollectorCustomerWhere(collectorObj, 'c');
  
  let q = `
    SELECT c.id as customer_id,
           c.name as customer_name,
           c.phone as customer_phone,
           c.address as customer_address,
           c.area as customer_area,
           c.pppoe_username,
           c.genieacs_tag,
           c.connection_type,
           c.static_ip,
           c.status as customer_status,
           c.install_date,
           c.isolate_day,
           c.lat, c.lng,
           c.collector_id,
           p.name as package_name,
           p.price as package_price,
           r.name as router_name,
           i.id as invoice_id,
           i.status as invoice_status,
           i.amount as invoice_amount,
           i.period_month,
           i.period_year
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN routers r ON c.router_id = r.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
    WHERE ${collectorWhere}
  `;
  const params = [month, year, ...collectorParams];

  if (scope === 'today') {
    q += ' AND c.isolate_day = ?';
    params.push(todayDay);
  } else if (scope === 'isolir') {
    // Audit44 integrasi: alias isolir legacy sama kartu/API.
    q += " AND LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir')";
  } else if (scope === 'unpaid') {
    q += " AND LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid'";
  } else if (scope === 'no_invoice') {
    q += ' AND i.id IS NULL';
  } else if (scope === 'paid') {
    q += " AND LOWER(TRIM(COALESCE(i.status,''))) IN ('paid','lunas')";
  } else if (scope === 'multi') {
    q += `
      AND c.id IN (
        SELECT customer_id FROM invoices
        WHERE LOWER(TRIM(COALESCE(status, ''))) = 'unpaid' AND (period_year*12+period_month) <= (CAST(strftime('%Y', NOW_LOCAL()) AS INTEGER)*12+CAST(strftime('%m', NOW_LOCAL()) AS INTEGER))
        GROUP BY customer_id
        HAVING COUNT(1) > 1
      )
    `;
  }

  if (status === 'unpaid') {
    q += " AND LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid'";
  } else if (status === 'no_invoice') {
    q += ' AND i.id IS NULL';
  } else if (status === 'paid') {
    q += " AND LOWER(TRIM(COALESCE(i.status,''))) IN ('paid','lunas')";
  }

  if (search) {
    q += ' AND (c.name LIKE ? OR c.phone LIKE ? OR c.area LIKE ? OR c.genieacs_tag LIKE ? OR c.pppoe_username LIKE ?)';
    const like = `%${search}%`;
    params.push(like, like, like, like, like);
  }
  const listTotal = Number(db.prepare(
    'SELECT COUNT(*) AS c FROM (' + q + ')').get(...params)?.c || 0);
  q += ' ORDER BY c.name ASC, c.id DESC LIMIT 500';
  const list = db.prepare(q).all(...params);
  const listMeta = moneyPolicy.paginationMeta(listTotal, list.length);

  const summaryPeriod = db.prepare(`
    SELECT
      COUNT(DISTINCT c.id) as total_customer_count,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' THEN 1 ELSE 0 END) as unpaid_count,
      SUM(CASE WHEN i.id IS NULL THEN 1 ELSE 0 END) as no_invoice_count,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' THEN COALESCE(i.amount, 0) ELSE 0 END) as unpaid_total,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' AND c.isolate_day=? THEN 1 ELSE 0 END) as today_count,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' AND c.isolate_day=? THEN COALESCE(i.amount, 0) ELSE 0 END) as today_total,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir') THEN 1 ELSE 0 END) as isolir_count,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir') THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as isolir_total
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month=? AND i.period_year=?
    WHERE ${collectorWhere}
  `).get(todayDay, todayDay, month, year, ...collectorParams) || {};

  const summaryMulti = db.prepare(`
    SELECT
      COUNT(1) as multi_customer_count,
      SUM(x.cnt) as multi_invoice_count,
      SUM(x.total_amount) as multi_total
    FROM (
      SELECT i.customer_id, COUNT(1) as cnt, SUM(i.amount) as total_amount
      FROM invoices i
      JOIN customers c ON i.customer_id = c.id
      WHERE LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' AND (i.period_year*12+i.period_month) <= (CAST(strftime('%Y', NOW_LOCAL()) AS INTEGER)*12+CAST(strftime('%m', NOW_LOCAL()) AS INTEGER))
        AND ${collectorWhere}
      GROUP BY i.customer_id
      HAVING COUNT(1) > 1
    ) x
  `).get(...collectorParams) || {};

  const summary = { ...summaryPeriod, ...summaryMulti };

  const customerIds = list.map(c => Number(c?.customer_id || 0)).filter(n => Number.isFinite(n) && n > 0);
  const pendingMap = new Map();
  if (customerIds.length > 0) {
    const placeholders = customerIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT r.*
      FROM collector_payment_requests r
      WHERE r.customer_id IN (${placeholders})
      ORDER BY r.id DESC
    `).all(...customerIds);
    for (const r of rows) {
      const cid = Number(r.customer_id || 0);
      const invId = Number(r.invoice_id || 0);
      if (invId > 0 && !pendingMap.has('inv_' + invId)) pendingMap.set('inv_' + invId, r);
      if (cid > 0 && !pendingMap.has('cust_' + cid)) pendingMap.set('cust_' + cid, r);
    }
  }

  const myReqs = db.prepare(`
    SELECT r.*, i.period_month, i.period_year, i.amount as invoice_amount, c.name as customer_name, c.phone as customer_phone
    FROM collector_payment_requests r
    JOIN invoices i ON i.id = r.invoice_id
    JOIN customers c ON c.id = r.customer_id
    WHERE r.collector_id = ?
    ORDER BY r.id DESC
    LIMIT 60
  `).all(collectorId);

  res.render('collector/dashboard', {
    title: 'Dashboard Kolektor',
    company: company(),
    month,
    year,
    status,
    search,
    scope,
    todayDay,
    summary,
    invoices: list,
    pendingMap,
    myReqs,
    meta: listMeta,
    myReqsMeta: moneyPolicy.paginationMeta(
      Number(db.prepare('SELECT COUNT(*) AS c FROM collector_payment_requests WHERE collector_id = ?')
        .get(collectorId)?.c || 0), myReqs.length),
    msg: flashMsg(req)
  });
});

router.post('/payment-request', requireCollectorSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    // Audit35 integrasi: pengajuan/pembayaran kolektor ditolak
    // selama maintenance, sebelum invoice/pengajuan dibuat.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembayaran kolektor');
    // Audit45 #5: ID/periode ketat — true/[1]/'1e2'/'1.0' tidak
    // berubah jadi tagihan/pelanggan/periode lain lewat Number().
    const strictId45 = require('../utils/moneyStatus').strictPositiveId44;
    const optId45 = (v) => (v === undefined || v === null || v === '' || v === 0 || v === '0')
      ? 0 : (strictId45(v) ?? -1);
    let invoiceId = optId45(req.body.invoice_id);
    const customerId = optId45(req.body.customer_id);
    const now = new Date();
    const m = req.body.month ? (strictId45(req.body.month) ?? -1) : (now.getMonth() + 1);
    const y = req.body.year ? (strictId45(req.body.year) ?? -1) : now.getFullYear();
    const note = String(req.body.note || '').trim();

    // 1) Kolektor + periode wajar DULU, sebelum invoice dibuat.
    const collectorId = Number(req.session.collectorId || 0);
    const collector = db.prepare('SELECT id, name, username, area, auto_approve FROM collectors WHERE id = ?').get(collectorId);
    if (!collector) throw new Error('Data kolektor tidak valid');
    if (!Number.isInteger(m) || m < 1 || m > 12 ||
        !Number.isInteger(y) || y < now.getFullYear() - 2 || y > now.getFullYear() + 1) {
      throw new Error('Periode tagihan tidak wajar. Pilih bulan/tahun yang benar.');
    }
    if ((!Number.isSafeInteger(invoiceId) || invoiceId < 0) ||
        (!Number.isSafeInteger(customerId) || customerId < 0) ||
        (!invoiceId && !customerId)) {
      throw new Error('Tagihan / pelanggan tidak valid');
    }

    // 2) Pelanggan + wilayah DULU. Invoice belum dibuat di sini.
    let inv = invoiceId ? billingSvc.getInvoiceById(invoiceId) : null;
    if (invoiceId && !inv) throw new Error('Tagihan tidak ditemukan');
    const targetCustomerId = inv ? Number(inv.customer_id) : customerId;
    if (inv && customerId && Number(inv.customer_id) !== customerId) {
      throw new Error('Tagihan bukan milik pelanggan tersebut');
    }
    const customer = customerSvc.getCustomerById(targetCustomerId);
    if (!customer) throw new Error('Data pelanggan tidak ditemukan');
    if (!customerSvc.canCollectorAccessCustomer(collector, customer)) {
      throw new Error('Akses ditolak: Pelanggan tidak berada di wilayah tugas Anda');
    }

    // 3) Invoice periode itu: pakai yang ada; buat hanya sesudah
    // wilayah + periode + harga paket terbukti wajar.
    if (!inv) {
      inv = db.prepare(`SELECT * FROM invoices
        WHERE customer_id = ? AND period_month = ? AND period_year = ?
        ORDER BY id ASC LIMIT 1`).get(targetCustomerId, m, y) || null;
    }
    if (inv && (Number(inv.period_month) !== m || Number(inv.period_year) !== y) && !invoiceId) {
      throw new Error('Periode tagihan tidak cocok');
    }
    if (!inv) {
      const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
      if (!pkg || moneyPolicy.parsePositiveIntMoney(pkg.price) === null) {
        throw new Error('Paket/harga pelanggan belum terbaca; tagihan tidak dibuat. Minta Admin memeriksa paket.');
      }
      const genResult = billingSvc.generateInvoiceForCustomer(targetCustomerId, m, y);
      invoiceId = Number(genResult.invoiceId || 0);
      inv = invoiceId ? billingSvc.getInvoiceById(invoiceId) : null;
      if (!inv) throw new Error('Tagihan gagal dibuat');
    }
    invoiceId = Number(inv.id);

    // 4) Status persis unpaid + nominal integer positif.
    const guard = moneyPolicy.invoicePayableGuard(inv, { expectedCustomerId: targetCustomerId });
    if (!guard.ok) {
      throw new Error(guard.alreadyPaid ? 'Tagihan sudah lunas' : guard.message);
    }
    const amount = guard.amount;
    const collectorName = String(req.session.collectorName || collector.name || '').trim();
    const collectorUsername = String(req.session.collectorUsername || collector.username || '').trim();
    const collectorLabel = `Kolektor ${collectorName}${collectorUsername ? ` (@${collectorUsername})` : ''}`;

    if (require('../utils/moneyStatus').isMoneyBooleanTrue(collector.auto_approve)) { // Audit45 #2
      // Auto-approve atomik: klaim pending unik + approval service
      // yang sama dengan web/API. Klik dobel: klaim kedua gagal
      // sebelum efek, WA/flash hanya dari changes nyata.
      let approved = null;
      billingSvc.withDeferredPaidEffects(() => db.transaction(() => {
        const ins = db.prepare(`
          INSERT INTO collector_payment_requests
            (collector_id, invoice_id, customer_id, amount, note, status)
          SELECT ?, ?, ?, ?, ?, 'pending'
          WHERE NOT EXISTS (
            SELECT 1 FROM collector_payment_requests
            WHERE invoice_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending')`)
          .run(collectorId, invoiceId, targetCustomerId, amount, note, invoiceId);
        if (!ins.changes) {
          throw new Error('Tagihan ini sudah diajukan dan masih menunggu approval');
        }
        approved = billingSvc.approveCollectorPaymentRequest({
          requestId: Number(ins.lastInsertRowid),
          actorRole: 'system', actorName: 'Auto-Approve',
          note: 'Otomatis disetujui (kolektor setting aktif)' + (note ? ' | ' + note : '')
        });
      })());
      if (!approved || approved.changes !== 1) throw new Error('Pembayaran belum tercatat lunas');

      let unisolatedText = '';
      const freshCustomer = customerSvc.getCustomerById(targetCustomerId);
      if (freshCustomer && ['suspended','isolated','isolir','terisolir'].includes(String(freshCustomer.status || '').trim().toLowerCase())) { // Audit44 #7
        const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid' AND (period_year < CAST(strftime('%Y','now','localtime') AS INTEGER) OR (period_year = CAST(strftime('%Y','now','localtime') AS INTEGER) AND period_month <= CAST(strftime('%m','now','localtime') AS INTEGER)))").get(targetCustomerId)?.cnt || 0;
        if (unpaidCount === 0) {
          try {
            const act42 = require('../utils/activateResult')
              .interpretActivateResult(
                await customerSvc.activateCustomer(freshCustomer.id));
            unisolatedText = act42.ok
              ? ' dan layanan pelanggan di-unisolate'
              : require('../utils/activateResult')
                  .activateWarningText(act42);
          } catch (actErr) {
            logger.error(`[Collector Auto-Approve] Failed to auto-activate customer ${freshCustomer.id}:`, actErr);
          }
        }
      }
      // WA pelanggan hanya sesudah lunas nyata (admin via
      // notifyPaymentAdmin di markAsPaid).
      if (freshCustomer && freshCustomer.phone) {
        try {
          const allSettings = getSettings();
          const appUrl = (allSettings.public_base_url || '').replace(/\/$/, '');
          const template = db.getAppSetting('whatsapp_payment_success_message', '');
          const msg = whatsappService.formatPaymentSuccessMessage({
            customerName: freshCustomer.name,
            invoiceId: inv.id,
            customerUsername: freshCustomer.pppoe_username || freshCustomer.id || '-',
            packageName: freshCustomer.package_name || '-',
            periodMonth: inv.period_month,
            periodYear: inv.period_year,
            amount,
            paymentMethod: collectorLabel,
            paidAt: new Date(),
            companyName: allSettings.company_header || 'GOBESNET',
            companyPhone: allSettings.company_phone || '',
            portalUrl: appUrl ? `${appUrl}/customer` : '',
            customTemplate: template
          });
          const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
          if (whatsappStatus && whatsappStatus.connection === 'open') {
            await sendWA(freshCustomer.phone, msg, { category: 'payment', recipientRole: 'customer', customerName: freshCustomer.name || '', customerContext: 'payment_success' });
          }
        } catch (e) {
          logger.error('Failed to send WA notification for auto-approved collector payment:', e);
        }
      }
      req.session._msg = { type: 'success', text: `Pembayaran berhasil diproses, tagihan lunas${unisolatedText}. <a href="/collector/invoice/${invoiceId}/print-thermal" target="_blank" class="btn btn-sm btn-dark ms-2 fw-bold"><i class="bi bi-printer"></i> Cetak Struk (Bluetooth Thermal)</a>` };
    } else {
      // Klaim pending atomik satu statement (unique guard setara
      // idempotency): submit dobel tidak membuat dua pengajuan.
      const ins = db.prepare(`
        INSERT INTO collector_payment_requests
          (collector_id, invoice_id, customer_id, amount, note, status)
        SELECT ?, ?, ?, ?, ?, 'pending'
        WHERE NOT EXISTS (
          SELECT 1 FROM collector_payment_requests
          WHERE invoice_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending')`)
        .run(collectorId, invoiceId, targetCustomerId, amount, note, invoiceId);
      if (!ins.changes) {
        throw new Error('Tagihan ini sudah pernah diajukan dan masih menunggu approval');
      }
      req.session._msg = { type: 'success', text: 'Berhasil. Status pembayaran menunggu approval Admin/Kasir.' };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + (e.message || String(e)) };
  }
  const qs = new URLSearchParams();
  if (req.body.month) qs.set('month', String(req.body.month));
  if (req.body.year) qs.set('year', String(req.body.year));
  if (req.body.status) qs.set('status', String(req.body.status));
  if (req.body.search) qs.set('search', String(req.body.search));
  const suffix = qs.toString() ? ('?' + qs.toString()) : '';
  res.redirect('/collector' + suffix);
});

// ─── THERMAL RECEIPT PRINT ROUTE (58mm/80mm Bluetooth Printer) ───────────────
router.get('/invoice/:id/print-thermal', requireCollectorSession, (req, res) => {
  try {
    const invoiceId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const invoice = billingSvc.getInvoiceById(invoiceId);
    if (!invoice) return res.status(404).send('Invoice tidak ditemukan');

    const customer = customerSvc.getCustomerById(invoice.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

    const collectorId = Number(req.session.collectorId || 0);
    const collectorObj = db.prepare('SELECT id, area FROM collectors WHERE id = ?').get(collectorId);
    if (!customerSvc.canCollectorAccessCustomer(collectorObj, customer)) {
      return res.status(403).send('Akses ditolak: Pelanggan bukan di wilayah tugas Anda');
    }
    // Struk LUNAS hanya untuk tagihan paid/lunas + nominal terbaca.
    if (!moneyPolicy.isPaidInvoiceStatus(invoice.status) ||
        moneyPolicy.parsePositiveIntMoney(invoice.amount) === null) {
      return res.status(409).send('BELUM LUNAS — tagihan #' + invoice.id +
        ' periode ' + moneyPolicy.periodLabel(invoice.period_month, invoice.period_year) +
        ' belum lunas (status: ' + String(invoice.status || 'belum terbaca') +
        '). Struk lunas tidak dicetak.');
    }

    const settings = getSettings();

    res.render('collector/print_thermal', {
      invoice,
      customer,
      settings,
      company: company(),
      collectorName: req.session.collectorName || 'Kolektor',
      formatDateLocal,
      formatTimeLocal,
      getNowLocal
    });
  } catch (e) {
    res.status(500).send('Error: ' + e.message);
  }
});

// ─── SEND INVOICE PDF VIA WHATSAPP ROUTE ──────────────────────────────────────
router.post('/invoice/:id/send-pdf-wa', requireCollectorSession, async (req, res) => {
  try {
    const invoiceId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const inv = billingSvc.getInvoiceById(invoiceId);
    if (!inv) return res.json({ success: false, message: 'Invoice tidak ditemukan' });

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer || !customer.phone) return res.json({ success: false, message: 'Nomor HP pelanggan tidak valid' });

    const collectorId = Number(req.session.collectorId || 0);
    const collectorObj = db.prepare('SELECT id, area FROM collectors WHERE id = ?').get(collectorId);
    if (!customerSvc.canCollectorAccessCustomer(collectorObj, customer)) {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Pelanggan bukan di wilayah tugas Anda' });
    }

    if (!moneyPolicy.isPaidInvoiceStatus(inv.status) ||
        moneyPolicy.parsePositiveIntMoney(inv.amount) === null) {
      return res.status(409).json({ success: false,
        message: 'BELUM LUNAS — invoice periode ' +
          moneyPolicy.periodLabel(inv.period_month, inv.period_year) +
          ' belum lunas, PDF lunas tidak dikirim.' });
    }
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    const idemScope = idemKey
      ? 'collector-send-pdf-wa:' + collectorId + ':' + invoiceId + ':' + idemKey : '';
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, String(invoiceId));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') {
        return res.status(409).json({ success: false, message: 'PDF sedang dikirim. Jangan kirim lagi.' });
      }
      if (claim.state === 'conflict') {
        return res.status(409).json({ success: false, message: 'Form berubah. Muat ulang.' });
      }
      moneyIdemStore.beginEffect(idemScope);
    }
    const settings = getSettings();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);
    const filename = `Invoice_INV-${String(inv.id).padStart(4, '0')}.pdf`;
    const caption = `🧾 *FAKTUR / INVOICE LUNAS*\n\nYth. Bpk/Ibu *${customer.name}*,\nBerikut kami lampirkan dokumen Invoice LUNAS periode ${moneyPolicy.periodLabel(inv.period_month, inv.period_year)}.\n\nTerima kasih atas pembayaran Anda.`;

    // Audit 26 #1/#2: detailed (uncertain tidak diratakan jadi
    // false/proven) + kategori payment (PDF lunas lolos jam
    // tenang, dedupe uncertain per invoice).
    const waBot = await import('../services/whatsappBot.mjs');
    const result = await waBot.sendWADocumentDetailed(customer.phone, pdfBuffer, filename, caption, 'application/pdf', { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'payment_success', dedupeKey: 'payment-pdf:invoice:' + invoiceId });
    // Satu kontrak semua gateway: boolean (Baileys/Fonnte) maupun
    // objek {success} (Meta) dinormalisasi sama.
    const waResult = moneyPolicy.normalizeWaSendResult(result);
    if (waResult.sent) {
      const payload = { success: true, message: 'Dokumen Invoice PDF berhasil dikirim via WhatsApp ke pelanggan!' };
      if (idemScope) moneyIdemStore.complete(idemScope, payload);
      return res.json(payload);
    }
    if (waResult.provenFailed) {
      // Gagal kirim TERBUKTI: kunci boleh dilepas agar operator
      // bisa mencoba lagi dengan kunci sama.
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'sendWADocument terbukti gagal');
      return res.json({ success: false, message: waResult.message || 'Gagal mengirim WA PDF' });
    }
    // Bentuk hasil tidak dikenal BUKAN bukti gagal: PDF mungkin
    // sudah terkirim, kunci idempotency TIDAK dilepas.
    return res.status(409).json({ success: false,
      message: 'Hasil kirim WA belum pasti. Jangan kirim lagi; periksa WhatsApp pelanggan dulu.' });
  } catch (e) {
    if (e && (e.code === 'WA_SEND_UNCERTAIN' || e.uncertain === true)) {
      return res.status(409).json({ success: false, uncertain: true,
        message: 'Hasil kirim WA belum pasti. Jangan kirim lagi; periksa WhatsApp pelanggan dulu.' });
    }
    return res.json({ success: false, message: 'Error: ' + e.message });
  }
});

module.exports = router;
