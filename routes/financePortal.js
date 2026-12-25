const express = require('express');
const router = express.Router();
const db = require('../config/database');
const { getSetting, getSettings, getNowLocal, formatDateLocal } = require('../config/settingsManager');
const sidebarMenuSvc = require('../services/sidebarMenuService');
const { validateFinanceEntry } = require('../utils/financeValidation');
const auditSvc = require('../services/auditTrailService');
const moneyPolicy = require('../utils/moneyRolePolicy');
const { revokeStaleSessionRoles } = require('../utils/roleSession');
// Kas masuk/keluar web: idempotency persisten per dialog (sama
// API/APK). Submit ulang/klik dobel dialog yang sama tidak
// mencatat kas dua kali, termasuk sesudah restart server.
const financeIdemStore = moneyPolicy.createDbIdempotencyStore(db);
function claimFinanceIdem(req, kind, v) {
  const key = moneyPolicy.idempotencyKeyOf(req);
  // Kunci wajib: form web resmi menyertakan kunci per dialog dari
  // render server. Tanpa kunci ditolak jelas (muat ulang), bukan
  // dicatat tanpa perlindungan klik dobel.
  if (!key) return { error: 'Form kas kedaluwarsa (kunci anti-dobel tidak ada). Muat ulang halaman lalu simpan lagi.' };
  const scope = 'web-finance-' + kind + ':' + key;
  const fp = [v.date, v.category, v.amount, v.description,
    v.payment_method, v.vendor || '', v.receipt_number || ''].join(':');
  const claim = financeIdemStore.claim(scope, fp);
  if (claim.state === 'done') return { duplicate: true };
  if (claim.state === 'pending') return { error: 'Catatan kas ini sedang disimpan. Tunggu, jangan simpan lagi.' };
  if (claim.state === 'conflict') return { error: 'Form kas berubah. Muat ulang halaman lalu coba lagi.' };
  return { scope };
}

// Catat perubahan keuangan ke Log Aktivitas (pola auditTrailService).
// Hanya field aman: nama/nominal lama-baru, tanpa rahasia apa pun.
/* Audit42 #16: create kas/pengeluaran diaudit atomik dengan
 * insert; audit gagal = insert rollback, idempotency dilepas. */
function logFinanceCreate42(req, action, entityType, entityId, v) {
  const ok = auditSvc.logAuditTrail({
    action, entity_type: entityType, entity_id: String(entityId),
    actor_type: req.session?.isCashier && !req.session?.isAdmin ? 'cashier' : 'admin',
    actor_id: String(req.session?.cashierName || req.session?.username || 'admin').slice(0, 80),
    actor_name: req.session?.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin',
    details: { date: v.date, category: v.category, amount: v.amount,
      description: v.description || '', paymentMethod: v.payment_method || '',
      vendor: v.vendor || '', receiptNumber: v.receipt_number || '' },
    ip_address: req.ip || null,
    user_agent: String(req.get?.('user-agent') || '').slice(0, 300) || null });
  if (ok === false) throw new Error('Audit pencatatan kas gagal; catatan dibatalkan.');
}
function logFinanceEdit(req, entityType, entityId, message) {
  try {
    auditSvc.logAuditTrail({
      action: 'UPDATE', entity_type: entityType, entity_id: String(entityId),
      actor_type: req.session?.isCashier && !req.session?.isAdmin ? 'cashier' : 'admin',
      actor_id: String(req.session?.cashierName || req.session?.username || 'admin').slice(0, 80),
      actor_name: req.session?.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin',
      details: { message: String(message).slice(0, 300) },
      ip_address: req.ip || null,
      user_agent: String(req.get?.('user-agent') || '').slice(0, 300) || null
    });
  } catch (_) {}
}

// Helper untuk menampilkan notifikasi sukses/error
function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

function company() { return getSetting('company_header', 'GobesNet'); }

// Pastikan hanya admin & kasir yang bisa akses
function requireAdminSession(req, res, next) {
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  if (req.session?.isAdmin || req.session?.isCashier) return next();
  return res.redirect('/admin/login');
}

// Guard menu sidebar: halaman finance mengikuti kunci/sembunyi menu sendiri,
// bukan sekadar login. Kategori pengeluaran khusus admin utama.
function restrictToAdmin(req, res, next) {
  revokeStaleSessionRoles(req.session, ['admin', 'cashier']);
  if (req.session?.isAdmin) return next();
  req.session._msg = { type: 'error', text: 'Hanya Admin yang dapat mengakses halaman ini.' };
  return res.redirect('/admin');
}
function requireSidebarMenuAccess(menuKey) {
  return (req, res, next) => {
    const access = sidebarMenuSvc.evaluateMenuAccess(menuKey, req.session);
    if (access.allowed) return next();
    if (access.reason === 'locked') {
      req.session._msg = { type: 'error', text: `Menu "${access.menu.labelDefault}" terkunci. Hubungi ${sidebarMenuSvc.getFeatureContactPhone()} untuk aktivasi lifetime Rp250.000 verifikasi manual.` };
      return res.redirect('/admin/sidebar-settings');
    }
    if (access.reason === 'hidden') {
      req.session._msg = { type: 'error', text: `Menu "${access.menu.labelDefault}" sedang disembunyikan dari sidebar.` };
      return res.redirect('/admin');
    }
    req.session._msg = { type: 'error', text: 'Anda tidak memiliki akses ke menu ini.' };
    return res.redirect('/admin');
  };
}


// Audit32 kas: edit/hapus wajib alasan bila nominal/tanggal/
// kategori berubah, periode lama (sebelum bulan berjalan WIB),
// atau hapus. Snapshot lama masuk audit.
function financeReason(req) {
  return String(req.body?.reason || req.body?.edit_reason || req.body?.delete_reason || '').trim().slice(0, 500);
}
function assertFinanceChange(req, old, v, action) {
  const reason = financeReason(req);
  const today = getNowLocal().substring(0, 10);
  const oldPeriod = String(old.date || '').slice(0, 7);
  const curPeriod = today.slice(0, 7);
  const material = action === 'delete' || !v ||
    Number(v.amount) !== Number(old.amount) || v.date !== old.date || v.category !== old.category;
  if ((material || oldPeriod < curPeriod) && reason.length < 3) {
    throw new Error('Alasan wajib diisi (minimal 3 karakter) untuk ' +
      (action === 'delete' ? 'menghapus' : 'mengubah nominal/tanggal/kategori atau periode lama') +
      ' catatan kas. Periode lama terkunci tanpa alasan tercatat.');
  }
  return reason;
}

router.use(requireAdminSession);

router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.sidebarSections = sidebarMenuSvc.getSidebarSections(req.session);
  res.locals.sidebarBottomNavItems = sidebarMenuSvc.getBottomNavItems(req.session);
  res.locals.assetVersion = sidebarMenuSvc.getAssetVersion();
  res.locals.settings = getSettings();
  // Audit35 integrasi: banner maintenance global sidebar admin.
  // Router ini hanya admin/kasir (requireAdminSession di atas).
  const _maint35 = require('../services/moneyAudit35Service')
    .publicMaintenanceState(db);
  res.locals.maintenance = _maint35;
  res.locals.moneyMaintenance = _maint35;
  res.locals.company = company();
  res.locals.lang = req.session?.lang || 'id';
  res.locals.getNowLocal = getNowLocal;
  res.locals.formatDateLocal = formatDateLocal;
  next();
});

// Kas masuk/pengeluaran/kategori = Admin saja di server (menu kasir jujur).
router.use(restrictToAdmin);

// ─── KATEGORI PENGELUARAN ──────────────────────────────────────────────
router.get('/expense-categories', restrictToAdmin, requireSidebarMenuAccess('expense_categories'), (req, res) => {
  const categories = db.prepare('SELECT * FROM expense_categories ORDER BY name ASC').all();
  res.render('admin/finance/expense_categories', {
    activePage: 'expense_categories',
    categories,
    msg: flashMsg(req)
  });
});

router.post('/expense-categories', restrictToAdmin, requireSidebarMenuAccess('expense_categories'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    // Audit40 #4: kategori pengeluaran ditahan selama maintenance.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'tambah kategori pengeluaran');
    // Validasi sama ketatnya dengan edit: color/icon tidak pernah
    // disimpan mentah (color masuk atribut style di view).
    const name = String(req.body.name || '').trim().slice(0, 80);
    if (!name) throw new Error('Nama kategori wajib diisi.');
    const dup = db.prepare('SELECT id FROM expense_categories WHERE LOWER(name) = LOWER(?)').get(name);
    if (dup) throw new Error('Nama kategori sudah dipakai kategori lain.');
    const description = String(req.body.description || '').trim().slice(0, 300);
    const icon = /^bi bi-[a-z0-9-]+$/.test(String(req.body.icon || '')) ? req.body.icon : 'bi bi-tag';
    const color = /^#[0-9a-fA-F]{6}$/.test(String(req.body.color || '')) ? req.body.color : '#6366f1';
    db.prepare(`INSERT INTO expense_categories (name, description, icon, color) VALUES (?, ?, ?, ?)`).run(name, description, icon, color);
    req.session._msg = { type: 'success', text: 'Kategori berhasil ditambahkan' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/finance/expense-categories');
});

router.post('/expense-categories/:id/edit', restrictToAdmin, requireSidebarMenuAccess('expense_categories'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'ubah kategori pengeluaran');
    const old = db.prepare('SELECT * FROM expense_categories WHERE id = ?').get(req.params.id);
    if (!old) throw new Error('Kategori tidak ditemukan.');
    const name = String(req.body.name || '').trim().slice(0, 80);
    if (!name) throw new Error('Nama kategori wajib diisi.');
    const dup = db.prepare('SELECT id FROM expense_categories WHERE LOWER(name) = LOWER(?) AND id <> ?').get(name, req.params.id);
    if (dup) throw new Error('Nama kategori sudah dipakai kategori lain.');
    const description = String(req.body.description || '').trim().slice(0, 300);
    const icon = /^bi bi-[a-z0-9-]+$/.test(String(req.body.icon || '')) ? req.body.icon : (old.icon || 'bi bi-tag');
    const color = /^#[0-9a-fA-F]{6}$/.test(String(req.body.color || '')) ? req.body.color : (old.color || '#6366f1');
    // Pengeluaran menyimpan nama kategori (bukan id): ganti nama wajib
    // menyinkronkan baris pengeluaran lama dalam satu transaksi.
    db.transaction(() => {
      db.prepare('UPDATE expense_categories SET name = ?, description = ?, icon = ?, color = ? WHERE id = ?')
        .run(name, description, icon, color, req.params.id);
      if (name !== old.name) db.prepare('UPDATE expenses SET category = ? WHERE category = ?').run(name, old.name);
    })();
    logFinanceEdit(req, 'expense_categories', req.params.id,
      `Kategori pengeluaran diubah: "${old.name}" menjadi "${name}".`);
    req.session._msg = { type: 'success', text: 'Kategori berhasil diubah' + (name !== old.name ? ' dan pengeluaran lama ikut tersinkron' : '') };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mengubah kategori: ' + e.message };
  }
  res.redirect('/admin/finance/expense-categories');
});

router.post('/expense-categories/:id/delete', restrictToAdmin, requireSidebarMenuAccess('expense_categories'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'hapus kategori pengeluaran');
    const old = db.prepare('SELECT * FROM expense_categories WHERE id = ?').get(req.params.id);
    if (!old) throw new Error('Kategori tidak ditemukan.');
    if (financeReason(req).length < 3) {
      throw new Error('Alasan hapus kategori wajib diisi (minimal 3 karakter).');
    }
    const used = db.prepare('SELECT COUNT(*) c FROM expenses WHERE category = ?').get(old.name)?.c || 0;
    if (used > 0) throw new Error(`Kategori masih dipakai ${used} pengeluaran; tidak boleh dihapus.`);
    const r = db.prepare('DELETE FROM expense_categories WHERE id = ?').run(req.params.id);
    if (r.changes !== 1) throw new Error('Kategori berubah saat dihapus.');
    logFinanceEdit(req, 'expense_categories', req.params.id, `Kategori dihapus: "${old.name}" alasan: ${financeReason(req) || '-'}`);
    req.session._msg = { type: 'success', text: 'Kategori berhasil dihapus' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal dihapus: ' + e.message };
  }
  res.redirect('/admin/finance/expense-categories');
});

// ─── PENGELUARAN (CASH OUT) ────────────────────────────────────────────
router.get('/expenses', requireSidebarMenuAccess('expenses'), (req, res) => {
  const expenses = db.prepare(`
    SELECT e.*, c.color as category_color, c.icon as category_icon 
    FROM expenses e 
    LEFT JOIN expense_categories c ON c.name = e.category 
    ORDER BY e.date DESC, e.id DESC LIMIT 500
  `).all();
  
  const categories = db.prepare('SELECT * FROM expense_categories ORDER BY name ASC').all();
  // Total dari SQL penuh — daftar tampil dibatasi 500, total tidak boleh ikut terpotong.
  const totals = db.prepare(`
    SELECT COALESCE(SUM(amount),0) AS total_all,
           COALESCE(SUM(CASE WHEN strftime('%Y-%m', date) = strftime('%Y-%m', NOW_LOCAL()) THEN amount ELSE 0 END),0) AS total_month,
           COUNT(*) AS total_count
    FROM expenses`).get();

  res.render('admin/finance/expenses', {
    activePage: 'expenses',
    expenses,
    categories,
    totalAll: Number(totals?.total_all || 0),
    totalThisMonth: Number(totals?.total_month || 0),
    totalCount: Number(totals?.total_count || 0),
    suspectCount: Number(db.prepare("SELECT COUNT(*) AS c FROM expenses WHERE amount < 1000 OR TRIM(COALESCE(description,'')) = ''").get()?.c || 0),
    meta: moneyPolicy.paginationMeta(Number(totals?.total_count || 0), expenses.length),
    msg: flashMsg(req)
  });
});

router.post('/expenses', requireSidebarMenuAccess('expenses'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const categories = db.prepare('SELECT name FROM expense_categories').all().map(r => r.name);
    const v = validateFinanceEntry(req.body, {
      today: getNowLocal().substring(0, 10), categories, label: 'pengeluaran',
    });
    if (!v.ok) throw new Error(v.error);
    // Audit35 integrasi: kas create ditolak selama maintenance
    // restore SEBELUM klaim idempotency (klaim tidak termakan).
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pencatatan pengeluaran');
    const idem = claimFinanceIdem(req, 'expense', v.value);
    if (idem.duplicate) {
      req.session._msg = { type: 'warning', text: 'Klik dobel ditahan: pengeluaran ini sudah tercatat, tidak dicatat lagi.' };
      return res.redirect('/admin/finance/expenses');
    }
    if (idem.error) throw new Error(idem.error);
    let financeEffectDone = false;
    try {
      const recorded_by_name = req.session.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin';
      if (idem.scope) financeIdemStore.beginEffect(idem.scope);
      let ins;
      db.transaction(() => {
        ins = db.prepare(`
          INSERT INTO expenses (date, category, amount, description, payment_method, receipt_number, vendor, recorded_by_name)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(v.value.date, v.value.category, v.value.amount, v.value.description,
          v.value.payment_method, v.value.receipt_number, v.value.vendor, recorded_by_name);
        logFinanceCreate42(req, 'EXPENSE_CREATE', 'expenses',
          ins.lastInsertRowid, v.value);
      })();
      financeEffectDone = true;
      if (idem.scope) financeIdemStore.complete(idem.scope,
        { success: true, id: Number(ins.lastInsertRowid) });
    } catch (e) {
      // Insert SQLite atomik: gagal sebelum baris masuk boleh
      // force-release; sesudah masuk tidak pernah dilepas.
      if (idem.scope && !financeEffectDone) financeIdemStore.releaseProvenNoEffect(idem.scope, 'INSERT kas satu statement gagal, baris tidak masuk');
      throw e;
    }
    req.session._msg = { type: 'success', text: 'Pengeluaran berhasil dicatat' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mencatat pengeluaran: ' + e.message };
  }
  res.redirect('/admin/finance/expenses');
});

// Edit pengeluaran: hak sama dengan tambah (admin & kasir web yang
// sudah boleh mencatat); hapus tetap khusus admin di server.
router.post('/expenses/:id/edit', requireSidebarMenuAccess('expenses'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM expenses WHERE id = ?').get(require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0);
    if (!old) throw new Error('Pengeluaran tidak ditemukan.');
    const categories = db.prepare('SELECT name FROM expense_categories').all().map(r => r.name);
    const v = validateFinanceEntry(req.body, {
      today: getNowLocal().substring(0, 10), categories, label: 'pengeluaran',
    });
    if (!v.ok) throw new Error(v.error);
    const reason = assertFinanceChange(req, old, v.value, 'edit');
    require('../services/moneyAudit34Service').updateCashRowWithAudit(db, {
      table: 'expenses', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 integrasi: versi wajib dari client, tanpa versi ditolak fungsi pusat
      fields: v.value, actor: { type: req.session?.isCashier && !req.session?.isAdmin ? 'cashier' : 'admin',
        name: req.session?.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin' },
      reason: reason || 'edit pengeluaran' });
    req.session._msg = { type: 'success', text: 'Pengeluaran berhasil diubah' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mengubah pengeluaran: ' + e.message };
  }
  res.redirect('/admin/finance/expenses');
});

router.post('/expenses/:id/delete', restrictToAdmin, requireSidebarMenuAccess('expenses'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM expenses WHERE id = ?').get(require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0);
    if (!old) throw new Error('Pengeluaran tidak ditemukan.');
    const reason = assertFinanceChange(req, old, null, 'delete');
    require('../services/moneyAudit34Service').deleteCashRowWithAudit(db, {
      table: 'expenses', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 integrasi: versi wajib dari client, tanpa versi ditolak fungsi pusat
      actor: { type: 'admin', name: 'Admin' }, reason });
    req.session._msg = { type: 'success', text: 'Data berhasil dihapus' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal dihapus: ' + e.message };
  }
  res.redirect('/admin/finance/expenses');
});

// ─── KAS MASUK (CASH IN) ───────────────────────────────────────────────
router.get('/cash-in', requireSidebarMenuAccess('cash_in'), (req, res) => {
  const cashIn = db.prepare(`SELECT * FROM cash_in ORDER BY date DESC, id DESC LIMIT 500`).all();
  // Total SQL penuh (daftar tampil dibatasi 500, total tidak ikut terpotong).
  const totals = db.prepare(`
    SELECT COALESCE(SUM(amount),0) AS total_all,
           COALESCE(SUM(CASE WHEN strftime('%Y-%m', date) = strftime('%Y-%m', NOW_LOCAL()) THEN amount ELSE 0 END),0) AS total_month,
           COUNT(*) AS total_count
    FROM cash_in`).get();
  res.render('admin/finance/cash_in', {
    activePage: 'cash_in',
    cashIn,
    totalAll: Number(totals?.total_all || 0),
    totalThisMonth: Number(totals?.total_month || 0),
    totalCount: Number(totals?.total_count || 0),
    suspectCount: Number(db.prepare("SELECT COUNT(*) AS c FROM cash_in WHERE amount < 1000 OR TRIM(COALESCE(description,'')) = ''").get()?.c || 0),
    meta: moneyPolicy.paginationMeta(Number(totals?.total_count || 0), cashIn.length),
    msg: flashMsg(req)
  });
});

router.post('/cash-in', requireSidebarMenuAccess('cash_in'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const v = validateFinanceEntry(req.body, {
      today: getNowLocal().substring(0, 10),
      categories: ['Modal Usaha', 'Penjualan Aset', 'Jasa Lainnya', 'Lain-lain'],
      label: 'kas masuk',
    });
    if (!v.ok) throw new Error(v.error);
    // Audit35 integrasi: kas create ditolak selama maintenance
    // restore SEBELUM klaim idempotency (klaim tidak termakan).
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pencatatan kas masuk');
    const idem = claimFinanceIdem(req, 'cash-in', v.value);
    if (idem.duplicate) {
      req.session._msg = { type: 'warning', text: 'Klik dobel ditahan: kas masuk ini sudah tercatat, tidak dicatat lagi.' };
      return res.redirect('/admin/finance/cash-in');
    }
    if (idem.error) throw new Error(idem.error);
    let financeEffectDone = false;
    try {
      const recorded_by_name = req.session.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin';
      if (idem.scope) financeIdemStore.beginEffect(idem.scope);
      let ins;
      db.transaction(() => {
        ins = db.prepare(`
          INSERT INTO cash_in (date, category, amount, description, payment_method, receipt_number, recorded_by_name)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(v.value.date, v.value.category, v.value.amount, v.value.description,
          v.value.payment_method, v.value.receipt_number, recorded_by_name);
        logFinanceCreate42(req, 'CASH_IN_CREATE', 'cash_in',
          ins.lastInsertRowid, v.value);
      })();
      financeEffectDone = true;
      if (idem.scope) financeIdemStore.complete(idem.scope,
        { success: true, id: Number(ins.lastInsertRowid) });
    } catch (e) {
      if (idem.scope && !financeEffectDone) financeIdemStore.releaseProvenNoEffect(idem.scope, 'INSERT kas satu statement gagal, baris tidak masuk');
      throw e;
    }
    req.session._msg = { type: 'success', text: 'Kas Masuk Lain-lain (Non-Billing) berhasil dicatat' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mencatat Kas Masuk Lain-lain: ' + e.message };
  }
  res.redirect('/admin/finance/cash-in');
});

router.post('/cash-in/:id/edit', requireSidebarMenuAccess('cash_in'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM cash_in WHERE id = ?').get(require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0);
    if (!old) throw new Error('Kas masuk tidak ditemukan.');
    const v = validateFinanceEntry(req.body, {
      today: getNowLocal().substring(0, 10),
      categories: ['Modal Usaha', 'Penjualan Aset', 'Jasa Lainnya', 'Lain-lain'],
      label: 'kas masuk',
    });
    if (!v.ok) throw new Error(v.error);
    const reason = assertFinanceChange(req, old, v.value, 'edit');
    require('../services/moneyAudit34Service').updateCashRowWithAudit(db, {
      table: 'cash_in', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 integrasi: versi wajib dari client, tanpa versi ditolak fungsi pusat
      fields: v.value, actor: { type: req.session?.isCashier && !req.session?.isAdmin ? 'cashier' : 'admin',
        name: req.session?.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin' },
      reason: reason || 'edit kas masuk' });
    req.session._msg = { type: 'success', text: 'Kas Masuk berhasil diubah' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mengubah Kas Masuk: ' + e.message };
  }
  res.redirect('/admin/finance/cash-in');
});

router.post('/cash-in/:id/delete', restrictToAdmin, requireSidebarMenuAccess('cash_in'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM cash_in WHERE id = ?').get(require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0);
    if (!old) throw new Error('Kas masuk tidak ditemukan.');
    const reason = assertFinanceChange(req, old, null, 'delete');
    require('../services/moneyAudit34Service').deleteCashRowWithAudit(db, {
      table: 'cash_in', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 integrasi: versi wajib dari client, tanpa versi ditolak fungsi pusat
      actor: { type: 'admin', name: 'Admin' }, reason });
    req.session._msg = { type: 'success', text: 'Data berhasil dihapus' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal dihapus: ' + e.message };
  }
  res.redirect('/admin/finance/cash-in');
});

module.exports = router;
