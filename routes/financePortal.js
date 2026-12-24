const express = require('express');
const router = express.Router();
const db = require('../config/database');
const { getSetting, getSettings, getNowLocal, formatDateLocal } = require('../config/settingsManager');
const sidebarMenuSvc = require('../services/sidebarMenuService');
const { validateFinanceEntry } = require('../utils/financeValidation');
const auditSvc = require('../services/auditTrailService');

// Catat perubahan keuangan ke Log Aktivitas (pola auditTrailService).
// Hanya field aman: nama/nominal lama-baru, tanpa rahasia apa pun.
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
  if (req.session?.isAdmin || req.session?.isCashier) return next();
  return res.redirect('/admin/login');
}

// Guard menu sidebar: halaman finance mengikuti kunci/sembunyi menu sendiri,
// bukan sekadar login. Kategori pengeluaran khusus admin utama.
function restrictToAdmin(req, res, next) {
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

router.use(requireAdminSession);

router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.sidebarSections = sidebarMenuSvc.getSidebarSections(req.session);
  res.locals.sidebarBottomNavItems = sidebarMenuSvc.getBottomNavItems(req.session);
  res.locals.assetVersion = sidebarMenuSvc.getAssetVersion();
  res.locals.settings = getSettings();
  res.locals.company = company();
  res.locals.lang = req.session?.lang || 'id';
  res.locals.getNowLocal = getNowLocal;
  res.locals.formatDateLocal = formatDateLocal;
  next();
});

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
    const { name, description, icon, color } = req.body;
    db.prepare(`INSERT INTO expense_categories (name, description, icon, color) VALUES (?, ?, ?, ?)`).run(name, description, icon || 'bi bi-tag', color || '#6366f1');
    req.session._msg = { type: 'success', text: 'Kategori berhasil ditambahkan' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/finance/expense-categories');
});

router.post('/expense-categories/:id/edit', restrictToAdmin, requireSidebarMenuAccess('expense_categories'), express.urlencoded({ extended: true }), (req, res) => {
  try {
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

router.post('/expense-categories/:id/delete', restrictToAdmin, requireSidebarMenuAccess('expense_categories'), (req, res) => {
  try {
    db.prepare('DELETE FROM expense_categories WHERE id = ?').run(req.params.id);
    req.session._msg = { type: 'success', text: 'Kategori berhasil dihapus' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal dihapus (mungkin sedang digunakan)' };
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
    const recorded_by_name = req.session.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin';
    db.prepare(`
      INSERT INTO expenses (date, category, amount, description, payment_method, receipt_number, vendor, recorded_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(v.value.date, v.value.category, v.value.amount, v.value.description,
      v.value.payment_method, v.value.receipt_number, v.value.vendor, recorded_by_name);
    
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
    const old = db.prepare('SELECT * FROM expenses WHERE id = ?').get(req.params.id);
    if (!old) throw new Error('Pengeluaran tidak ditemukan.');
    const categories = db.prepare('SELECT name FROM expense_categories').all().map(r => r.name);
    const v = validateFinanceEntry(req.body, {
      today: getNowLocal().substring(0, 10), categories, label: 'pengeluaran',
    });
    if (!v.ok) throw new Error(v.error);
    db.prepare(`UPDATE expenses SET date = ?, category = ?, amount = ?, description = ?,
      payment_method = ?, receipt_number = ?, vendor = ? WHERE id = ?`)
      .run(v.value.date, v.value.category, v.value.amount, v.value.description,
        v.value.payment_method, v.value.receipt_number, v.value.vendor, req.params.id);
    logFinanceEdit(req, 'expenses', req.params.id,
      `Pengeluaran diubah: "${old.description || old.category}" Rp${Number(old.amount || 0).toLocaleString('id-ID')} menjadi "${v.value.description}" Rp${Number(v.value.amount).toLocaleString('id-ID')}.`);
    req.session._msg = { type: 'success', text: 'Pengeluaran berhasil diubah' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mengubah pengeluaran: ' + e.message };
  }
  res.redirect('/admin/finance/expenses');
});

router.post('/expenses/:id/delete', restrictToAdmin, requireSidebarMenuAccess('expenses'), (req, res) => {
  try {
    db.prepare('DELETE FROM expenses WHERE id = ?').run(req.params.id);
    req.session._msg = { type: 'success', text: 'Data berhasil dihapus' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal dihapus' };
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
    const recorded_by_name = req.session.cashierName ? `Kasir ${req.session.cashierName}` : 'Admin';
    db.prepare(`
      INSERT INTO cash_in (date, category, amount, description, payment_method, receipt_number, recorded_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(v.value.date, v.value.category, v.value.amount, v.value.description,
      v.value.payment_method, v.value.receipt_number, recorded_by_name);
    
    req.session._msg = { type: 'success', text: 'Kas Masuk Lain-lain (Non-Billing) berhasil dicatat' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mencatat Kas Masuk Lain-lain: ' + e.message };
  }
  res.redirect('/admin/finance/cash-in');
});

router.post('/cash-in/:id/edit', requireSidebarMenuAccess('cash_in'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM cash_in WHERE id = ?').get(req.params.id);
    if (!old) throw new Error('Kas masuk tidak ditemukan.');
    const v = validateFinanceEntry(req.body, {
      today: getNowLocal().substring(0, 10),
      categories: ['Modal Usaha', 'Penjualan Aset', 'Jasa Lainnya', 'Lain-lain'],
      label: 'kas masuk',
    });
    if (!v.ok) throw new Error(v.error);
    db.prepare(`UPDATE cash_in SET date = ?, category = ?, amount = ?, description = ?,
      payment_method = ?, receipt_number = ? WHERE id = ?`)
      .run(v.value.date, v.value.category, v.value.amount, v.value.description,
        v.value.payment_method, v.value.receipt_number, req.params.id);
    logFinanceEdit(req, 'cash_in', req.params.id,
      `Kas masuk diubah: "${old.description || old.category}" Rp${Number(old.amount || 0).toLocaleString('id-ID')} menjadi "${v.value.description}" Rp${Number(v.value.amount).toLocaleString('id-ID')}.`);
    req.session._msg = { type: 'success', text: 'Kas Masuk berhasil diubah' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal mengubah Kas Masuk: ' + e.message };
  }
  res.redirect('/admin/finance/cash-in');
});

router.post('/cash-in/:id/delete', restrictToAdmin, requireSidebarMenuAccess('cash_in'), (req, res) => {
  try {
    db.prepare('DELETE FROM cash_in WHERE id = ?').run(req.params.id);
    req.session._msg = { type: 'success', text: 'Data berhasil dihapus' };
  } catch(e) {
    req.session._msg = { type: 'error', text: 'Gagal dihapus' };
  }
  res.redirect('/admin/finance/cash-in');
});

module.exports = router;
