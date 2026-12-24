/**
 * Service: Logika Billing & Tagihan
 */
const db = require('../config/database');
const auditTrail = require('./auditTrailService');
const { getCurrentDateInTimezone } = require('../config/settingsManager');
const receivablePeriod = require('../utils/receivablePeriod');
const uniqueCodeService = require('./uniqueCodeService');

// SATU definisi lunas tagihan untuk semua tampilan/laporan:
// status 'paid' ATAU 'lunas' (data lama). Hanya definisi baca —
// logika pembayaran/gateway/callback tidak diubah dari sini.
const PAID_INVOICE_STATUSES = ['paid', 'lunas'];
function isPaidInvoiceStatus(status) {
  return PAID_INVOICE_STATUSES.includes(String(status || '').trim().toLowerCase());
}
// Potongan SQL definisi yang sama, mis. paidInvoiceSql('i.status').
function paidInvoiceSql(column) {
  const col = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(String(column || '')) ? column : 'status';
  return `LOWER(COALESCE(${col}, '')) IN ('paid', 'lunas')`;
}
function getLatestInvoiceForCustomer(customerId) {
  const cid = Number(customerId);
  if (!cid) return null;
  // Template WA pengingat/isolir butuh tagihan belum lunas terbaru;
  // bila tidak ada, tagihan terbaru apa pun (template lunas).
  return db.prepare(`
    SELECT * FROM invoices WHERE customer_id = ?
    ORDER BY CASE WHEN LOWER(COALESCE(status, 'unpaid')) IN ('paid', 'lunas') THEN 1 ELSE 0 END,
      period_year DESC, period_month DESC, id DESC LIMIT 1
  `).get(cid) || null;
}
function daysInMonth(year, month1to12) {
  return new Date(year, month1to12, 0).getDate();
}

function parseInstallYMD(installDate) {
  if (!installDate || typeof installDate !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(installDate.trim());
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  if (!y || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, m: mo, d };
}

function countInvoicesForCustomer(customerId) {
  const r = db.prepare('SELECT COUNT(*) as c FROM invoices WHERE customer_id=?').get(customerId);
  return r ? Number(r.c) || 0 : 0;
}

/**
 * Hitung nominal tagihan + catatan otomatis (promo siklus & prorata bulan pertama).
 * Promo: pakai promo_price untuk N invoice pertama per pelanggan (promo_cycles), lalu harga normal.
 * Prorata: jika paket mengaktifkan prorate_first_invoice, belum pernah ada invoice,
 *          tanggal pasang (install_date) di bulan/tahun tagihan yang sama → proporsi sisa hari bulan.
 */
function computeInvoiceAmountAndMeta(customer, pkg, periodMonth, periodYear) {
  const price = Number(pkg.price) || 0;
  const promoRaw = pkg.promo_price;
  const promoPrice = promoRaw != null && promoRaw !== '' ? Number(promoRaw) : null;
  const promoCycles = Math.max(0, parseInt(pkg.promo_cycles, 10) || 0);
  const promoUsed = Math.max(0, parseInt(customer.promo_cycles_used, 10) || 0);
  const prorateEnabled = !!pkg.prorate_first_invoice;

  const usePromo = promoPrice != null && Number.isFinite(promoPrice) && promoCycles > 0 && promoUsed < promoCycles;
  let amount = usePromo ? promoPrice : price;

  const priorCount = countInvoicesForCustomer(customer.id);
  const isFirstEverInvoice = priorCount === 0;
  let prorated = false;
  let billableDays = null;
  let dim = null;

  if (prorateEnabled && isFirstEverInvoice && customer.install_date) {
    const inst = parseInstallYMD(String(customer.install_date));
    if (inst && inst.y === periodYear && inst.m === periodMonth) {
      dim = daysInMonth(periodYear, periodMonth);
      billableDays = Math.min(dim, Math.max(1, dim - inst.d + 1));
      amount = Math.round(amount * (billableDays / dim));
      prorated = billableDays < dim;
    }
  }

  const baseAmount = amount;
  let taxAmount = 0;
  const metaParts = [];
  
  if (usePromo) {
    metaParts.push(`Promo siklus ${promoUsed + 1}/${promoCycles} @ Rp ${Number(promoPrice).toLocaleString('id-ID')}`);
  }
  if (prorated && billableDays != null && dim != null) {
    metaParts.push(`Prorata ${billableDays}/${dim} hari`);
  }

  // PPN Calculation
  if (pkg.use_ppn === 1) {
    const ppnPct = Number(pkg.ppn_percentage) || 11.0;
    const ppnVal = Math.round(baseAmount * (ppnPct / 100));
    taxAmount += ppnVal;
    metaParts.push(`PPN ${ppnPct}% (Rp ${ppnVal.toLocaleString('id-ID')})`);
  }

  // USO Calculation
  if (pkg.use_uso === 1) {
    const usoPct = Number(pkg.uso_percentage) || 1.75;
    const usoVal = Math.round(baseAmount * (usoPct / 100));
    taxAmount += usoVal;
    metaParts.push(`USO ${usoPct}% (Rp ${usoVal.toLocaleString('id-ID')})`);
  }

  const finalAmount = baseAmount + taxAmount;
  const notesAuto = metaParts.length ? `AUTO: ${metaParts.join(' | ')}` : '';

  return {
    amount: Math.max(0, Math.round(finalAmount)),
    bumpPromo: usePromo,
    notesAuto
  };
}

// Kode unik langsung dibuat sistem saat tagihan digenerate (Imam),
// bukan menunggu pelanggan membuka QRIS. Nominal aktif berbeda
// otomatis lintas invoice/voucher/topup/donasi. skipCleanup agar
// generate tidak memicu notifikasi kedaluwarsa/WA. Tagihan lama yang
// sudah berkode sah tidak diubah; yang belum berkode dilengkapi.
function assignGeneratedInvoiceUnique(invoiceId) {
  const inv = db.prepare(
    'SELECT id, customer_id, amount, status, qris_unique_code, qris_amount_unique FROM invoices WHERE id=?'
  ).get(invoiceId);
  if (!inv || inv.status !== 'unpaid' || !(Number(inv.amount) > 0)) return null;
  return uniqueCodeService.ensureInvoiceQrisUnique(inv, false, { skipCleanup: true });
}
function assignMissingInvoiceUnique(invoiceId) {
  const inv = db.prepare(
    'SELECT id, customer_id, amount, status, qris_unique_code, qris_amount_unique FROM invoices WHERE id=?'
  ).get(invoiceId);
  if (!inv || inv.status !== 'unpaid' || !(Number(inv.amount) > 0)) return null;
  if (Number(inv.qris_amount_unique) > 0 && Number(inv.qris_unique_code) > 0) return null;
  return assignGeneratedInvoiceUnique(invoiceId);
}

function generateMonthlyInvoices(month, year) {
  // Hanya generate untuk pelanggan aktif dan ditangguhkan. Pelanggan isolir (suspended) TIDAK di-generate tagihan baru.
  const customers = db.prepare("SELECT * FROM customers WHERE status IN ('active','ditangguhkan') AND package_id IS NOT NULL").all();
  const existing  = db.prepare('SELECT id, customer_id FROM invoices WHERE period_month=? AND period_year=?').all(month, year);
  const existingByCustomer = new Map(existing.map(e => [e.customer_id, e.id]));
  const insert = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes) VALUES (?, ?, ?, ?, ?)`);
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  let created = 0;
  const run = db.transaction(() => {
    for (const c of customers) {
      if (existingByCustomer.has(c.id)) {
        assignMissingInvoiceUnique(existingByCustomer.get(c.id));
        continue;
      }
      const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(c.package_id);
      // Pelanggan prabayar (prepaid) masa aktifnya diatur via expired_at, tidak dibuatkan tagihan pascabayar berulang
      if (!pkg || pkg.billing_type === 'prepaid') continue;
      const { amount, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(c, pkg, month, year);
      const inserted = insert.run(c.id, month, year, amount, notesAuto);
      assignGeneratedInvoiceUnique(inserted.lastInsertRowid);
      if (bump) bumpPromo.run(c.id);

      // Jika pelanggan berstatus 'ditangguhkan', otomatis ubah kembali ke 'active' saat tagihan baru terbit di awal bulan
      if (c.status === 'ditangguhkan') {
        db.prepare("UPDATE customers SET status = 'active' WHERE id = ?").run(c.id);
      }

      created++;
    }
  });
  run();
  return created;
}

function generateInvoiceForCustomer(customerId, month, year) {
  const cid = Number(customerId);
  const m = Number(month);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(m) || m < 1 || m > 12) throw new Error('Bulan tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');

  const exists = db.prepare('SELECT id FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, m, y);
  if (exists) {
    const assigned = assignMissingInvoiceUnique(exists.id);
    return { created: false, invoiceId: exists.id, customerName: customer.name,
      uniqueCode: assigned ? assigned.uniqueCode : null,
      amountUnique: assigned ? assigned.amountUnique : null };
  }

  const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) throw new Error('Paket pelanggan tidak ditemukan');

  const { amount, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(customer, pkg, m, y);
  let invoiceId = null;
  let assigned = null;
  db.transaction(() => {
    const r = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes) VALUES (?, ?, ?, ?, ?)').run(cid, m, y, amount, notesAuto);
    invoiceId = r.lastInsertRowid;
    assigned = assignGeneratedInvoiceUnique(invoiceId);
    if (bump) {
      db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?').run(cid);
    }
  })();

  return { created: true, invoiceId, customerName: customer.name,
    uniqueCode: assigned ? assigned.uniqueCode : null,
    amountUnique: assigned ? assigned.amountUnique : null };
}

function payInvoiceForCustomerPeriod(customerId, month, year, paidByName, notes) {
  const cid = Number(customerId);
  const m = Number(month);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(m) || m < 1 || m > 12) throw new Error('Bulan tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const customer = db.prepare('SELECT id, name FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');

  const inv = db.prepare('SELECT id, status FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, m, y);
  if (inv && isPaidInvoiceStatus(inv.status)) {
    return { created: false, paid: false, alreadyPaid: true, invoiceId: inv.id, customerName: customer.name };
  }

  const ensure = generateInvoiceForCustomer(cid, m, y);
  const paid = markAsPaid(ensure.invoiceId, paidByName, notes);
  if (!paid.changes) return { created: ensure.created, paid: false, alreadyPaid: true, invoiceId: ensure.invoiceId, customerName: ensure.customerName };
  return { created: ensure.created, paid: true, alreadyPaid: false, invoiceId: ensure.invoiceId, customerName: ensure.customerName };
}

function payInvoicesForCustomerMonths(customerId, year, months, paidByName, notes) {
  const cid = Number(customerId);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const rawMonths = Array.isArray(months) ? months : (months == null ? [] : [months]);
  const selectedMonths = [...new Set(rawMonths.map(m => parseInt(m)).filter(m => Number.isFinite(m) && m >= 1 && m <= 12))].sort((a, b) => a - b);
  if (selectedMonths.length === 0) throw new Error('Pilih minimal 1 bulan');

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');

  const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) throw new Error('Paket pelanggan tidak ditemukan');

  const selectInv = db.prepare('SELECT id, status, amount FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1');
  const insertInv = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes) VALUES (?, ?, ?, ?, ?)');
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  const payInv = db.prepare(`UPDATE invoices SET status='paid', paid_at=NOW_LOCAL(), paid_by_name=?, notes=? WHERE id=? AND LOWER(COALESCE(status,'unpaid')) NOT IN ('paid','lunas')`);

  const summary = { customerName: customer.name, year: y, paidMonths: [], alreadyPaidMonths: [], createdMonths: [], totalAmount: 0, totalMonths: 0, paidInvoices: [] };
  const run = db.transaction(() => {
    for (const m of selectedMonths) {
      const inv = selectInv.get(cid, m, y);
      if (inv && isPaidInvoiceStatus(inv.status)) {
        summary.alreadyPaidMonths.push(m);
        continue;
      }
      let invoiceId = inv ? inv.id : null;
      let amount = inv ? Number(inv.amount) : 0;
      if (!invoiceId) {
        const { amount: computed, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(customer, pkg, m, y);
        const r = insertInv.run(cid, m, y, computed, notesAuto);
        invoiceId = r.lastInsertRowid;
        summary.createdMonths.push(m);
        amount = computed;
        if (bump) bumpPromo.run(cid);
      }
      const paidRes = payInv.run(paidByName || 'Admin', notes || '', invoiceId);
      if (!paidRes.changes) { summary.alreadyPaidMonths.push(m); continue; }
      summary.paidInvoices.push({ id: invoiceId, month: m, amount });
      summary.paidMonths.push(m);
      summary.totalAmount += (Number.isFinite(amount) ? amount : 0);
      summary.totalMonths += 1;
    }
  });
  run();

  if (summary.totalMonths > 0) {
    renewCustomerPrepaidValidity(cid, summary.totalMonths);
    // Pembayaran wajib WA admin + Telegram + aplikasi (Imam), per tagihan.
    try {
      const payNotify = require('./paymentNotifyService');
      for (const pi of summary.paidInvoices) {
        payNotify.notifyPaymentAdmin({
          dedupeKey: `payment:invoice:${pi.id}`,
          type: 'payment',
          title: `💰 Pembayaran lunas INV-${pi.id}`,
          body: `${customer.name} periode ${pi.month}/${y} ${payNotify.rupiah(pi.amount)} via ${paidByName || 'Admin'}.`,
          speech: `Pembayaran tagihan ${customer.name} sebesar ${payNotify.rupiah(pi.amount)} lunas.`,
          payload: { invoiceId: pi.id, customerId: cid, amount: pi.amount },
          text: `✅ *PEMBAYARAN LUNAS*\n\n👤 *Nama:* ${customer.name}\n🧾 *Invoice:* INV-${pi.id}\n📅 *Periode:* ${pi.month}/${y}\n💰 *Nominal:* ${payNotify.rupiah(pi.amount)}\n🏷️ *Via:* ${paidByName || 'Admin'}`
        });
      }
    } catch (_) {}
  }

  return summary;
}

function getPaidMonthsForCustomerYear(customerId, year) {
  const cid = Number(customerId);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');
  const rows = db.prepare(`
    SELECT period_month
    FROM invoices
    WHERE customer_id=? AND period_year=? AND LOWER(COALESCE(status,'')) IN ('paid','lunas')
    ORDER BY period_month ASC
  `).all(cid, y);
  return rows.map(r => r.period_month);
}

function getCustomerBillingYearSummary(customerId, year) {
  const cid = Number(customerId);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const customer = db.prepare(`
    SELECT c.id, c.name, p.price as package_price
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE c.id=?
  `).get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');

  const invoices = db.prepare(`
    SELECT period_month as month, status, amount
    FROM invoices
    WHERE customer_id=? AND period_year=?
    ORDER BY period_month ASC
  `).all(cid, y);

  return {
    customerId: customer.id,
    customerName: customer.name,
    year: y,
    packagePrice: customer.package_price || 0,
    invoices
  };
}

function getAllInvoices({ month, year, status, search, limit = 300 } = {}) {
  let q = `
    SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.genieacs_tag, p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE 1=1
  `;
  const params = [];
  if (month)  { q += ' AND i.period_month=?'; params.push(parseInt(month)); }
  if (year)   { q += ' AND i.period_year=?';  params.push(parseInt(year)); }
  if (status === 'paid') { q += ` AND ${paidInvoiceSql('i.status')}`; }
  else if (status && status !== 'all') { q += ' AND i.status=?'; params.push(status); }
  if (search) {
    q += " AND (c.name LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\' OR c.genieacs_tag LIKE ? ESCAPE '\\')";
    const s = `%${String(search).replace(/[\\%_]/g, (ch) => '\\' + ch)}%`;
    params.push(s, s, s);
  }
  q += ` ORDER BY i.period_year DESC, i.period_month DESC, c.name ASC LIMIT ${parseInt(limit)}`;
  const rows = db.prepare(q).all(...params);

  const mns = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agt','Sep','Okt','Nov','Des'];
  const customerUnpaidCache = {};

  return rows.map(inv => {
    if (inv.status === 'unpaid') {
      const cid = inv.customer_id;
      if (!customerUnpaidCache[cid]) {
        customerUnpaidCache[cid] = db.prepare(`
          SELECT id, period_month, period_year, amount, qris_amount_unique, qris_unique_code
          FROM invoices
          WHERE customer_id = ? AND status = 'unpaid'
          ORDER BY period_year ASC, period_month ASC
        `).all(cid);
      }
      const unpaidList = customerUnpaidCache[cid] || [];
      const unpaidCount = unpaidList.length;
      const totalUnpaidAmount = unpaidList.reduce((sum, u) => sum + (Number(u.amount) || 0), 0);
      const unpaidPeriods = unpaidList.map(u => `${mns[u.period_month - 1]} ${u.period_year}`).join(', ');
      
      const code = Number(inv.qris_unique_code || 0);
      const qrisAmt = Number(inv.qris_amount_unique || 0);
      const accumulatedQrisAmount = (code > 0 && totalUnpaidAmount > 0)
        ? (totalUnpaidAmount + code)
        : (qrisAmt > 0 ? qrisAmt : totalUnpaidAmount);

      return {
        ...inv,
        unpaidCount,
        totalUnpaidAmount,
        unpaidPeriods,
        accumulatedQrisAmount
      };
    }
    return {
      ...inv,
      unpaidCount: 1,
      totalUnpaidAmount: Number(inv.amount || 0),
      unpaidPeriods: `${mns[inv.period_month - 1]} ${inv.period_year}`,
      accumulatedQrisAmount: Number(inv.qris_amount_unique || inv.amount || 0)
    };
  });
}

function getInvoiceById(id) {
  return db.prepare(`
    SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.address, c.genieacs_tag,
           p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE i.id = ?
  `).get(id);
}

function renewCustomerPrepaidValidity(customerId, multiplier = 1) {
  try {
    const customer = db.prepare(`
      SELECT c.*, p.billing_type, p.duration_days
      FROM customers c
      LEFT JOIN packages p ON c.package_id = p.id
      WHERE c.id = ?
    `).get(customerId);

    if (!customer || customer.billing_type !== 'prepaid') {
      return null;
    }

    const durationDays = (parseInt(customer.duration_days, 10) || 30) * Math.max(1, parseInt(multiplier, 10) || 1);
    const now = new Date();
    let baseDate = now;

    // If customer has expired_at and it is still in the future:
    if (customer.expired_at) {
      const currentExpiry = new Date(customer.expired_at);
      if (!isNaN(currentExpiry.getTime()) && currentExpiry > now) {
        baseDate = currentExpiry;
      }
    }

    const nextExpiry = new Date(baseDate);
    nextExpiry.setDate(nextExpiry.getDate() + durationDays);

    const y = nextExpiry.getFullYear();
    const m = String(nextExpiry.getMonth() + 1).padStart(2, '0');
    const d = String(nextExpiry.getDate()).padStart(2, '0');
    const newExpiredAt = `${y}-${m}-${d} 23:59:59`;

    db.prepare('UPDATE customers SET expired_at = ? WHERE id = ?').run(newExpiredAt, customerId);

    // If customer was suspended / isolated, automatically activate & sync
    if (customer.status === 'suspended') {
      try {
        const customerSvc = require('./customerService');
        customerSvc.activateCustomer(customerId).catch(err => {
          logger.warn(`[Prepaid Renewal] Auto activate error for ${customer.name}: ${err.message}`);
        });
      } catch (e) {}
    }

    return newExpiredAt;
  } catch (err) {
    logger.error(`[Prepaid Renewal] Error renewing customer ${customerId}:`, err);
    return null;
  }
}

function markAsPaid(invoiceId, paidByName, notes, actor = null) {
  const invId = Number(invoiceId);
  if (!invId) return { changes: 0, error: 'Invalid invoice ID' };

  const existing = db.prepare('SELECT id, customer_id, period_month, period_year, amount, status, notes FROM invoices WHERE id=?').get(invId);
  if (!existing) return { changes: 0, error: 'Invoice tidak ditemukan' };
  if (isPaidInvoiceStatus(existing.status)) {
    return { changes: 0, alreadyPaid: true, invoice: existing };
  }

  // Gabungkan notes jika sudah ada
  let finalNotes = existing.notes || '';
  if (notes) {
    finalNotes = finalNotes ? `${finalNotes} | ${notes}` : notes;
  }

  const result = db.prepare(`
    UPDATE invoices SET status='paid', paid_at=NOW_LOCAL(), paid_by_name=?, notes=? WHERE id=? AND LOWER(COALESCE(status,'unpaid')) NOT IN ('paid','lunas')
  `).run(paidByName || 'Admin', finalNotes, invId);

  if (!result.changes) return { changes: 0, alreadyPaid: true, invoice: existing };
  if (result.changes > 0 && existing.customer_id) {
    renewCustomerPrepaidValidity(existing.customer_id, 1);

    // Auto-unisolate pascabayar jika semua tagihan sudah lunas
    try {
      const unpaidRemaining = db.prepare("SELECT count(*) as c FROM invoices WHERE customer_id=? AND status='unpaid'").get(existing.customer_id)?.c || 0;
      if (unpaidRemaining === 0) {
        const cust = db.prepare('SELECT id, status FROM customers WHERE id=?').get(existing.customer_id);
        if (cust && (cust.status === 'suspended' || cust.status === 'isolated')) {
          const customerSvc = require('./customerService');
          customerSvc.activateCustomer(existing.customer_id).catch(err => {
            logger.warn(`[Billing] Auto-activate error for customer ${existing.customer_id}: ${err.message}`);
          });
        }
      }
    } catch (_) {}
    try {
      const cust = db.prepare('SELECT name FROM customers WHERE id=?').get(existing.customer_id);
      const soundboxSvc = require('./soundboxService');
      soundboxSvc.queueSoundboxEvent({
        type: 'invoice',
        title: 'Tagihan #' + invId,
        amount: existing.amount,
        customerName: cust?.name || 'Pelanggan'
      });
    } catch (e) {
      logger.warn('[Soundbox] Billing invoice event error: ' + (e?.message || e));
    }
    // Pembayaran wajib WA admin + Telegram + aplikasi (Imam 22 Des),
    // dari titik pusat lunas agar semua jalur (admin/kasir/kolektor/
    // agen/gateway/bot) tercakup sekali. WA pelanggan jalur lama tetap.
    try {
      const cust = db.prepare('SELECT name FROM customers WHERE id=?').get(existing.customer_id);
      const payNotify = require('./paymentNotifyService');
      payNotify.notifyPaymentAdmin({
        dedupeKey: `payment:invoice:${invId}`,
        type: 'payment',
        title: `💰 Pembayaran lunas INV-${invId}`,
        body: `${cust?.name || 'Pelanggan'} periode ${existing.period_month}/${existing.period_year} ${payNotify.rupiah(existing.amount)} via ${paidByName || 'Admin'}.`,
        speech: `Pembayaran tagihan ${cust?.name || 'pelanggan'} sebesar ${payNotify.rupiah(existing.amount)} lunas.`,
        payload: { invoiceId: invId, customerId: existing.customer_id, amount: existing.amount },
        text: `✅ *PEMBAYARAN LUNAS*\n\n👤 *Nama:* ${cust?.name || 'Pelanggan'}\n🧾 *Invoice:* INV-${invId}\n📅 *Periode:* ${existing.period_month}/${existing.period_year}\n💰 *Nominal:* ${payNotify.rupiah(existing.amount)}\n🏷️ *Via:* ${paidByName || 'Admin'}`
      });
    } catch (e) {
      logger.warn('[PaymentNotify] invoice paid error: ' + (e?.message || e));
    }
  }

  // Catat audit trail jika berhasil
  if (result.changes > 0 && actor) {
    auditTrail.logAuditTrail({
      action: 'MARK_INVOICE_PAID',
      entity_type: 'invoice',
      entity_id: String(invId),
      actor_type: actor.type || 'unknown',
      actor_id: actor.id || null,
      actor_name: actor.name || null,
      details: {
        customer_id: existing.customer_id,
        period: `${existing.period_month}/${existing.period_year}`,
        amount: existing.amount,
        paid_by: paidByName || 'Admin',
        notes: finalNotes
      },
      ip_address: actor.ip || null,
      user_agent: actor.userAgent || null
    });
  }

  return result;
}

function markAsUnpaid(invoiceId) {
  return db.prepare(`UPDATE invoices SET status='unpaid', paid_at=NULL, paid_by_name='', notes='' WHERE id=?`).run(invoiceId);
}

function deleteInvoice(id, actor = null) {
  const invoice = db.prepare('SELECT id, customer_id, period_month, period_year, amount FROM invoices WHERE id=?').get(id);
  const result = db.prepare('DELETE FROM invoices WHERE id=?').run(id);

  // Catat audit trail jika berhasil
  if (result.changes > 0 && actor && invoice) {
    auditTrail.logAuditTrail({
      action: 'DELETE_INVOICE',
      entity_type: 'invoice',
      entity_id: String(id),
      actor_type: actor.type || 'unknown',
      actor_id: actor.id || null,
      actor_name: actor.name || null,
      details: {
        customer_id: invoice.customer_id,
        period: `${invoice.period_month}/${invoice.period_year}`,
        amount: invoice.amount
      },
      ip_address: actor.ip || null,
      user_agent: actor.userAgent || null
    });
  }

  return result;
}

function getInvoiceSummary(month, year) {
  // month kosong = ringkasan setahun penuh, selaras filter "Semua Bulan"
  // di daftar tagihan (dulu ringkasan diam-diam memakai bulan berjalan).
  const hasMonth = Number(month) >= 1 && Number(month) <= 12;
  const where = hasMonth ? 'period_month=? AND period_year=?' : 'period_year=?';
  const args = hasMonth ? [Number(month), Number(year)] : [Number(year)];
  const row = db.prepare(`SELECT COUNT(*) as total_count, COALESCE(SUM(amount),0) as total_amount,
      SUM(CASE WHEN ${paidInvoiceSql('status')} THEN 1 ELSE 0 END) as paid_count,
      COALESCE(SUM(CASE WHEN ${paidInvoiceSql('status')} THEN amount ELSE 0 END),0) as paid_amount,
      SUM(CASE WHEN status='unpaid' THEN 1 ELSE 0 END) as unpaid_count,
      COALESCE(SUM(CASE WHEN status='unpaid' THEN amount ELSE 0 END),0) as unpaid_amount,
      SUM(CASE WHEN LOWER(COALESCE(status,'')) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count,
      COALESCE(SUM(CASE WHEN LOWER(COALESCE(status,'')) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END),0) as other_amount
    FROM invoices WHERE ${where}`).get(...args) || {};
  const total = { count: Number(row.total_count || 0), total: Number(row.total_amount || 0) };
  const paid = { count: Number(row.paid_count || 0), total: Number(row.paid_amount || 0) };
  const unpaid = { count: Number(row.unpaid_count || 0), total: Number(row.unpaid_amount || 0) };
  // Status selain lunas/unpaid (bila ada) tidak boleh hilang dari
  // rekonsiliasi: total = paid + unpaid + other, nominal & jumlah.
  const other = { count: Number(row.other_count || 0), total: Number(row.other_amount || 0) };
  // Dalam cakupan filter yang sama: pisahkan belum bayar periode depan
  // (belum tertagih) dari periode berjalan & sebelumnya.
  const curIdx = receivablePeriod.currentPeriodIndex(getCurrentDateInTimezone());
  const splitRow = db.prepare(`SELECT
      SUM(CASE WHEN status='unpaid' AND ${receivablePeriod.futurePeriodSql('')} THEN 1 ELSE 0 END) as future_count,
      COALESCE(SUM(CASE WHEN status='unpaid' AND ${receivablePeriod.futurePeriodSql('')} THEN amount ELSE 0 END),0) as future_amount
    FROM invoices WHERE ${where}`).get(curIdx, curIdx, ...args) || {};
  const unpaidFuture = { count: Number(splitRow.future_count || 0), total: Number(splitRow.future_amount || 0) };
  const unpaidDue = { count: unpaid.count - unpaidFuture.count, total: unpaid.total - unpaidFuture.total };
  // Persen SATU definisi di dashboard/laporan/tagihan: nominal dan
  // jumlah dipisah, 1 desimal (bukan 54,4% di satu menu, 54% di menu lain).
  const pct1 = (a, b) => b > 0 ? Math.round(a / b * 1000) / 10 : 0;
  return { total, paid, unpaid, unpaidDue, unpaidFuture, other,
    collectionPercent: pct1(paid.total, total.total),
    collectionCountPercent: pct1(paid.count, total.count) };
}

function getMonthlyRevenue(year) {
  return db.prepare(`
    SELECT period_month as month,
           SUM(CASE WHEN ${paidInvoiceSql('status')} THEN amount ELSE 0 END) as revenue,
           COUNT(*) as total_invoices,
           SUM(CASE WHEN ${paidInvoiceSql('status')} THEN 1 ELSE 0 END) as paid_count,
           SUM(CASE WHEN status='unpaid' THEN 1 ELSE 0 END) as unpaid_count
    FROM invoices WHERE period_year=?
    GROUP BY period_month ORDER BY period_month
  `).all(year);
}

function getDashboardStats() {
  const now = getCurrentDateInTimezone();
  const m = now.getMonth() + 1;
  const y = now.getFullYear();
  // Lunas = status paid ATAU lunas, sama dengan utils/adminDashboardFinance
  // (APK). Hanya hitung baca; pembayaran tidak diubah.
  // thisMonth di sini = tagihan PERIODE bulan ini yang lunas
  // (period_month), BUKAN diterima bulan ini menurut paid_at.
  const totalRevenue  = db.prepare("SELECT SUM(amount) as t FROM invoices WHERE LOWER(status) IN ('paid','lunas')").get();
  const thisMonth     = db.prepare("SELECT SUM(amount) as t FROM invoices WHERE LOWER(status) IN ('paid','lunas') AND period_month=? AND period_year=?").get(m, y);
  const split = receivablePeriod.getReceivableSplit(db, now);
  const pendingAmount = { t: split.allAmount };
  const unpaidCount   = { c: split.allCount };
  // Target penagihan REAL periode berjalan: total tagihan periode ini.
  const period = db.prepare("SELECT SUM(amount) as total, SUM(CASE WHEN LOWER(status) IN ('paid','lunas') THEN amount ELSE 0 END) as paid, SUM(CASE WHEN LOWER(status)='unpaid' THEN amount ELSE 0 END) as unpaid, SUM(CASE WHEN COALESCE(LOWER(status),'') NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END) as other, COUNT(*) as count, SUM(CASE WHEN LOWER(status) IN ('paid','lunas') THEN 1 ELSE 0 END) as paid_count, SUM(CASE WHEN LOWER(status)='unpaid' THEN 1 ELSE 0 END) as unpaid_count, SUM(CASE WHEN COALESCE(LOWER(status),'') NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count, COUNT(DISTINCT CASE WHEN LOWER(status) IN ('paid','lunas') THEN customer_id END) as paid_customers, COUNT(DISTINCT CASE WHEN LOWER(status)='unpaid' THEN customer_id END) as unpaid_customers FROM invoices WHERE period_month=? AND period_year=?").get(m, y);
  const periodTotal = Number(period?.total || 0), periodPaid = Number(period?.paid || 0);
  const periodUnpaid = Number(period?.unpaid || 0), periodOther = Number(period?.other || 0);
  return {
    totalRevenue:  totalRevenue.t  || 0,
    thisMonth:     thisMonth.t     || 0,
    // Semua periode (piutang total). Dashboard periode ini memakai
    // periodUnpaid/periodUnpaidCount agar selaras dengan target periode.
    pendingAmount: pendingAmount.t || 0,
    unpaidCount:   unpaidCount.c   || 0,
    allPendingAmount: pendingAmount.t || 0,
    allUnpaidCount:   unpaidCount.c   || 0,
    allUnpaidCustomers: split.allCustomers || 0,
    // Piutang tertagih sekarang vs periode depan (belum tertagih).
    // Pelanggan unik per kelompok, sesuai tagihan yang ditampilkan.
    duePendingAmount: split.dueAmount,
    dueUnpaidCount: split.dueCount,
    dueUnpaidCustomers: split.dueCustomers || 0,
    futurePendingAmount: split.futureAmount,
    futureUnpaidCount: split.futureCount,
    futureUnpaidCustomers: split.futureCustomers || 0,
    periodMonth: m, periodYear: y,
    periodTotal, periodPaid,
    periodUnpaid,
    periodOther,
    periodCount: Number(period?.count || 0),
    periodPaidCount: Number(period?.paid_count || 0),
    periodPaidCustomers: Number(period?.paid_customers || 0),
    periodUnpaidCount: Number(period?.unpaid_count || 0),
    periodUnpaidCustomers: Number(period?.unpaid_customers || 0),
    periodOtherCount: Number(period?.other_count || 0),
    // Rekonsiliasi: lunas + belum bayar + status lain = total periode.
    periodReconciled: periodPaid + periodUnpaid + periodOther === periodTotal,
    collectionPercent: periodTotal > 0 ? Math.round(periodPaid / periodTotal * 1000) / 10 : 0,
    collectionCountPercent: Number(period?.count || 0) > 0
      ? Math.round(Number(period?.paid_count || 0) / Number(period.count) * 1000) / 10 : 0,
  };
}

function getRecentPayments(limit = 8) {
  return db.prepare(`
    SELECT i.*, c.name as customer_name FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    WHERE ${paidInvoiceSql('i.status')} ORDER BY i.paid_at DESC LIMIT ?
  `).all(limit);
}

// Piutang tertinggi = nominal terbesar periode berjalan & sebelumnya
// (bukan jumlah tagihan terbanyak, bukan periode depan). Periode depan
// tetap ditampilkan terpisah per pelanggan agar rekonsiliasi utuh.
function getTopUnpaid(limit = 5) {
  const idx = receivablePeriod.currentPeriodIndex(getCurrentDateInTimezone());
  return db.prepare(`
    SELECT c.name, c.phone,
      SUM(CASE WHEN ${receivablePeriod.duePeriodSql('i.')} THEN 1 ELSE 0 END) as unpaid_count,
      COALESCE(SUM(CASE WHEN ${receivablePeriod.duePeriodSql('i.')} THEN i.amount ELSE 0 END),0) as total_unpaid,
      SUM(CASE WHEN ${receivablePeriod.futurePeriodSql('i.')} THEN 1 ELSE 0 END) as future_unpaid_count,
      COALESCE(SUM(CASE WHEN ${receivablePeriod.futurePeriodSql('i.')} THEN i.amount ELSE 0 END),0) as future_total_unpaid
    FROM invoices i JOIN customers c ON i.customer_id = c.id
    WHERE i.status='unpaid'
    GROUP BY c.id
    HAVING total_unpaid > 0
    ORDER BY total_unpaid DESC, unpaid_count DESC, c.name ASC LIMIT ?
  `).all(idx, idx, idx, idx, limit);
}

function normalizePhoneDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  return d;
}
function escapeLike(v) {
  return String(v || '').replace(/[\\%_]/g, (c) => '\\' + c);
}

function getInvoicesByCustomerId(customerId) {
  const cid = Number(customerId);
  if (!Number.isFinite(cid) || cid <= 0) return [];
  return db.prepare(`
      SELECT i.*,
             c.name as customer_name,
             c.phone as customer_phone,
             c.address as customer_address,
             c.pppoe_username,
             c.genieacs_tag,
             c.connection_type,
             c.static_ip,
             c.status as customer_status,
             c.router_id,
             c.install_date,
             c.isolate_day,
             c.isolir_profile,
             p.name as package_name,
             p.price as package_price,
             r.name as router_name
      FROM invoices i
      JOIN customers c ON i.customer_id = c.id
      LEFT JOIN packages p ON c.package_id = p.id
      LEFT JOIN routers r ON c.router_id = r.id
      WHERE i.customer_id = ?
      ORDER BY i.period_year DESC, i.period_month DESC
    `).all(cid);
}

function getInvoicesByAny(val) {
  if (!val) return [];
  const raw = String(val || '').trim();
  const cleanVal = raw.replace(/\D/g, '');
  let customer = null;

  // Telepon: cocok persis sesudah normalisasi 0<->62 (bukan LIKE %digit%
  // yang bisa mengenai pelanggan lain).
  if (/^\+?[\d\s.()/-]+$/.test(raw) && cleanVal.length >= 9) {
    const wanted = normalizePhoneDigits(raw);
    const rows = db.prepare('SELECT id, phone FROM customers WHERE phone LIKE ?').all(`%${wanted.slice(-9)}`);
    customer = rows.find((r) => normalizePhoneDigits(r.phone) === wanted) || null;
  }

  if (!customer) {
    customer = db.prepare(`SELECT id FROM customers WHERE pppoe_username = ? OR genieacs_tag = ?`).get(raw, raw);
  }

  if (customer) return getInvoicesByCustomerId(customer.id);

  // Pencarian nama (publik): minimal 5 karakter, wildcard LIKE dinetralkan,
  // hasil dibatasi agar tidak bisa dipakai memanen data pelanggan.
  const keyword = raw.toLowerCase();
  if (keyword.length < 5) return [];
  const like = `%${escapeLike(keyword)}%`;
  return db.prepare(`
    SELECT i.*,
           c.name as customer_name,
           c.phone as customer_phone,
           c.address as customer_address,
           c.pppoe_username,
           c.genieacs_tag,
           c.connection_type,
           c.static_ip,
           c.mac_address,
           c.status as customer_status,
           c.router_id,
           c.install_date,
           c.isolate_day,
           c.isolir_profile,
           p.name as package_name,
           p.price as package_price,
           r.name as router_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN routers r ON c.router_id = r.id
    WHERE lower(c.name) LIKE ? ESCAPE '\\'
    ORDER BY i.period_year DESC, i.period_month DESC
    LIMIT 50
  `).all(like);
}

function getUnpaidInvoicesByCustomerId(customerId) {
  return db.prepare(`
    SELECT i.*, p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE i.customer_id = ? AND i.status = 'unpaid'
    ORDER BY i.period_year ASC, i.period_month ASC
  `).all(customerId);
}

function getTodayRevenue() {
  return db.prepare(`
    SELECT SUM(amount) as total, COUNT(*) as count 
    FROM invoices 
    WHERE ${paidInvoiceSql('status')} AND date(paid_at) = date(NOW_LOCAL())
  `).get();
}

/**
 * Buat tagihan susulan untuk bulan kalender **tanggal pasang** (prorata sisa hari),
 * hanya jika belum ada invoice periode itu. Dasar nominal: **harga reguler** paket (bukan harga promo).
 */
function createInstallProrataCatchUpInvoice(customerId) {
  const cid = Number(customerId);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('ID pelanggan tidak valid');

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');
  if (!customer.install_date) throw new Error('Isi tanggal pasang (install_date) di data pelanggan');

  const inst = parseInstallYMD(String(customer.install_date));
  if (!inst) throw new Error('Format tanggal pasang tidak valid (gunakan YYYY-MM-DD)');

  const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) throw new Error('Paket tidak ditemukan');
  if (!pkg.prorate_first_invoice) throw new Error('Paket ini belum mengaktifkan opsi prorata tagihan pertama');

  const periodMonth = inst.m;
  const periodYear = inst.y;

  const exists = db.prepare('SELECT id FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, periodMonth, periodYear);
  if (exists) {
    throw new Error(`Sudah ada tagihan untuk periode pasang ${String(periodMonth).padStart(2, '0')}/${periodYear}`);
  }

  const dim = daysInMonth(periodYear, periodMonth);
  const billableDays = Math.min(dim, Math.max(1, dim - inst.d + 1));
  const basePrice = Number(pkg.price) || 0;
  const baseAmount = Math.max(0, Math.round(basePrice * (billableDays / dim)));
  
  let taxAmount = 0;
  const metaParts = [`Susulan prorata bulan pasang (${billableDays}/${dim} hari, dasar harga reguler Rp ${basePrice.toLocaleString('id-ID')})`];

  // PPN
  if (pkg.use_ppn === 1) {
    const ppnPct = Number(pkg.ppn_percentage) || 11.0;
    const ppnVal = Math.round(baseAmount * (ppnPct / 100));
    taxAmount += ppnVal;
    metaParts.push(`PPN ${ppnPct}% (Rp ${ppnVal.toLocaleString('id-ID')})`);
  }

  // USO
  if (pkg.use_uso === 1) {
    const usoPct = Number(pkg.uso_percentage) || 1.75;
    const usoVal = Math.round(baseAmount * (usoPct / 100));
    taxAmount += usoVal;
    metaParts.push(`USO ${usoPct}% (Rp ${usoVal.toLocaleString('id-ID')})`);
  }

  const finalAmount = baseAmount + taxAmount;
  const notesAuto = `AUTO: ${metaParts.join(' | ')}`;

  let invoiceId = null;
  let assigned = null;
  db.transaction(() => {
    const r = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes) VALUES (?, ?, ?, ?, ?)').run(
      cid, periodMonth, periodYear, finalAmount, notesAuto
    );
    invoiceId = r.lastInsertRowid;
    assigned = assignGeneratedInvoiceUnique(invoiceId);
  })();

  return {
    invoiceId,
    uniqueCode: assigned ? assigned.uniqueCode : null,
    amountUnique: assigned ? assigned.amountUnique : null,
    amount: finalAmount,
    periodMonth,
    periodYear,
    customerName: customer.name,
    billableDays,
    daysInMonth: dim
  };
}

function updatePaymentInfo(invoiceId, data) {
  const { 
    gateway, order_id, link, reference, payload, expires_at 
  } = data;
  
  return db.prepare(`
    UPDATE invoices SET 
      payment_gateway = ?,
      payment_order_id = ?,
      payment_link = ?,
      payment_reference = ?,
      payment_payload = ?,
      payment_expires_at = ?
    WHERE id = ?
  `).run(gateway, order_id, link, reference, payload ? JSON.stringify(payload) : null, expires_at, invoiceId);
}

module.exports = {
  getInvoicesByAny,
  getInvoicesByCustomerId,
  getUnpaidInvoicesByCustomerId,
  renewCustomerPrepaidValidity,
  generateMonthlyInvoices, generateInvoiceForCustomer, createInstallProrataCatchUpInvoice, payInvoiceForCustomerPeriod, payInvoicesForCustomerMonths, getPaidMonthsForCustomerYear, getCustomerBillingYearSummary, getAllInvoices, getInvoiceById,
  markAsPaid, markAsUnpaid, deleteInvoice, isPaidInvoiceStatus, PAID_INVOICE_STATUSES, paidInvoiceSql, getLatestInvoiceForCustomer,
  getInvoiceSummary, getMonthlyRevenue,
  getDashboardStats, getRecentPayments, getTopUnpaid,
  getTodayRevenue,
  updatePaymentInfo
};
