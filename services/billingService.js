/**
 * Service: Logika Billing & Tagihan
 */
const db = require('../config/database');
const moneyPolicy = require('../utils/moneyRolePolicy');
const auditTrail = require('./auditTrailService');
const { getCurrentDateInTimezone, getWibNow, getSetting } = require('../config/settingsManager');
const receivablePeriod = require('../utils/receivablePeriod');
const moneyStatus = require('../utils/moneyStatus');
const invoiceDisplay = require('../utils/invoiceDisplay');
const uniqueCodeService = require('./uniqueCodeService');
const { logger } = require('../config/logger');
const m34 = () => require('./moneyAudit34Service');
// Audit34 T8: efek lunas (renew/activate/soundbox/notifikasi)
// ditunda sampai transaksi LUAR commit. markAsPaid di dalam
// transaksi pemanggil hanya menulis DB + mendaftarkan efek;
// pemanggil luar wajib flushDeferredPaidEffects() sesudah commit
// (rollback = efek dibuang lewat discardDeferredPaidEffects).
// Audit35 S10: pemilik efek tertunda adalah OBJEK TOKEN eksplisit
// dari wrapper terluar. markAsPaid TIDAK membuat pemilik diam-diam;
// transaksi luar/defer tanpa wrapper ditolak sebelum menulis DB,
// jadi efek tidak tertahan phantom/menahan pembayaran berikutnya.
let _deferredOwner = null;
function _runDeferredFx(owner) {
  for (const f of owner.effects) { try { f(); } catch (_) {} }
  return owner.effects.length;
}
function withDeferredPaidEffects(fn) {
  if (_deferredOwner !== null) return fn(); // bersarang: pemilik sama
  const owner = { token: Symbol('deferred-paid-effects'), effects: [] };
  _deferredOwner = owner;
  const finishOk = (r) => {
    if (_deferredOwner === owner) _deferredOwner = null;
    _runDeferredFx(owner); return r;
  };
  const finishErr = (e) => {
    if (_deferredOwner === owner) _deferredOwner = null;
    owner.effects.length = 0; throw e;
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.then(finishOk, finishErr);
    return finishOk(r);
  } catch (e) { return finishErr(e); }
}
function flushDeferredPaidEffects(token) {
  if (!_deferredOwner) return 0;
  if (token && token !== _deferredOwner.token) return 0; // bukan pemilik
  const owner = _deferredOwner; _deferredOwner = null;
  return _runDeferredFx(owner);
}
function discardDeferredPaidEffects(token) {
  if (!_deferredOwner) return 0;
  if (token && token !== _deferredOwner.token) return 0;
  const n = _deferredOwner.effects.length; _deferredOwner = null; return n;
}
function deferredPaidEffectsOwnerToken() {
  return _deferredOwner ? _deferredOwner.token : null;
}

// SATU definisi lunas tagihan untuk semua tampilan/laporan:
// status 'paid' ATAU 'lunas' (data lama). Hanya definisi baca —
// logika pembayaran/gateway/callback tidak diubah dari sini.
// Audit39 #4: definisi pusat utils/moneyStatus (LOWER/TRIM);
// helper di sini hanya nama lama agar pemanggil tidak berubah.
const PAID_INVOICE_STATUSES = moneyStatus.PAID_INVOICE_STATUSES;
const isPaidInvoiceStatus = moneyStatus.isPaidInvoiceStatus;
const isUnpaidInvoiceStatus = moneyStatus.isUnpaidStatus;
const isPendingMoneyStatus = moneyStatus.isPendingStatus;
// Potongan SQL definisi yang sama, mis. paidInvoiceSql('i.status').
const paidInvoiceSql = moneyStatus.paidInvoiceSql;
const unpaidInvoiceSql = moneyStatus.unpaidSql;
const pendingMoneySql = moneyStatus.pendingSql;
function getLatestInvoiceForCustomer(customerId) {
  const cid = moneyStatus.strictPositiveId44(customerId); // Audit45 #5
  if (!cid) return null;
  // Template WA pengingat/isolir butuh tagihan belum lunas terbaru;
  // bila tidak ada, tagihan terbaru apa pun (template lunas).
  return db.prepare(`
    SELECT * FROM invoices WHERE customer_id = ?
    ORDER BY CASE WHEN LOWER(TRIM(COALESCE(status, 'unpaid'))) IN ('paid', 'lunas') THEN 1 ELSE 0 END,
      period_year DESC, period_month DESC, id DESC LIMIT 1
  `).get(cid) || null;
}
function daysInMonth(year, month1to12) {
  return new Date(year, month1to12, 0).getDate();
}

function parseInstallYMD(installDate) {
  if (!installDate || typeof installDate !== 'string') return null;
  // Audit42 #14: tanggal kalender nyata saja; 31 Feb/31 Apr,
  // suffix sampah, dan jam mustahil ditolak, bukan diprorata.
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/
    .exec(installDate.trim());
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const hh = m[4] === undefined ? 0 : Number(m[4]);
  const mm = m[5] === undefined ? 0 : Number(m[5]);
  const ss = m[6] === undefined ? 0 : Number(m[6]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 ||
      d < 1 || d > daysInMonth(y, mo) || hh > 23 || mm > 59 || ss > 59) {
    return null;
  }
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
function strictNonNegativeInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string' && /^(0|[1-9]\d*)$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
function validPercent(raw, fallback) {
  const n = typeof raw === 'string' && raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
}
// Audit43 #7: nominal turunan tidak menebak. Flag/persen/promo
// rusak = tagihan ditahan dengan pesan perbaikan, bukan diam
// memakai harga penuh/default pajak/mematikan pajak.
function strictDerivedFlag(raw, label) {
  if (raw === undefined || raw === null ||
      (typeof raw === 'string' && raw.trim() === '')) return false;
  const parsed = moneyStatus.parseMoneyBoolean(raw);
  if (parsed === null) {
    const e = moneyPolicy.noEffectError(
      label + ' paket tidak terbaca; tagihan tidak dibuat agar nominal tidak salah. Perbaiki pengaturan paket dulu.', 400);
    e.invalidPackageDerived = true; throw e;
  }
  return parsed;
}
function strictDerivedPercent(raw, label) {
  if (typeof raw === 'boolean' || Array.isArray(raw) ||
      (raw !== null && typeof raw === 'object') ||
      raw === undefined || raw === null ||
      (typeof raw === 'string' && !/^-?\d+(\.\d+)?$/.test(raw.trim()))) {
    const e = moneyPolicy.noEffectError(
      label + ' paket belum terbaca padahal pajak aktif; tagihan tidak dibuat agar nominal tidak salah. Isi persen ' + label + ' di paket dulu.', 400);
    e.invalidPackageDerived = true; throw e;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    const e = moneyPolicy.noEffectError(
      label + ' paket wajib persen 0-100; tagihan tidak dibuat agar nominal tidak salah.', 400);
    e.invalidPackageDerived = true; throw e;
  }
  return n;
}
function computeInvoiceAmountAndMeta(customer, pkg, periodMonth, periodYear) {
  const month43 = strictNonNegativeInt(periodMonth);
  const year43 = strictNonNegativeInt(periodYear);
  if (month43 === null || month43 < 1 || month43 > 12 ||
      year43 === null || year43 < 2000 || year43 > 2100) {
    const e = moneyPolicy.noEffectError(
      'Periode tagihan tidak valid; tagihan tidak dibuat.', 400);
    e.invalidPackageDerived = true; throw e;
  }
  periodMonth = month43; periodYear = year43;
  const priceRaw = strictNonNegativeInt(pkg.price);
  if (priceRaw === null || priceRaw > 100000000) throw new Error('Harga paket tidak valid; tagihan Rp0 lunas tidak dibuat. Perbaiki harga paket dulu.');
  const price = priceRaw;
  let promoPrice = null;
  if (pkg.promo_price !== undefined && pkg.promo_price !== null &&
      !(typeof pkg.promo_price === 'string' && pkg.promo_price.trim() === '')) {
    promoPrice = strictNonNegativeInt(pkg.promo_price);
    if (promoPrice === null || promoPrice > 100000000 || promoPrice > price) {
      const e = moneyPolicy.noEffectError(
        'Harga promo paket tidak valid atau lebih mahal dari harga normal; tagihan tidak dibuat agar pelanggan tidak ditagih salah. Perbaiki harga promo dulu.', 400);
      e.invalidPackageDerived = true; throw e;
    }
  }
  let promoCycles = 0;
  if (pkg.promo_cycles !== undefined && pkg.promo_cycles !== null &&
      !(typeof pkg.promo_cycles === 'string' && pkg.promo_cycles.trim() === '')) {
    promoCycles = strictNonNegativeInt(pkg.promo_cycles);
    if (promoCycles === null || promoCycles > 120) {
      const e = moneyPolicy.noEffectError(
        'Siklus promo paket tidak terbaca; tagihan tidak dibuat agar promo tidak salah. Perbaiki siklus promo dulu.', 400);
      e.invalidPackageDerived = true; throw e;
    }
  }
  // Audit34 T7/S28: promo_cycles_used negatif/rusak = kuota HABIS,
  // bukan nol (promo tidak mengulang gratis).
  const promoUsedRaw = strictNonNegativeInt(customer.promo_cycles_used);
  const promoUsed = promoUsedRaw === null ? Number.MAX_SAFE_INTEGER : promoUsedRaw;
  const prorateEnabled = strictDerivedFlag(pkg.prorate_first_invoice, 'Prorata tagihan pertama');

  const usePromo = promoPrice != null && Number.isFinite(promoPrice) && promoCycles > 0 && promoUsed < promoCycles;
  let amount = usePromo ? promoPrice : price;

  const priorCount = countInvoicesForCustomer(customer.id);
  const isFirstEverInvoice = priorCount === 0;
  let prorated = false;
  let billableDays = null;
  let dim = null;

  if (prorateEnabled && isFirstEverInvoice && customer.install_date) {
    const inst = parseInstallYMD(String(customer.install_date));
    if (!inst) {
      const e = moneyPolicy.noEffectError(
        'Tanggal pasang pelanggan tidak valid; tagihan prorata pertama tidak dibuat agar tidak salah nominal. Perbaiki tanggal pasang dulu.', 400);
      e.invalidInstallDate = true;
      throw e;
    }
    if (inst.y === periodYear && inst.m === periodMonth) {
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
  if (strictDerivedFlag(pkg.use_ppn, 'PPN')) {
    const ppnPct = strictDerivedPercent(pkg.ppn_percentage, 'PPN');
    const ppnVal = Math.round(baseAmount * (ppnPct / 100));
    taxAmount += ppnVal;
    metaParts.push(`PPN ${ppnPct}% (Rp ${ppnVal.toLocaleString('id-ID')})`);
  }

  // USO Calculation
  if (strictDerivedFlag(pkg.use_uso, 'USO')) {
    const usoPct = strictDerivedPercent(pkg.uso_percentage, 'USO');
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
  if (!inv || String(inv.status || '').trim().toLowerCase() !== 'unpaid' || !(Number(inv.amount) > 0)) return null;
  try {
    return uniqueCodeService.ensureInvoiceQrisUnique(inv, false, { skipCleanup: true });
  } catch (e) {
    // Tagihan dua bulan depan (di luar basis bayar-dulu) tetap
    // ter-generate TANPA QR sendirian; QR gabungan basis
    // diterbitkan pintu lain saat basisnya tiba. Generate
    // tidak boleh rollback hanya karena QR belum boleh terbit.
    if (e && e.qrisBasisBayarDulu) return null;
    throw e;
  }
}
function assignMissingInvoiceUnique(invoiceId) {
  const inv = db.prepare(
    'SELECT id, customer_id, amount, status, qris_unique_code, qris_amount_unique FROM invoices WHERE id=?'
  ).get(invoiceId);
  if (!inv || String(inv.status || '').trim().toLowerCase() !== 'unpaid' || !(Number(inv.amount) > 0)) return null;
  return assignGeneratedInvoiceUnique(invoiceId);
}

function parseStrictGenerateInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : NaN;
  // Audit45 #5: boolean/array/objek ditolak ([12] bukan bulan 12),
  // angka raksasa tidak aman ditolak.
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  // Ketat: "12abc", "12.0", "0xC", "+12" ditolak, bukan parseInt longgar.
  if (!/^\d+$/.test(text)) return NaN;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : NaN;
}
function assertValidMonthYear(month, year) {
  const m = parseStrictGenerateInt(month);
  const y = parseStrictGenerateInt(year);
  if (!Number.isInteger(m) || m < 1 || m > 12) throw new Error('Bulan tidak valid (wajib 1-12)');
  if (!Number.isInteger(y) || y < 2020 || y > Math.max(2040, new Date().getFullYear() + 14)) {
    throw new Error('Tahun tidak valid');
  }
  return { month: m, year: y };
}
function generateMonthlyInvoices(month, year, opts = {}) {
  m34().assertNotMaintenance(db, 'generate tagihan');
  ({ month, year } = assertValidMonthYear(month, year));
  // Hanya generate untuk pelanggan aktif dan ditangguhkan.
  // Pelanggan isolir (suspended) TIDAK di-generate tagihan baru,
  // KECUALI pemanggil BC28 (opts.includeSuspended): pelanggan
  // yang sudah terisolir sebelum tgl 28 tetap wajib menerima QR
  // tagihan bulan depan, jadi tagihan bulan depan mereka harus
  // diterbitkan di situ (statusnya TIDAK diubah jadi aktif).
  const includeSuspended = opts && opts.includeSuspended === true;
  // P1 26 Des 2026: pemanggil BC28 wajib tahu pelanggan yang
  // generate-nya gagal/dilewati agar tidak dikirimi pesan
  // "sudah lunas" palsu. onSkipped(customer, reason, message)
  // hanya laporan; nilai kembali tetap jumlah tagihan terbit
  // (pemanggil lama tidak berubah). Tanpa onSkipped perilaku
  // lama persis, termasuk pelanggan tanpa paket tidak diambil.
  const onSkipped = opts && typeof opts.onSkipped === 'function'
    ? opts.onSkipped : null;
  const reportSkipped = (c, reason, message) => {
    if (!onSkipped) return;
    try { onSkipped(c, reason, message); } catch (_) {}
  };
  // Pelanggan ditangguhkan hanya diaktifkan kembali bila periode
  // tagihan sudah tiba menurut WIB. Generate bulan depan pada
  // BC tgl 28 (mis. Januari diterbitkan 28 Des) TIDAK boleh
  // mengaktifkan/BC/isolir mereka lebih awal; aktivasi menyusul
  // generate periode berjalan (termasuk jalur invoice sudah ada).
  const nowWibGen = getWibNow();
  const periodArrived = (year * 12 + month) <=
    (nowWibGen.getFullYear() * 12 + (nowWibGen.getMonth() + 1));
  const activateDeferredIfArrived = (c) => {
    if (periodArrived &&
        moneyStatus.normalizeCustomerStatusAlias45(c.status) === 'ditangguhkan') {
      db.prepare("UPDATE customers SET status = 'active' WHERE id = ? AND LOWER(TRIM(COALESCE(status,''))) IN ('ditangguhkan','deferred','paused')").run(c.id);
    }
  };
  // Audit32: data diambil DI DALAM transaksi (multi-proses tidak
  // duplikat dari snapshot basi); UNIQUE index jadi pagar akhir.
  let customers = [];
  let existingByCustomer = new Map();
  const insert = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, status, paid_at, paid_by_name)
    VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? = 'paid' THEN NOW_LOCAL() ELSE NULL END, ?)`);
  const repairZero = db.prepare(`UPDATE invoices
    SET status='paid', paid_at=NOW_LOCAL(), paid_by_name='Sistem (Rp0)',
        notes=CASE WHEN notes IS NULL OR TRIM(notes)='' THEN 'AUTO: nominal Rp0, ditandai lunas agar tidak macet'
                   ELSE notes || ' | AUTO: nominal Rp0, ditandai lunas agar tidak macet' END
    WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND COALESCE(amount,0) <= 0`);
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  let created = 0;
  const run = db.transaction(() => {
    // Dengan onSkipped (BC28) pelanggan tanpa paket ikut diambil
    // agar dilaporkan dilewati, bukan hilang diam-diam lalu
    // menerima pesan lunas palsu.
    const packageFilter = onSkipped ? '' : ' AND package_id IS NOT NULL';
    customers = db.prepare(includeSuspended
      ? "SELECT * FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) IN ('active','aktif','ditangguhkan','deferred','paused','suspended','isolated','isolir','terisolir')" + packageFilter
      : "SELECT * FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) IN ('active','aktif','ditangguhkan','deferred','paused')" + packageFilter).all(); // Audit45 #3
    const existing = db.prepare('SELECT id, customer_id FROM invoices WHERE period_month=? AND period_year=?').all(month, year);
    existingByCustomer = new Map(existing.map(e => [e.customer_id, e.id]));
    for (const c of customers) {
      if (existingByCustomer.has(c.id)) {
        // Tagihan lama Rp0 yang macet unpaid diperbaiki jadi lunas.
        repairZero.run(existingByCustomer.get(c.id));
        assignMissingInvoiceUnique(existingByCustomer.get(c.id));
        // Invoice bulan depan yang diterbitkan BC28 saat masih
        // ditangguhkan: periode tiba + generate ulang = aktif
        // sekarang (bukan dini pada tgl 28 bulan sebelumnya).
        activateDeferredIfArrived(c);
        continue;
      }
      // Baca ulang pelanggan DI DALAM transaksi (audit29): daftar
      // pelanggan diambil sebelum transaksi, counter promo di
      // memori bisa basi dan harga promo bocor melewati kuota.
      const freshCustomer = db.prepare('SELECT * FROM customers WHERE id=?').get(c.id);
      if (!freshCustomer) {
        reportSkipped(c, 'pelanggan-tidak-ada', 'Pelanggan tidak ditemukan saat generate.');
        continue;
      }
      if (!freshCustomer.package_id) {
        reportSkipped(freshCustomer, 'tanpa-paket',
          'Pelanggan belum memiliki paket; tagihan tidak diterbitkan. Isi paketnya dulu.');
        continue;
      }
      if (!(includeSuspended
            ? ['active', 'ditangguhkan', 'suspended', 'isolated']
            : ['active', 'ditangguhkan']).includes(
            moneyStatus.normalizeCustomerStatusAlias45(freshCustomer.status))) {
        reportSkipped(freshCustomer, 'status-nonaktif',
          'Status pelanggan ' + String(freshCustomer.status || '-') +
          '; tagihan baru tidak diterbitkan.');
        continue; // Audit45 #3
      }
      Object.assign(c, freshCustomer);
      const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(c.package_id);
      // Audit34 T7: guard pusat status/prepaid/harga (paket lama nonaktif tetap ditagih, keputusan Imam 25 Des 2026).
      const guard34 = m34().invoiceGenerationGuard({ customer: freshCustomer, pkg,
        allowActivation: includeSuspended });
      if (!guard34.ok) {
        // Termasuk prabayar (bukan selalu gagal: BC28 yang
        // memutuskan dari masa aktifnya), paket hilang/rusak.
        reportSkipped(freshCustomer, guard34.reason, guard34.message);
        continue;
      }
      let computed42;
      try {
        computed42 = computeInvoiceAmountAndMeta(c, pkg, month, year);
      } catch (e) {
        if (!e.invalidInstallDate && !e.invalidPackageDerived) throw e;
        try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
          kind: 'prorata_install_date_invalid', entityType: 'customer',
          entityId: c.id,
          reason: 'Generate tagihan dilewati: ' + e.message + ' Perbaiki data, lalu generate ulang periode ini.',
          dedupeKey: 'prorata-install-invalid:' + c.id + ':' + year + '-' + month }); } catch (_) {}
        reportSkipped(c, 'generate-dilewati', e.message);
        continue;
      }
      const { amount, bumpPromo: bump, notesAuto } = computed42;
      // Paket/promo Rp0: catat langsung LUNAS jujur, jangan invoice
      // unpaid Rp0 yang tidak bisa dibayar dan memicu isolir.
      const zeroPaid = !(Number(amount) > 0);
      const notes = zeroPaid
        ? [notesAuto, 'AUTO: nominal Rp0, ditandai lunas agar tidak macet'].filter(Boolean).join(' | ')
        : notesAuto;
      let inserted;
      try {
        inserted = insert.run(c.id, month, year, Math.max(0, Number(amount) || 0), notes,
          zeroPaid ? 'paid' : 'unpaid', zeroPaid ? 'paid' : 'unpaid',
          zeroPaid ? 'Sistem (Rp0)' : '');
      } catch (e) {
        if (/unique|constraint/i.test(String(e.message))) continue; // proses lain sudah membuat
        throw e;
      }
      if (!zeroPaid) assignGeneratedInvoiceUnique(inserted.lastInsertRowid);
      if (bump) { try { m34().ensureSchema34(db); db.prepare('UPDATE invoices SET promo_marker=? WHERE id=?').run(m34().promoMarkerForInvoice(inserted.lastInsertRowid, (strictNonNegativeInt(c.promo_cycles_used) ?? 0) + 1), inserted.lastInsertRowid); } catch (_) {} }
      if (bump) {
        bumpPromo.run(c.id);
        c.promo_cycles_used = (strictNonNegativeInt(c.promo_cycles_used) ?? 0) + 1;
      }

      // Ditangguhkan -> active hanya bila periode tagihan sudah
      // tiba (awal bulan berjalan), bukan saat BC28 menerbitkan
      // tagihan bulan depan lebih awal.
      activateDeferredIfArrived(c);

      created++;
    }
  });
  run();
  return created;
}

function generateInvoiceForCustomer(customerId, month, year) {
  m34().assertNotMaintenance(db, 'generate tagihan pelanggan');
  const cid = parseStrictGenerateInt(customerId);
  const { month: m, year: y } = assertValidMonthYear(month, year);
  if (!Number.isInteger(cid) || cid <= 0) throw new Error('Customer ID tidak valid');

  // Baca pelanggan/paket/tagihan + hitung promo + insert + bump
  // counter SATU transaksi (audit29): counter promo yang dibaca
  // di luar transaksi bisa basi sehingga harga promo bocor
  // melewati kuota siklus.
  let result = null;
  db.transaction(() => {
    const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');
    if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');

    const exists = db.prepare('SELECT id, amount, status FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, m, y);
    if (exists) {
      let zeroPaid = false;
      if (String(exists.status || '').trim().toLowerCase() === 'unpaid' &&
          !(Number(exists.amount) > 0)) {
        const fixed = db.prepare(`UPDATE invoices
          SET status='paid', paid_at=NOW_LOCAL(), paid_by_name='Sistem (Rp0)',
              notes=CASE WHEN notes IS NULL OR TRIM(notes)='' THEN 'AUTO: nominal Rp0, ditandai lunas agar tidak macet'
                         ELSE notes || ' | AUTO: nominal Rp0, ditandai lunas agar tidak macet' END
          WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND COALESCE(amount,0) <= 0`).run(exists.id);
        zeroPaid = fixed.changes === 1;
      }
      const assigned = zeroPaid ? null : assignMissingInvoiceUnique(exists.id);
      result = { created: false, invoiceId: exists.id, customerName: customer.name,
        zeroPaid, month: m, year: y,
        uniqueCode: assigned ? assigned.uniqueCode : null,
        amountUnique: assigned ? assigned.amountUnique : null };
      return;
    }

    const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
    if (!pkg) throw new Error('Paket pelanggan tidak ditemukan');
    // Audit34 T7: guard pusat semua jalur satuan/kolektor/API/WA/aktivasi.
    const guard34 = m34().invoiceGenerationGuard({ customer, pkg,
      allowActivation: ['suspended', 'isolated'].includes(moneyStatus.normalizeCustomerStatusAlias45(customer.status)) && customer._allowActivationGenerate === true }); // Audit45 #3
    if (!guard34.ok) throw new Error(guard34.message);

    const { amount, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(customer, pkg, m, y);
    const zeroPaid = !(Number(amount) > 0);
    const notes = zeroPaid
      ? [notesAuto, 'AUTO: nominal Rp0, ditandai lunas agar tidak macet'].filter(Boolean).join(' | ')
      : notesAuto;
    const r = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, status, paid_at, paid_by_name)
      VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? = 'paid' THEN NOW_LOCAL() ELSE NULL END, ?)`)
      .run(cid, m, y, Math.max(0, Number(amount) || 0), notes,
        zeroPaid ? 'paid' : 'unpaid', zeroPaid ? 'paid' : 'unpaid',
        zeroPaid ? 'Sistem (Rp0)' : '');
    const invoiceId = r.lastInsertRowid;
    const assigned = zeroPaid ? null : assignGeneratedInvoiceUnique(invoiceId);
    if (bump) { try { m34().ensureSchema34(db); db.prepare('UPDATE invoices SET promo_marker=? WHERE id=?').run(m34().promoMarkerForInvoice(invoiceId, (strictNonNegativeInt(customer.promo_cycles_used) ?? 0) + 1), invoiceId); } catch (_) {} }
    if (bump) {
      db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?').run(cid);
      customer.promo_cycles_used = (strictNonNegativeInt(customer.promo_cycles_used) ?? 0) + 1;
    }
    result = { created: true, invoiceId, customerName: customer.name,
      zeroPaid, month: m, year: y,
      uniqueCode: assigned ? assigned.uniqueCode : null,
      amountUnique: assigned ? assigned.amountUnique : null };
  })();
  return result;
}

function payInvoiceForCustomerPeriod(customerId, month, year, paidByName, notes) {
  const cid = moneyStatus.strictPositiveId44(customerId); // Audit45 #5
  const m = parseStrictGenerateInt(month);
  const y = parseStrictGenerateInt(year);
  if (cid === null) throw new Error('Customer ID tidak valid');
  assertValidMonthYear(m, y);

  const customer = db.prepare('SELECT id, name FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');

  const inv = db.prepare('SELECT id, status, amount, customer_id FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, m, y);
  if (inv) {
    const guard = moneyPolicy.invoicePayableGuard(inv, { expectedCustomerId: cid });
    if (!guard.ok) {
      if (guard.alreadyPaid) return { created: false, paid: false, alreadyPaid: true, invoiceId: inv.id, customerName: customer.name };
      throw moneyPolicy.noEffectError(guard.message, 409);
    }
  }

  const ensure = generateInvoiceForCustomer(cid, m, y);
  if (ensure.zeroPaid) {
    return { created: ensure.created, paid: true, alreadyPaid: !ensure.created,
      zeroPaid: true, invoiceId: ensure.invoiceId, customerName: ensure.customerName };
  }
  const paid = markAsPaid(ensure.invoiceId, paidByName, notes, { expectedCustomerId: cid });
  if (!paid.changes && !paid.alreadyPaid) {
    // Audit41: gagal lunas (maintenance/status berubah) bukan
    // sukses diam-diam; terbukti tanpa efek lunas untuk retry.
    throw moneyPolicy.noEffectError(paid.error ||
      'Tagihan belum terbukti lunas; tidak ada pembayaran yang dicatat.', 409);
  }
  if (!paid.changes) return { created: ensure.created, paid: false, alreadyPaid: Boolean(paid.alreadyPaid), error: paid.error || null, invoiceId: ensure.invoiceId, customerName: ensure.customerName };
  return { created: ensure.created, paid: true, alreadyPaid: false, invoiceId: ensure.invoiceId, customerName: ensure.customerName };
}

function payInvoicesForCustomerMonths(customerId, year, months, paidByName, notes, actor = null) {
  // Audit41: jalur multi-bulan tidak lewat markAsPaid, jadi guard
  // maintenance wajib eksplisit di sini sebelum tagihan dibuat/
  // dilunaskan (restore tidak tertimpa pembayaran baru).
  m34().assertNotMaintenance(db, 'pembayaran multi-bulan');
  // Audit42 #7: satu bulan rusak/duplikat = SEMUA ditolak sebelum
  // invoice dibuat/dilunasi; tidak ada bulan sah yang diam-diam
  // dibayar sebagian dari daftar yang salah.
  const cid = parseStrictGenerateInt(customerId);
  const y = parseStrictGenerateInt(year);
  if (!Number.isInteger(cid) || cid <= 0) {
    throw moneyPolicy.noEffectError('Customer ID tidak valid', 400);
  }
  try { assertValidMonthYear(1, y); } catch (e) {
    throw moneyPolicy.noEffectError(e.message, 400);
  }
  const rawMonths = Array.isArray(months) ? months : (months == null ? [] : [months]);
  if (!rawMonths.length) throw moneyPolicy.noEffectError('Pilih minimal 1 bulan', 400);
  const selectedMonths = rawMonths.map((m) => parseStrictGenerateInt(m));
  if (selectedMonths.some((m) => !Number.isInteger(m) || m < 1 || m > 12) ||
      new Set(selectedMonths).size !== selectedMonths.length) {
    throw moneyPolicy.noEffectError(
      'Daftar bulan tidak valid atau duplikat; seluruh pembayaran multi-bulan ditolak, tidak ada bulan yang dibayar. Perbaiki pilihan bulan lalu coba lagi.', 400);
  }
  selectedMonths.sort((a, b) => a - b);

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) throw moneyPolicy.noEffectError('Pelanggan tidak ditemukan', 404);
  if (!customer.package_id) throw moneyPolicy.noEffectError('Pelanggan belum memiliki paket');

  let pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) throw moneyPolicy.noEffectError('Paket pelanggan tidak ditemukan');

  const selectInv = db.prepare('SELECT id, status, amount FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1');
  const insertInv = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes) VALUES (?, ?, ?, ?, ?)');
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  // Catatan AUTO (promo siklus/prorata/PPN) dipertahankan saat
  // dilunaskan; catatan pembayaran ditambahkan, bukan menimpa
  // (audit29, sama seperti markAsPaid).
  const payInv = db.prepare(`UPDATE invoices SET status='paid', paid_at=NOW_LOCAL(), paid_by_name=?,
    notes=CASE WHEN ?='' THEN COALESCE(notes,'')
               WHEN notes IS NULL OR TRIM(notes)='' THEN ?
               ELSE notes || ' | ' || ? END
    WHERE id=? AND customer_id=? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid' AND amount > 0 AND amount = CAST(amount AS INTEGER)`);

  const summary = { customerName: customer.name, year: y, paidMonths: [], alreadyPaidMonths: [], createdMonths: [], totalAmount: 0, totalMonths: 0, paidInvoices: [] };
  const run = db.transaction(() => {
    for (const m of selectedMonths) {
      const inv = selectInv.get(cid, m, y);
      if (inv) {
        const guard = moneyPolicy.invoicePayableGuard(
          { ...inv, customer_id: cid }, { expectedCustomerId: cid });
        if (!guard.ok) {
          if (guard.alreadyPaid) { summary.alreadyPaidMonths.push(m); continue; }
          throw moneyPolicy.noEffectError(guard.message, 409);
        }
      }
      let invoiceId = inv ? inv.id : null;
      let amount = inv ? Number(inv.amount) : 0;
      if (!invoiceId) {
        // Baca ulang pelanggan+paket DI DALAM transaksi tiap
        // bulan (audit29): objek pelanggan dari sebelum transaksi
        // counter promonya basi — bump bulan sebelumnya hanya
        // mengubah DB, jadi semua bulan kena harga promo walau
        // kuota siklus sudah habis.
        const freshCustomer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
        if (!freshCustomer || !freshCustomer.package_id) {
          throw moneyPolicy.noEffectError('Data pelanggan berubah saat dibayar; pembayaran dibatalkan.', 409);
        }
        Object.assign(customer, freshCustomer);
        const freshPkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
        const guard34m = m34().invoiceGenerationGuard({ customer: freshCustomer, pkg: freshPkg });
        if (!guard34m.ok) throw moneyPolicy.noEffectError(guard34m.message, 409);
        if (!freshPkg) {
          throw moneyPolicy.noEffectError('Paket pelanggan berubah saat dibayar; pembayaran dibatalkan.', 409);
        }
        pkg = freshPkg;
        const { amount: computed, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(customer, pkg, m, y);
        // Audit32: Rp0 tidak me-rollback semua bulan: catat lunas Rp0.
        if (computed === 0) {
          const r0 = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, status, paid_at, paid_by_name)
            VALUES (?, ?, ?, 0, ?, 'paid', NOW_LOCAL(), 'Sistem (Rp0)')`)
            .run(cid, m, y, [notesAuto, 'AUTO: nominal Rp0, ditandai lunas'].filter(Boolean).join(' | '));
          summary.createdMonths.push(m); summary.paidMonths.push(m);
          summary.paidInvoices.push({ id: r0.lastInsertRowid, month: m, amount: 0 });
          summary.totalMonths += 1;
          if (bump) { bumpPromo.run(cid); customer.promo_cycles_used = (strictNonNegativeInt(customer.promo_cycles_used) ?? 0) + 1; }
          continue;
        }
        if (moneyPolicy.parsePositiveIntMoney(computed) === null) {
          throw moneyPolicy.noEffectError('Nominal tagihan periode ' + m + '/' + y + ' tidak valid; pembayaran dibatalkan.', 409);
        }
        const r = insertInv.run(cid, m, y, computed, notesAuto);
        invoiceId = r.lastInsertRowid;
        summary.createdMonths.push(m);
        amount = computed;
        // Audit32: invoice baru berkode unik sebelum dilunaskan.
        try { assignGeneratedInvoiceUnique(invoiceId); } catch (_) {}
        if (bump) {
          bumpPromo.run(cid);
          customer.promo_cycles_used =
            (strictNonNegativeInt(customer.promo_cycles_used) ?? 0) + 1;
        }
      }
      const paidRes = payInv.run(paidByName || 'Admin',
        notes || '', notes || '', notes || '', invoiceId, cid);
      let paidEventNoM = 1;
      if (paidRes.changes) { try { paidEventNoM = m34().bumpPaidEventNo(db, invoiceId); } catch (_) {} }
      if (!paidRes.changes) { throw moneyPolicy.noEffectError('Tagihan periode ' + m + '/' + y + ' berubah saat dibayar; pembayaran dibatalkan.', 409); }
      summary.paidInvoices.push({ id: invoiceId, month: m, amount, paidEventNo: paidEventNoM });
      summary.paidMonths.push(m);
      summary.totalAmount += (Number.isFinite(amount) ? amount : 0);
      summary.totalMonths += 1;
    }
    // Audit32: renew prepaid di dalam transaksi yang sama.
    if (summary.totalMonths > 0) renewCustomerPrepaidValidity(cid, summary.totalMonths, { deferActivate: true });
  });
  run();

  // Audit41: audit per tagihan yang benar-benar lunas di panggilan
  // ini (sama MARK_INVOICE_PAID jalur markAsPaid), sesudah commit.
  for (const pi of summary.paidInvoices) {
    try { auditTrail.logAuditTrail({
      action: 'MARK_INVOICE_PAID', entity_type: 'invoice',
      entity_id: String(pi.id),
      actor_type: (actor && actor.type) || 'payment',
      actor_id: (actor && actor.id) || null,
      actor_name: (actor && actor.name) || paidByName || 'Admin',
      details: { customer_id: cid, period: pi.month + '/' + y,
        amount: pi.amount, paid_by: paidByName || 'Admin',
        multiMonth: true, notes: notes || '' },
      ip_address: (actor && actor.ip) || null,
      user_agent: (actor && actor.userAgent) || null }); } catch (_) {}
  }
  if (summary.totalMonths > 0) {
    // Satu pembayaran multi-bulan = SATU notifikasi admin per
    // kanal (WA/Telegram/aplikasi), bukan berlipat per bulan.
    // Dedupe deterministik dari invoice+paid_event_no yang
    // benar-benar lunas di panggilan ini.
    try {
      const payNotify = require('./paymentNotifyService');
      const paidRows = summary.paidInvoices.filter((pi) => pi.amount > 0);
      const totalPaid = paidRows.reduce((sum, pi) => sum + pi.amount, 0);
      if (paidRows.length && totalPaid > 0) {
        const dedupeKey = paidRows.length === 1
          ? m34().invoicePaidDedupeKey(paidRows[0].id, paidRows[0].paidEventNo || 1)
          : 'payment:combined:' + paidRows
              .map((pi) => pi.id + ':' + (pi.paidEventNo || 1)).join('.');
        const periodText = paidRows.map((pi) =>
          moneyPolicy.periodLabel(pi.month, y)).join(', ');
        payNotify.notifyPaymentAdmin({
          dedupeKey,
          type: 'payment',
          title: paidRows.length === 1
            ? `💰 Pembayaran lunas INV-${paidRows[0].id}`
            : `💰 Pembayaran lunas gabungan ${paidRows.length} tagihan`,
          body: `${customer.name} periode ${periodText} ${payNotify.rupiah(totalPaid)} via ${paidByName || 'Admin'}.`,
          speech: `Pembayaran tagihan ${customer.name} sebesar ${payNotify.rupiah(totalPaid)} lunas.`,
          payload: { invoiceIds: paidRows.map((pi) => pi.id),
            invoiceId: paidRows[0].id, customerId: cid, amount: totalPaid },
          text: `✅ *PEMBAYARAN LUNAS*\n\n👤 *Nama:* ${customer.name}\n🧾 *Invoice:* ${paidRows.map((pi) => 'INV-' + pi.id).join(', ')}\n📅 *Periode:* ${periodText}\n💰 *Nominal:* ${payNotify.rupiah(totalPaid)}\n🏷️ *Via:* ${paidByName || 'Admin'}`
        });
        // Kasir/soundbox juga tepat satu untuk pembayaran ini.
        try {
          require('./soundboxService').queueSoundboxEvent({
            type: 'invoice',
            title: paidRows.length === 1
              ? 'Tagihan #' + paidRows[0].id
              : 'Tagihan gabungan #' + paidRows[0].id,
            amount: totalPaid,
            customerName: customer.name || 'Pelanggan',
            dedupeKey
          });
        } catch (_) {}
      }
    } catch (_) {}
  }

  return summary;
}

function getPaidMonthsForCustomerYear(customerId, year) {
  const cid = moneyStatus.strictPositiveId44(customerId); // Audit45 #5
  const y = parseStrictGenerateInt(year);
  if (cid === null) throw new Error('Customer ID tidak valid');
  assertValidMonthYear(1, y);
  const rows = db.prepare(`
    SELECT period_month
    FROM invoices
    WHERE customer_id=? AND period_year=? AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')
    ORDER BY period_month ASC
  `).all(cid, y);
  return rows.map(r => r.period_month);
}

function getCustomerBillingYearSummary(customerId, year) {
  const cid = moneyStatus.strictPositiveId44(customerId); // Audit45 #5
  const y = parseStrictGenerateInt(year);
  if (cid === null) throw new Error('Customer ID tidak valid');
  assertValidMonthYear(1, y);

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
  const statusNorm = String(status || '').trim().toLowerCase();
  if (statusNorm === 'paid' || statusNorm === 'lunas') { q += ` AND ${paidInvoiceSql('i.status')}`; }
  else if (statusNorm === 'unpaid') { q += ` AND ${unpaidInvoiceSql('i.status')}`; }
  else if (statusNorm && statusNorm !== 'all') {
    q += ' AND LOWER(TRIM(COALESCE(i.status,\'\'))) = ?'; params.push(statusNorm);
  }
  if (search) {
    q += " AND (c.name LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\' OR c.genieacs_tag LIKE ? ESCAPE '\\')";
    const s = `%${String(search).replace(/[\\%_]/g, (ch) => '\\' + ch)}%`;
    params.push(s, s, s);
  }
  q += ` ORDER BY i.period_year DESC, i.period_month DESC, c.name ASC LIMIT ${parseInt(limit)}`;
  const rows = db.prepare(q).all(...params);

  const mns = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agt','Sep','Okt','Nov','Des'];
  const customerUnpaidCache = {};
  const customerQrisCache = {};

  return rows.map(inv => {
    /* Label tampilan saja; paid_by_name/notes tersimpan utuh. */
    inv = { ...inv,
      paid_by_label: invoiceDisplay.paidByLabel(inv.paid_by_name),
      notes_label: invoiceDisplay.invoiceNotesLabel(inv.notes) };
    if (String(inv.status || '').trim().toLowerCase() === 'unpaid') {
      const cid = inv.customer_id;
      if (!customerUnpaidCache[cid]) {
        customerUnpaidCache[cid] = db.prepare(`
          SELECT id, period_month, period_year, amount, qris_amount_unique, qris_unique_code
          FROM invoices
          WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid'
          ORDER BY period_year ASC, period_month ASC
        `).all(cid);
      }
      // Basis bayar-dulu sama persis QR terbit: tunggakan s.d.
      // bulan depan. Februari (dua bulan depan) TIDAK ikut
      // total akumulasi maupun nominal QRIS tampil admin,
      // supaya angka tampil = nominal QR gabungan yang bisa
      // dibayar pelanggan.
      const basisMaxIdx = uniqueCodeService.qrisBasisMaxIdx();
      const unpaidList = (customerUnpaidCache[cid] || []).filter((u) => {
        const idx = uniqueCodeService.periodIdxOf(u.period_month, u.period_year);
        return idx !== null && idx <= basisMaxIdx &&
          Number.isSafeInteger(Number(u.amount)) && Number(u.amount) > 0;
      });
      const unpaidCount = unpaidList.length;
      const totalUnpaidAmount = unpaidList.reduce((sum, u) => sum + (Number(u.amount) || 0), 0);
      const unpaidPeriods = unpaidList.map(u => moneyPolicy.periodLabel(u.period_month, u.period_year)).join(', ');

      // Nominal QRIS akumulasi tampil admin HANYA nominal QR
      // yang benar-benar sudah terbit untuk basis bayar-dulu
      // ini (snapshot anchor persis Des+Jan), satu sumber
      // dengan pintu tampil lain: basisPayableSummary tanpa
      // ensure (daftar admin tidak menerbitkan QR diam-diam).
      // Dulu QR basi jatuh ke total basis + kode lama (atau
      // total polos): nominal tampil beda dari QR terbit dan
      // bisa milik kandidat lain, admin menyuruh bayar nominal
      // yang tidak pernah diterbitkan untuk pelanggan ini.
      // Belum terbit = accumulatedQrisAmount null + alasan
      // jujur, UI menampilkan "belum terbit", bukan angka.
      if (!customerQrisCache[cid]) {
        customerQrisCache[cid] =
          uniqueCodeService.basisPayableSummary(cid);
      }
      const qrisSummary = customerQrisCache[cid];
      // Baris di luar basis (Februari) tidak menampilkan
      // akumulasi/QRIS basis seolah itu nominal tagihannya.
      const qrisBasisIncluded = unpaidList
        .some((u) => Number(u.id) === Number(inv.id));
      const accumulatedQrisAmount = qrisBasisIncluded &&
        qrisSummary.qrisAvailable
        ? qrisSummary.qrisAmountUnique : null;

      return {
        ...inv,
        unpaidCount,
        totalUnpaidAmount,
        unpaidPeriods,
        accumulatedQrisAmount,
        accumulatedQrisCode: accumulatedQrisAmount !== null
          ? qrisSummary.uniqueCode : null,
        accumulatedQrisIssued: accumulatedQrisAmount !== null,
        accumulatedQrisReason: qrisBasisIncluded
          ? (qrisSummary.qrisReason || null)
          : 'belum_masuk_basis_bayar_dulu',
        qrisBasisIncluded
      };
    }
    return {
      ...inv,
      unpaidCount: 1,
      totalUnpaidAmount: Number(inv.amount || 0),
      unpaidPeriods: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
      // Lunas/status lain: tidak ada nominal QRIS akumulasi
      // yang boleh ditampilkan/dipakai bayar lagi.
      accumulatedQrisAmount: null,
      accumulatedQrisCode: null,
      accumulatedQrisIssued: false,
      accumulatedQrisReason: 'sudah_lunas_atau_status_lain',
      qrisBasisIncluded: false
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

function renewCustomerPrepaidValidity(customerId, multiplier = 1, opts = {}) {
  try {
    const customer = db.prepare(`
      SELECT c.*, p.billing_type, p.duration_days
      FROM customers c
      LEFT JOIN packages p ON c.package_id = p.id
      WHERE c.id = ?
    `).get(customerId);

    if (!customer || !moneyStatus.isPrepaidBillingType(customer.billing_type)) {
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
    if (require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(customer.status) && !opts.deferActivate) {
      try {
        const customerSvc = require('./customerService');
        customerSvc.activateCustomer(customerId).then(r42 => {
          const act42 = require('../utils/activateResult')
            .interpretActivateResult(r42);
          if (!act42.ok) logger.warn(
            `[Prepaid Renewal] Auto activate belum terbukti untuk ${customer.name}: ${act42.message}`);
        }).catch(err => {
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
  const invId = moneyStatus.strictPositiveId44(invoiceId) ?? 0; // Audit45 #5
  if (!Number.isSafeInteger(invId) || invId <= 0) {
    return { changes: 0, alreadyPaid: false, error: 'ID tagihan tidak valid' };
  }
  // Guard + update SATU transaksi: status persis 'unpaid', nominal
  // integer positif, customer/nominal cocok bila pemanggil
  // menyebutkannya (actor.expectedCustomerId/expectedAmount).
  // Status asing/kosong TIDAK ditebak belum bayar.
  try { m34().assertNotMaintenance(db, 'pembayaran tagihan'); }
  catch (e) { return { changes: 0, alreadyPaid: false, error: e.message, maintenance: true }; }
  // Audit35 S10: di dalam transaksi luar / mode defer WAJIB ada
  // pemilik wrapper eksplisit; tanpa itu tolak SEBELUM menulis DB.
  const _inOuterTx35 = (() => { try { return db.inTransaction === true; } catch (_) { return false; } })();
  if ((_inOuterTx35 || (actor && actor.deferEffects)) && _deferredOwner === null) {
    return { changes: 0, alreadyPaid: false, deferredOwnerMissing: true,
      error: 'Pembayaran di dalam transaksi luar wajib dibungkus withDeferredPaidEffects agar efek lunas tidak tertahan; tidak ada perubahan yang ditulis.' };
  }
  // Anomali 26 Des #2: refund gateway yang mendahului lunas
  // (money_reversals review, order sama) menahan pelunasan ini
  // + Money Review mendesak; invoice tidak lunas bersih di atas
  // dana yang sudah dikembalikan gateway.
  try {
    const invOrderRow = db.prepare('SELECT payment_order_id FROM invoices WHERE id=?').get(invId);
    const guard = require('./moneyReversalService')
      .guardPaidAgainstPendingReversal(db, { kind: 'invoice', entityId: invId,
        orderId: (actor && actor.gatewayOrderId) ||
          (invOrderRow && invOrderRow.payment_order_id) || '' });
    if (guard.blocked) {
      return { changes: 0, alreadyPaid: false, reversalReview: true,
        error: 'Pelunasan ditahan: refund/chargeback order ini masuk sebelum lunas dan masih Money Review mendesak. Tagihan tidak dilunaskan; periksa review refund admin.' };
    }
  } catch (e) {
    if (e && /no such column/i.test(String(e.message))) {
      // Skema lama tanpa payment_order_id: cek tanpa order.
      try {
        const guard = require('./moneyReversalService')
          .guardPaidAgainstPendingReversal(db, { kind: 'invoice', entityId: invId });
        if (guard.blocked) {
          return { changes: 0, alreadyPaid: false, reversalReview: true,
            error: 'Pelunasan ditahan: refund/chargeback order ini masuk sebelum lunas dan masih Money Review mendesak. Tagihan tidak dilunaskan; periksa review refund admin.' };
        }
      } catch (_) {}
    }
  }
  let existing = null;
  let result = null;
  let finalNotes = '';
  let paidEventNo = 1;
  const runTx = db.transaction(() => {
    existing = db.prepare('SELECT id, customer_id, period_month, period_year, amount, status, notes FROM invoices WHERE id=?').get(invId);
    if (!existing) {
      result = { changes: 0, alreadyPaid: false, error: 'Invoice tidak ditemukan' };
      return;
    }
    const guard = moneyPolicy.invoicePayableGuard(existing, {
      expectedCustomerId: actor ? actor.expectedCustomerId : undefined,
      expectedAmount: actor ? actor.expectedAmount : undefined
    });
    if (!guard.ok) {
      result = { changes: 0, alreadyPaid: Boolean(guard.alreadyPaid),
        error: guard.alreadyPaid ? null : guard.message, invoice: existing };
      return;
    }
    finalNotes = existing.notes || '';
    if (notes) finalNotes = finalNotes ? `${finalNotes} | ${notes}` : notes;
    // Audit39 #1: jalur e-wallet/QRIS statis wajib mencatat
    // qris_paid_notif_id dalam UPDATE lunas yang sama (termasuk
    // invoice gabungan: pemanggil meneruskan notif yang sama ke
    // semua invoice gabungan; kas riil menghitung kode unik
    // sekali lewat baris yang nominal uniknya cocok notifikasi).
    // Tanpa ini kode unik terbukti tidak pernah terhitung kas.
    const qrisNotifId = Number(actor && actor.qrisPaidNotifId) > 0
      ? Number(actor.qrisPaidNotifId) : null;
    const hasQrisNotifCol = qrisNotifId !== null && (() => {
      try {
        return db.prepare('PRAGMA table_info(invoices)').all()
          .some((r) => String(r.name || '') === 'qris_paid_notif_id');
      } catch (_) { return false; }
    })();
    const upd = hasQrisNotifCol
      ? db.prepare(`
      UPDATE invoices SET status='paid', paid_at=NOW_LOCAL(), paid_by_name=?, notes=?,
        qris_paid_notif_id=?
      WHERE id=? AND customer_id=? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid'
        AND amount = ? AND amount > 0 AND amount = CAST(amount AS INTEGER)
    `).run(paidByName || 'Admin', finalNotes, qrisNotifId, invId, existing.customer_id, guard.amount)
      : db.prepare(`
      UPDATE invoices SET status='paid', paid_at=NOW_LOCAL(), paid_by_name=?, notes=?
      WHERE id=? AND customer_id=? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid'
        AND amount = ? AND amount > 0 AND amount = CAST(amount AS INTEGER)
    `).run(paidByName || 'Admin', finalNotes, invId, existing.customer_id, guard.amount);
    if (!upd.changes) {
      const fresh = db.prepare('SELECT id, customer_id, period_month, period_year, amount, status, notes FROM invoices WHERE id=?').get(invId);
      result = { changes: 0, alreadyPaid: Boolean(fresh && isPaidInvoiceStatus(fresh.status)),
        error: fresh && isPaidInvoiceStatus(fresh.status) ? null
          : 'Tagihan berubah saat dibayar; muat ulang sebelum membayar.',
        invoice: fresh || existing };
      existing = fresh || existing;
      return;
    }
    // Audit34 T14: paid_event_no naik tiap lunas lagi (dedupe baru).
    try { paidEventNo = m34().bumpPaidEventNo(db, invId); } catch (_) {}
    result = { changes: upd.changes, alreadyPaid: false, paidEventNo,
      invoice: { ...existing, status: 'paid', amount: guard.amount } };
  });
  runTx();
  if (!result || !result.changes) return result || { changes: 0, alreadyPaid: false, error: 'Pembayaran gagal' };
  // Audit34 T8: bila masih di dalam transaksi luar (atau mode
  // defer eksplisit), efek ditunda; DB saja yang ditulis sekarang.
  const inOuterTx = (() => { try { return db.inTransaction === true; } catch (_) { return false; } })();
  if (_deferredOwner !== null && (inOuterTx || (actor && actor.deferEffects))) {
    const snapExisting = { ...existing }; const snapActor = actor; const snapPaidBy = paidByName; const snapEvent = paidEventNo;
    _deferredOwner.effects.push(() => runPaidEffects(snapExisting, snapPaidBy, snapActor, snapEvent));
    result.effectsDeferred = true;
    return result;
  }
  runPaidEffects(existing, paidByName, actor, paidEventNo);
  return result;
}
function runPaidEffects(existing, paidByName, actor, paidEventNo) {
  const invId = existing.id;
  const result = { changes: 1 };
  if (existing.customer_id) {
    renewCustomerPrepaidValidity(existing.customer_id, 1);

    // Auto-unisolate pascabayar jika semua tagihan sudah lunas
    try {
      // Buka isolir hanya tertahan tagihan jatuh tempo menurut
      // tanggal isolir pelanggan (bukan bulan berjalan sebelum
      // tanggalnya, bukan bulan depan).
      const custIso = db.prepare('SELECT isolate_day FROM customers WHERE id=?').get(existing.customer_id);
      const unpaidRows = db.prepare("SELECT period_month, period_year FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND amount>0").all(existing.customer_id);
      const unpaidRemaining = require('../utils/isolirSchedule')
        .blockingUnpaidInvoices({ now: getWibNow(),
          isolateDay: custIso?.isolate_day,
          fallbackDay: getSetting('isolir_day', 2),
          invoices: unpaidRows }).length;
      if (unpaidRemaining === 0) {
        const cust = db.prepare('SELECT id, status FROM customers WHERE id=?').get(existing.customer_id);
        // Terisolir dibuka; sudah aktif pun DIBUKTIKAN MikroTik
        // terbuka (status database aktif tapi secret masih
        // profil isolir = lunas tapi tidak reconnect). Nonaktif
        // dan ditangguhkan TIDAK dibuka oleh pembayaran.
        if (cust && (moneyStatus.isCustomerIsolatedLegacyStatus(cust.status) ||
            moneyStatus.isCustomerActiveStatus(cust.status))) {
          const customerSvc = require('./customerService');
          customerSvc.activateCustomer(existing.customer_id).then(r42 => {
            const act42 = require('../utils/activateResult')
              .interpretActivateResult(r42);
            if (!act42.ok) logger.warn(
              `[Billing] Auto-activate belum terbukti untuk customer ${existing.customer_id}: ${act42.message}`);
          }).catch(err => {
            logger.warn(`[Billing] Auto-activate error for customer ${existing.customer_id}: ${err.message}`);
          });
        }
      }
    } catch (_) {}
    if (!(actor && actor.deferNotify)) try {
      const cust = db.prepare('SELECT name FROM customers WHERE id=?').get(existing.customer_id);
      const soundboxSvc = require('./soundboxService');
      soundboxSvc.queueSoundboxEvent({
        type: 'invoice',
        title: 'Tagihan #' + invId,
        amount: existing.amount,
        customerName: cust?.name || 'Pelanggan',
        dedupeKey: m34().invoicePaidDedupeKey(invId, paidEventNo || 1)
      });
    } catch (e) {
      logger.warn('[Soundbox] Billing invoice event error: ' + (e?.message || e));
    }
    // Pembayaran wajib WA admin + Telegram + aplikasi (Imam 22 Des),
    // dari titik pusat lunas agar semua jalur (admin/kasir/kolektor/
    // agen/gateway/bot) tercakup sekali. WA pelanggan jalur lama tetap.
    if (!(actor && actor.deferNotify)) try {
      const cust = db.prepare('SELECT name FROM customers WHERE id=?').get(existing.customer_id);
      const payNotify = require('./paymentNotifyService');
      payNotify.notifyPaymentAdmin({
        dedupeKey: m34().invoicePaidDedupeKey(invId, paidEventNo || 1),
        type: 'payment',
        title: `💰 Pembayaran lunas INV-${invId}`,
        body: `${cust?.name || 'Pelanggan'} periode ${moneyPolicy.periodLabel(existing.period_month, existing.period_year)} ${payNotify.rupiah(existing.amount)} via ${paidByName || 'Admin'}.`,
        speech: `Pembayaran tagihan ${cust?.name || 'pelanggan'} sebesar ${payNotify.rupiah(existing.amount)} lunas.`,
        payload: { invoiceId: invId, customerId: existing.customer_id, amount: existing.amount },
        text: `✅ *PEMBAYARAN LUNAS*\n\n👤 *Nama:* ${cust?.name || 'Pelanggan'}\n🧾 *Invoice:* INV-${invId}\n📅 *Periode:* ${moneyPolicy.periodLabel(existing.period_month, existing.period_year)}\n💰 *Nominal:* ${payNotify.rupiah(existing.amount)}\n🏷️ *Via:* ${paidByName || 'Admin'}`
      });
    } catch (e) {
      logger.warn('[PaymentNotify] invoice paid error: ' + (e?.message || e));
    }
  }

  // Audit32: audit SELALU tercatat sesudah commit (Audit34 T8).
  {
    const finalNotes = existing.notes || '';
    actor = actor && (actor.type || actor.name) ? actor
      : { type: 'payment', name: String(paidByName || 'Admin') };
    auditTrail.logAuditTrail({
      action: 'MARK_INVOICE_PAID',
      entity_type: 'invoice',
      entity_id: String(invId),
      actor_type: actor.type || 'unknown',
      actor_id: actor.id || null,
      actor_name: actor.name || null,
      details: {
        customer_id: existing.customer_id,
        period: `${moneyPolicy.periodLabel(existing.period_month, existing.period_year)}`,
        amount: existing.amount,
        paid_by: paidByName || 'Admin',
        notes: finalNotes
      },
      ip_address: actor.ip || null,
      user_agent: actor.userAgent || null
    });
  }
}

/**
 * Approval pembayaran kolektor SATU jalur atomik (web + API sama):
 * klaim pending -> validasi invoice/customer/collector/nominal/
 * status -> markAsPaid, semua satu transaksi. Gagal sebelum lunas
 * = rollback, request kembali pending dan bisa ditindak lagi.
 * WA hanya dikirim pemanggil sesudah hasil changes nyata ini.
 */
function approveCollectorPaymentRequest({ requestId, actorRole, actorName, note } = {}) {
  m34().assertNotMaintenance(db, 'setujui pembayaran kolektor');
  const reqId = moneyStatus.strictPositiveId44(requestId) ?? 0; // Audit45 #5
  if (!Number.isSafeInteger(reqId) || reqId <= 0) {
    throw moneyPolicy.noEffectError('ID pengajuan kolektor tidak valid.');
  }
  let out = null;
  withDeferredPaidEffects(() => db.transaction(() => {
    const claim = db.prepare(`UPDATE collector_payment_requests
      SET status='approved', decided_by_role=?, decided_by_name=?,
          decided_note=?, decided_at=(NOW_LOCAL())
      WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`)
      .run(String(actorRole || 'admin'), String(actorName || 'Admin'),
        String(note || ''), reqId);
    if (!claim.changes) {
      const row = db.prepare('SELECT id, status FROM collector_payment_requests WHERE id=?').get(reqId);
      const e = moneyPolicy.noEffectError(!row
        ? 'Pengajuan kolektor tidak ditemukan.'
        : 'Pengajuan ini sudah diproses (status ' + row.status + '), tidak diproses ulang.', 409);
      e.alreadyDecided = Boolean(row);
      e.requestStatus = row ? row.status : null;
      throw e;
    }
    const reqRow = db.prepare('SELECT * FROM collector_payment_requests WHERE id=?').get(reqId);
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(reqRow.invoice_id);
    const guard = moneyPolicy.invoicePayableGuard(inv, {
      expectedCustomerId: reqRow.customer_id,
      expectedAmount: moneyPolicy.parsePositiveIntMoney(reqRow.amount) ?? undefined
    });
    if (!guard.ok) {
      const e = moneyPolicy.noEffectError(guard.alreadyPaid
        ? 'Tagihan sudah lunas sebelumnya; pengajuan tidak dilunaskan ulang.'
        : guard.message, 409);
      e.alreadyPaid = Boolean(guard.alreadyPaid);
      throw e;
    }
    if (moneyPolicy.parsePositiveIntMoney(reqRow.amount) === null) {
      throw moneyPolicy.noEffectError('Nominal pengajuan kolektor tidak valid.', 409);
    }
    const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(reqRow.customer_id);
    if (!customer) throw moneyPolicy.noEffectError('Data pelanggan tidak ditemukan.', 404);
    const collector = db.prepare('SELECT id, name, username, area, is_active FROM collectors WHERE id=?')
      .get(reqRow.collector_id);
    if (!collector) throw moneyPolicy.noEffectError('Data kolektor tidak ditemukan.', 404);
    const customerSvc = require('./customerService');
    if (!customerSvc.canCollectorAccessCustomer(collector, customer)) {
      throw moneyPolicy.noEffectError('Pelanggan tidak berada di wilayah tugas kolektor pengaju.', 403);
    }
    const collectorLabel = 'Kolektor ' + (collector.name || '') +
      (collector.username ? ' (@' + collector.username + ')' : '');
    const paidRes = markAsPaid(inv.id, collectorLabel,
      'Via Kolektor | ' + collectorLabel + ' | Disetujui ' +
        String(actorName || 'Admin') + (note ? ' | ' + note : ''),
      { type: String(actorRole || 'admin'), name: String(actorName || 'Admin'),
        expectedCustomerId: reqRow.customer_id, expectedAmount: guard.amount });
    if (!paidRes.changes) {
      const e = moneyPolicy.noEffectError(paidRes.alreadyPaid
        ? 'Tagihan sudah lunas sebelumnya; pengajuan tidak dilunaskan ulang.'
        : (paidRes.error || 'Tagihan berubah saat disetujui.'), 409);
      e.alreadyPaid = Boolean(paidRes.alreadyPaid);
      throw e;
    }
    out = { changes: 1, request: reqRow, invoice: { ...inv, status: 'paid' },
      customer, collector, amount: guard.amount, collectorLabel };
  })());
  return out;
}


// ── Batal lunas / hapus tagihan (audit31) ────────────────────
// Keduanya wajib alasan + actor dan tercatat audit trail dalam
// transaksi yang sama (audit gagal = seluruhnya batal).
// - Batal lunas HANYA dari status lunas (paid/lunas). Bila
//   lunasnya lewat saldo Seller (ledger invoice_payment yang
//   belum pernah di-reversal), saldo Seller dikembalikan persis
//   potongannya (amount_buy) + baris ledger reversal, atomik
//   dengan perubahan status. Catatan lama dipertahankan dan
//   ditambah jejak batal; order/link gateway lama dibersihkan
//   agar callback basi tidak melunaskan ulang diam-diam.
// - Hapus HANYA tagihan belum bayar. Tagihan lunas dilarang
//   dihapus (batalkan lunas dulu dengan alasan, baru hapus);
//   snapshot tagihan + alasan masuk audit sebelum baris hilang.
function invoiceActionActorReason(actor, reason) {
  const a = actor && typeof actor === 'object' ? actor : {};
  const cleanReason = String(reason || a.reason || '')
    .replace(/\s+/g, ' ').trim().slice(0, 500);
  const actorName = String(a.name || '').trim();
  const actorType = String(a.type || '').trim();
  if (!actorName || !actorType) {
    throw moneyPolicy.noEffectError(
      'Pelaku (actor) wajib tercatat untuk batal lunas/hapus tagihan.', 400);
  }
  if (cleanReason.length < 3) {
    throw moneyPolicy.noEffectError(
      'Alasan wajib diisi (minimal 3 karakter) untuk batal lunas/hapus tagihan.', 400);
  }
  return { actor: a, actorName, actorType, reason: cleanReason };
}
function invoiceTableColumns() {
  try {
    return new Set(db.prepare('PRAGMA table_info(invoices)').all()
      .map((r) => String(r.name || '')));
  } catch (_) { return new Set(); }
}
function auditInvoiceActionOrThrow(entry) {
  const logged = auditTrail.logAuditTrail(entry);
  if (logged === false) {
    throw new Error('Audit trail gagal dicatat; perubahan tagihan dibatalkan.');
  }
}

function markAsUnpaid(invoiceId, actor = null, reason = '') {
  // Audit39 #2: batal lunas (saldo Seller/pelanggan kembali)
  // ditahan selama maintenance restore, sama pembayaran.
  m34().assertNotMaintenance(db, 'batal lunas tagihan');
  const invId = moneyStatus.strictPositiveId44(invoiceId) ?? 0; // Audit45 #5
  if (!Number.isSafeInteger(invId) || invId <= 0) {
    throw moneyPolicy.noEffectError('ID tagihan tidak valid.', 400);
  }
  const { actor: a, actorName, actorType, reason: cleanReason } =
    invoiceActionActorReason(actor, reason);
  let out = null;
  db.transaction(() => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(invId);
    if (!inv) throw moneyPolicy.noEffectError('Tagihan tidak ditemukan.', 404);
    if (!isPaidInvoiceStatus(inv.status)) {
      throw moneyPolicy.noEffectError(
        'Hanya tagihan LUNAS yang bisa dibatalkan lunasnya. Status tagihan ini: ' +
        (String(inv.status || '').trim() || 'belum terbaca') + '.', 409);
    }

    // Reversal saldo Seller bila lunas terakhir lewat Seller dan
    // belum pernah di-reversal. Ledger tidak konsisten / saldo
    // tidak terbaca = batalkan seluruhnya untuk review admin,
    // jangan setengah jalan (status berubah, saldo tidak).
    let reversal = null;
    const hasLedger = (() => {
      try {
        return Boolean(db.prepare(
          "SELECT name FROM sqlite_master WHERE LOWER(TRIM(COALESCE(type,'')))='table' AND name='agent_transactions'"
        ).get());
      } catch (_) { return false; }
    })();
    if (hasLedger) {
      const tx = db.prepare(`
        SELECT * FROM agent_transactions
        WHERE LOWER(TRIM(COALESCE(type,'')))='invoice_payment' AND invoice_id=?
        ORDER BY id DESC LIMIT 1
      `).get(invId);
      if (tx) {
        const already = db.prepare(`
          SELECT id FROM agent_transactions
          WHERE LOWER(TRIM(COALESCE(type,'')))='invoice_payment_reversal' AND invoice_id=?
            AND note LIKE ?
          ORDER BY id DESC LIMIT 1
        `).get(invId, '%[reversal-tx:' + Number(tx.id) + ']%');
        if (!already) {
          const cost = Number(tx.amount_buy);
          const fee = Number(tx.fee);
          const amountInvoice = Number(tx.amount_invoice);
          const amountSell = Number(tx.amount_sell);
          if (!Number.isSafeInteger(cost) || cost <= 0 ||
              !Number.isSafeInteger(fee) || fee < 0 ||
              !Number.isSafeInteger(amountInvoice) ||
              amountInvoice !== cost + fee ||
              amountSell !== amountInvoice) {
            throw moneyPolicy.noEffectError(
              'Ledger pembayaran Seller untuk tagihan ini tidak konsisten; ' +
              'batal lunas ditahan untuk review admin, saldo tidak diubah.', 409);
          }
          const seller = db.prepare('SELECT id, name, balance FROM agents WHERE id=?')
            .get(tx.agent_id);
          if (!seller) {
            throw moneyPolicy.noEffectError(
              'Seller pemilik ledger pembayaran tidak ditemukan; batal lunas ditahan.', 409);
          }
          const before = Number(seller.balance);
          if (!Number.isSafeInteger(before) || before < 0) {
            throw moneyPolicy.noEffectError(
              'Saldo Seller belum terbaca utuh; batal lunas ditahan.', 409);
          }
          const after = before + cost;
          if (!Number.isSafeInteger(after)) {
            throw moneyPolicy.noEffectError('Saldo Seller melebihi batas aman; batal lunas ditahan.', 409);
          }
          const balUpd = db.prepare('UPDATE agents SET balance=? WHERE id=? AND balance=?')
            .run(after, seller.id, before);
          if (balUpd.changes !== 1) {
            throw moneyPolicy.noEffectError(
              'Saldo Seller berubah bersamaan; muat ulang lalu coba lagi.', 409);
          }
          const note = 'Reversal batal lunas tagihan #' + invId +
            ' [reversal-tx:' + Number(tx.id) + '] oleh ' + actorName +
            ': ' + cleanReason;
          const ins = db.prepare(`
            INSERT INTO agent_transactions (
              agent_id, type, invoice_id, customer_id,
              amount_invoice, amount_buy, amount_sell, fee,
              balance_before, balance_after, note, created_at
            ) VALUES (?, 'invoice_payment_reversal', ?, ?, ?, ?, ?, ?, ?, ?, ?, (NOW_LOCAL()))
          `).run(seller.id, invId, inv.customer_id, amountInvoice, cost,
            amountSell, fee, before, after, note);
          reversal = {
            txId: Number(ins.lastInsertRowid), originalTxId: Number(tx.id),
            agentId: Number(seller.id), agentName: seller.name || '',
            amount: cost, fee, balanceBefore: before, balanceAfter: after,
          };
        }
      }
    } else if (/^Agent\s/i.test(String(inv.paid_by_name || ''))) {
      throw moneyPolicy.noEffectError(
        'Tagihan lunas lewat Seller tetapi ledger Seller tidak terbaca; ' +
        'batal lunas ditahan untuk review admin.', 409);
    }

    // Audit33 F2: lunas pakai saldo pelanggan (paid_by_name=
    // 'Saldo pelanggan', ledger CUSTOMER_BALANCE negatif) wajib
    // saldo kembali persis ledger terakhir yang belum reversal,
    // atomik transaksi ini. Tidak konsisten = tahan review.
    let customerBalanceReversal = null;
    if (String(inv.paid_by_name || '').trim() === 'Saldo pelanggan') {
      const hasTopup = (() => { try { return Boolean(db.prepare(
        "SELECT name FROM sqlite_master WHERE LOWER(TRIM(COALESCE(type,'')))='table' AND name='customer_topup_requests'").get()); } catch (_) { return false; } })();
      if (!hasTopup) throw moneyPolicy.noEffectError(
        'Ledger saldo pelanggan tidak terbaca; batal lunas ditahan review admin.', 409);
      const ledgers = db.prepare(`SELECT * FROM customer_topup_requests
        WHERE customer_id=? AND UPPER(TRIM(COALESCE(payment_gateway,'')))='CUSTOMER_BALANCE'
          AND LOWER(TRIM(COALESCE(status,'')))='paid' AND amount < 0
        ORDER BY id DESC`).all(inv.customer_id);
      const match = ledgers.find((l) => {
        try { return Number(JSON.parse(l.payment_payload || '{}').invoiceId) === invId; }
        catch (_) { return false; }
      }) || (ledgers.length === 1 && Number(ledgers[0].amount) === -Number(inv.amount) ? ledgers[0] : null);
      if (!match) throw moneyPolicy.noEffectError(
        'Ledger potong saldo untuk tagihan ini tidak ditemukan/tidak persis; batal lunas ditahan review admin, saldo tidak diubah.', 409);
      const alreadyRev = db.prepare(`SELECT id FROM customer_topup_requests
        WHERE customer_id=? AND UPPER(TRIM(COALESCE(payment_gateway,'')))='CUSTOMER_BALANCE_REVERSAL'
          AND payment_reference LIKE ? ORDER BY id DESC LIMIT 1`)
        .get(inv.customer_id, '%[reversal-ledger:' + Number(match.id) + ']%');
      if (!alreadyRev) {
        const refund = -Number(match.amount);
        if (!Number.isSafeInteger(refund) || refund <= 0 || refund !== Number(inv.amount))
          throw moneyPolicy.noEffectError(
            'Nominal ledger saldo tidak sama dengan tagihan; batal lunas ditahan review admin.', 409);
        const custRow = db.prepare('SELECT id, balance FROM customers WHERE id=?').get(inv.customer_id);
        if (!custRow) throw moneyPolicy.noEffectError('Pelanggan pemilik saldo tidak ditemukan; batal lunas ditahan.', 409);
        const beforeBal = Number(custRow.balance ?? 0);
        if (!Number.isSafeInteger(beforeBal) || beforeBal < 0)
          throw moneyPolicy.noEffectError('Saldo pelanggan belum terbaca utuh; batal lunas ditahan.', 409);
        const afterBal = beforeBal + refund;
        if (db.prepare('UPDATE customers SET balance=? WHERE id=? AND COALESCE(balance,0)=?')
          .run(afterBal, inv.customer_id, beforeBal).changes !== 1)
          throw moneyPolicy.noEffectError('Saldo pelanggan berubah bersamaan; muat ulang lalu coba lagi.', 409);
        const insRev = db.prepare(`INSERT INTO customer_topup_requests
          (customer_id, amount, payment_gateway, payment_order_id, payment_reference, payment_payload, status, paid_at, created_at, updated_at)
          VALUES (?,?, 'CUSTOMER_BALANCE_REVERSAL', ?, ?, ?, 'paid', (NOW_LOCAL()), (NOW_LOCAL()), (NOW_LOCAL()))`)
          .run(inv.customer_id, refund, 'BALREV-' + invId + '-' + Number(match.id),
            'Reversal batal lunas tagihan #' + invId + ' [reversal-ledger:' + Number(match.id) + '] oleh ' + actorName + ': ' + cleanReason,
            JSON.stringify({ invoiceId: invId, originalLedgerId: Number(match.id), before: beforeBal, after: afterBal }));
        customerBalanceReversal = { ledgerId: Number(insRev.lastInsertRowid),
          originalLedgerId: Number(match.id), customerId: Number(inv.customer_id),
          amount: refund, balanceBefore: beforeBal, balanceAfter: afterBal };
      }
    }

    const cancelNote = 'BATAL LUNAS oleh ' + actorName + ': ' + cleanReason +
      ' (sebelumnya lunas via ' + (String(inv.paid_by_name || '').trim() || '-') +
      (inv.paid_at ? ' pada ' + inv.paid_at : '') + ')' +
      (reversal
        ? ' | Saldo Seller ' + (reversal.agentName || ('#' + reversal.agentId)) +
          ' dikembalikan Rp ' + reversal.amount.toLocaleString('id-ID') +
          ' (ledger reversal #' + reversal.txId + ')'
        : '') +
      (customerBalanceReversal
        ? ' | Saldo pelanggan dikembalikan Rp ' +
          customerBalanceReversal.amount.toLocaleString('id-ID') +
          ' (ledger reversal #' + customerBalanceReversal.ledgerId + ')'
        : '');
    const finalNotes = inv.notes ? String(inv.notes) + '\n' + cancelNote : cancelNote;
    const cols = invoiceTableColumns();
    const clearCols = ['payment_gateway', 'payment_order_id', 'payment_link',
      'payment_reference', 'payment_payload', 'payment_expires_at',
      'qris_paid_notif_id'].filter((c) => cols.has(c));
    const clearSql = clearCols.map((c) =>
      c === 'qris_paid_notif_id' ? c + '=NULL' : c + "=''").join(', ');
    const upd = db.prepare(`
      UPDATE invoices
      SET status='unpaid', paid_at=NULL, paid_by_name='', notes=?
      ${clearSql ? ', ' + clearSql : ''}
      WHERE id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')
    `).run(finalNotes, invId);
    if (upd.changes !== 1) {
      throw moneyPolicy.noEffectError(
        'Tagihan berubah saat dibatalkan; muat ulang sebelum mencoba lagi.', 409);
    }

    // Audit32: balik masa aktif prepaid + status isolir; laporan
    // kas turunan status invoice otomatis berbalik (cash_in tidak
    // terhubung per invoice, dicatat di audit).
    let prepaidRollback = null;
    try {
      const cust = db.prepare(`SELECT c.id, c.status, c.expired_at, p.billing_type, p.duration_days
        FROM customers c LEFT JOIN packages p ON p.id=c.package_id WHERE c.id=?`).get(inv.customer_id);
      const rollbackDays = m34().prepaidRollbackDays({ amount: inv.amount, durationDays: cust && cust.duration_days });
      if (rollbackDays > 0 && cust && moneyStatus.isPrepaidBillingType(cust.billing_type) && cust.expired_at) {
        const dur = rollbackDays;
        const exp = new Date(String(cust.expired_at).replace(' ', 'T'));
        if (!isNaN(exp.getTime())) {
          exp.setDate(exp.getDate() - dur);
          const y = exp.getFullYear(), mo = String(exp.getMonth() + 1).padStart(2, '0'), d = String(exp.getDate()).padStart(2, '0');
          const newExp = `${y}-${mo}-${d} 23:59:59`;
          const past = exp.getTime() < Date.now();
          db.prepare('UPDATE customers SET expired_at=?, status=? WHERE id=?')
            .run(newExp, past ? 'suspended' : cust.status, cust.id);
          prepaidRollback = { previousExpiredAt: cust.expired_at, newExpiredAt: newExp, durationDays: dur, suspended: past };
        }
      }
    } catch (e) {
      if (e && /audit/i.test(String(e.message))) throw e;
    }
    auditInvoiceActionOrThrow({
      action: 'MARK_INVOICE_UNPAID',
      entity_type: 'invoice',
      entity_id: String(invId),
      actor_type: actorType,
      actor_id: a.id || actorName,
      actor_name: actorName,
      details: {
        reason: cleanReason,
        customer_id: inv.customer_id,
        period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
        amount: inv.amount,
        previous_status: inv.status,
        previous_paid_at: inv.paid_at || null,
        previous_paid_by: inv.paid_by_name || '',
        seller_reversal: reversal,
        customer_balance_reversal: customerBalanceReversal,
        prepaid_rollback: prepaidRollback,
        cash_in_reversal: 'laporan kas turunan status invoice; tidak ada baris cash_in per invoice',
      },
      ip_address: a.ip || null,
      user_agent: a.userAgent || null,
    });
    out = { changes: 1, invoice: { ...inv, status: 'unpaid' }, reversal, customerBalanceReversal, prepaidRollback };
  })();
  return out;
}

function deleteInvoice(id, actor = null, reason = '') {
  // Audit39 #2: hapus tagihan ditahan selama maintenance.
  m34().assertNotMaintenance(db, 'hapus tagihan');
  const invId = moneyStatus.strictPositiveId44(id) ?? 0; // Audit45 #5
  if (!Number.isSafeInteger(invId) || invId <= 0) {
    throw moneyPolicy.noEffectError('ID tagihan tidak valid.', 400);
  }
  const { actor: a, actorName, actorType, reason: cleanReason } =
    invoiceActionActorReason(actor, reason);
  let out = null;
  db.transaction(() => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(invId);
    if (!inv) throw moneyPolicy.noEffectError('Tagihan tidak ditemukan.', 404);
    if (isPaidInvoiceStatus(inv.status)) {
      throw moneyPolicy.noEffectError(
        'Tagihan LUNAS tidak boleh dihapus. Batalkan lunasnya dulu ' +
        'dengan alasan (saldo Seller dikembalikan bila lewat Seller), ' +
        'baru hapus bila memang perlu.', 409);
    }
    if (String(inv.status || '').trim().toLowerCase() !== 'unpaid') {
      throw moneyPolicy.noEffectError(
        'Status tagihan belum terbaca (' +
        (String(inv.status || '').trim() || 'kosong') +
        '); hapus ditahan agar tagihan lunas tidak ikut terhapus.', 409);
    }
    // Snapshot lengkap (tanpa payload/link pembayaran) + alasan
    // masuk audit SEBELUM baris hilang, satu transaksi.
    const snapshot = {
      id: inv.id, customer_id: inv.customer_id,
      period_month: inv.period_month, period_year: inv.period_year,
      period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
      amount: inv.amount, status: inv.status,
      paid_at: inv.paid_at || null, paid_by_name: inv.paid_by_name || '',
      notes: inv.notes || '', created_at: inv.created_at || null,
      qris_unique_code: inv.qris_unique_code ?? null,
      qris_amount_unique: inv.qris_amount_unique ?? null,
      payment_gateway: inv.payment_gateway || '',
      payment_order_id: inv.payment_order_id || '',
    };
    // Audit33 R2 (keputusan): hapus tagihan promo BELUM lunas
    // mengembalikan kuota promo 1 siklus (promo belum terpakai
    // membayar), anti-dobel karena baris tagihan hilang atomik.
    // Tagihan promo lunas tidak bisa dihapus (batal lunas dulu),
    // kuotanya tetap terpakai.
    // Audit34 S28: penanda promo terstruktur, bukan regex notes
    // manual; pernah lunas (paid_event_no>0) kuota tetap terpakai.
    try { m34().ensureSchema34(db); } catch (_) {}
    const invFresh34 = db.prepare('SELECT promo_marker, paid_event_no FROM invoices WHERE id=?').get(invId) || {};
    const isPromoInvoice = Boolean(String(invFresh34.promo_marker || '').trim()) &&
      !(Number(invFresh34.paid_event_no || 0) > 0);
    let promoQuotaReturned = false;
    if (isPromoInvoice) {
      const updPromo = db.prepare(`UPDATE customers
        SET promo_cycles_used = MAX(0, COALESCE(promo_cycles_used,0) - 1) WHERE id=?`)
        .run(inv.customer_id);
      promoQuotaReturned = updPromo.changes === 1;
    }
    auditInvoiceActionOrThrow({
      action: 'DELETE_INVOICE',
      entity_type: 'invoice',
      entity_id: String(invId),
      actor_type: actorType,
      actor_id: a.id || actorName,
      actor_name: actorName,
      details: { reason: cleanReason, snapshot, promo_quota_returned: promoQuotaReturned },
      ip_address: a.ip || null,
      user_agent: a.userAgent || null,
    });
    // Anomali 26 Des #3: nominal unik tagihan yang dihapus
    // dikarantina 3 hari dalam transaksi yang sama; QR lama
    // tidak langsung mengkredit orang lain.
    if (inv.qris_amount_unique) {
      uniqueCodeService.quarantineUniqueAmount(
        inv.qris_amount_unique, 'invoice-delete:' + invId);
    }
    const result = db.prepare(
      "DELETE FROM invoices WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid'"
    ).run(invId);
    if (result.changes !== 1) {
      throw moneyPolicy.noEffectError(
        'Tagihan berubah saat dihapus; muat ulang sebelum mencoba lagi.', 409);
    }
    out = { changes: 1, invoice: snapshot, promoQuotaReturned };
  })();
  return out;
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
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN 1 ELSE 0 END) as unpaid_count,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN amount ELSE 0 END),0) as unpaid_amount,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END),0) as other_amount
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
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' AND ${receivablePeriod.futurePeriodSql('')} THEN 1 ELSE 0 END) as future_count,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' AND ${receivablePeriod.futurePeriodSql('')} THEN amount ELSE 0 END),0) as future_amount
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
           SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN 1 ELSE 0 END) as unpaid_count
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
  const totalRevenue  = db.prepare("SELECT SUM(amount) as t FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')").get();
  const thisMonth     = db.prepare("SELECT SUM(amount) as t FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') AND period_month=? AND period_year=?").get(m, y);
  const split = receivablePeriod.getReceivableSplit(db, now);
  const pendingAmount = { t: split.allAmount };
  const unpaidCount   = { c: split.allCount };
  // Target penagihan REAL periode berjalan: total tagihan periode ini.
  const period = db.prepare("SELECT SUM(amount) as total, SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN amount ELSE 0 END) as paid, SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN amount ELSE 0 END) as unpaid, SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END) as other, COUNT(*) as count, SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN 1 ELSE 0 END) as paid_count, SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN 1 ELSE 0 END) as unpaid_count, SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count, COUNT(DISTINCT CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN customer_id END) as paid_customers, COUNT(DISTINCT CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN customer_id END) as unpaid_customers FROM invoices WHERE period_month=? AND period_year=?").get(m, y);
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
  `).all(limit).map((r) => ({ ...r,
    paid_by_label: invoiceDisplay.paidByLabel(r.paid_by_name),
    notes_label: invoiceDisplay.invoiceNotesLabel(r.notes) }));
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
    WHERE LOWER(TRIM(COALESCE(i.status,'')))='unpaid'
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
  const cid = moneyStatus.strictPositiveId44(customerId); // Audit45 #5
  if (cid === null) return [];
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
    WHERE i.customer_id = ? AND LOWER(TRIM(COALESCE(i.status,''))) = 'unpaid'
    ORDER BY i.period_year ASC, i.period_month ASC
  `).all(customerId);
}

/**
 * Audit final v162: daftar pemblokir bayar kasir tertua-dulu.
 * Bukan hanya status 'unpaid': tagihan lebih tua berstatus
 * kosong/asing/pending TIDAK dianggap lunas/aman, jadi kasir
 * tidak bisa melompatinya membayar tagihan lebih baru (dan
 * membuka isolir) selagi status tagihan lama belum jelas.
 * Admin tetap bebas; fungsi ini hanya dipakai pagar kasir.
 */
function getCashierBlockingInvoicesByCustomerId(customerId) {
  return db.prepare(`
    SELECT i.*, p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE i.customer_id = ?
      AND LOWER(TRIM(COALESCE(i.status,''))) NOT IN ('paid','lunas')
    ORDER BY i.period_year ASC, i.period_month ASC, i.id ASC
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
function createInstallProrataCatchUpInvoice(customerId, actor = null) {
  // Audit41: tagihan susulan prorata = mutasi uang; maintenance
  // restore menolak sebelum invoice dibuat.
  m34().assertNotMaintenance(db, 'tagihan susulan prorata');
  const cid = moneyStatus.strictPositiveId44(customerId); // Audit45 #5
  if (cid === null) throw new Error('ID pelanggan tidak valid');
  let out = null;
  // Audit32: cek + hitung + insert SATU transaksi; Rp0 langsung
  // lunas; prepaid/status asing ditolak tegas.
  db.transaction(() => {
    const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');
    if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');
    if (!['active', 'suspended', 'isolated', 'ditangguhkan'].includes(moneyStatus.normalizeCustomerStatusAlias45(customer.status))) // Audit45 #3
      throw new Error('Status pelanggan tidak memungkinkan tagihan prorata: ' + (customer.status || '-'));
    if (!customer.install_date) throw new Error('Isi tanggal pasang (install_date) di data pelanggan');
    const inst = parseInstallYMD(String(customer.install_date));
    if (!inst) throw new Error('Format tanggal pasang tidak valid (gunakan YYYY-MM-DD)');
    const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
    if (!pkg) throw new Error('Paket tidak ditemukan');
    if (moneyStatus.isPrepaidBillingType(pkg.billing_type))
      throw new Error('Pelanggan prabayar tidak dibuatkan tagihan prorata pascabayar; masa aktif diatur expired_at.');
    if (!strictDerivedFlag(pkg.prorate_first_invoice, 'Prorata tagihan pertama')) throw new Error('Paket ini belum mengaktifkan opsi prorata tagihan pertama');
    const periodMonth = inst.m; const periodYear = inst.y;
    const exists = db.prepare('SELECT id FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, periodMonth, periodYear);
    if (exists) throw new Error(`Sudah ada tagihan untuk periode pasang ${String(periodMonth).padStart(2, '0')}/${periodYear}`);
    const dim = daysInMonth(periodYear, periodMonth);
    const billableDays = Math.min(dim, Math.max(1, dim - inst.d + 1));
    const guard34p = m34().invoiceGenerationGuard({ customer, pkg, allowActivation: true });
    if (!guard34p.ok) throw new Error(guard34p.message);
    const basePrice = strictNonNegativeInt(pkg.price);
    if (basePrice === null || basePrice > 100000000)
      throw new Error('Harga paket tidak valid; tagihan susulan prorata tidak dibuat. Perbaiki harga paket dulu.');
    const baseAmount = Math.max(0, Math.round(basePrice * (billableDays / dim)));
    let taxAmount = 0;
    const metaParts = [`Susulan prorata bulan pasang (${billableDays}/${dim} hari, dasar harga reguler Rp ${basePrice.toLocaleString('id-ID')})`];
    // Audit43 integrasi: sama computeInvoiceAmountAndMeta —
    // flag/persen rusak ditahan, bukan default pajak ditebak.
    if (strictDerivedFlag(pkg.use_ppn, 'PPN')) {
      const ppnPct = strictDerivedPercent(pkg.ppn_percentage, 'PPN');
      const ppnVal = Math.round(baseAmount * (ppnPct / 100));
      taxAmount += ppnVal; metaParts.push(`PPN ${ppnPct}% (Rp ${ppnVal.toLocaleString('id-ID')})`);
    }
    if (strictDerivedFlag(pkg.use_uso, 'USO')) {
      const usoPct = strictDerivedPercent(pkg.uso_percentage, 'USO');
      const usoVal = Math.round(baseAmount * (usoPct / 100));
      taxAmount += usoVal; metaParts.push(`USO ${usoPct}% (Rp ${usoVal.toLocaleString('id-ID')})`);
    }
    const finalAmount = baseAmount + taxAmount;
    const zeroPaid = !(finalAmount > 0);
    const notesAuto = `AUTO: ${metaParts.join(' | ')}` + (zeroPaid ? ' | nominal Rp0, ditandai lunas' : '');
    const r = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, status, paid_at, paid_by_name)
      VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ?='paid' THEN NOW_LOCAL() ELSE NULL END, ?)`)
      .run(cid, periodMonth, periodYear, finalAmount, notesAuto, zeroPaid ? 'paid' : 'unpaid',
        zeroPaid ? 'paid' : 'unpaid', zeroPaid ? 'Sistem (Rp0)' : '');
    const invoiceId = r.lastInsertRowid;
    const assigned = zeroPaid ? null : assignGeneratedInvoiceUnique(invoiceId);
    out = { invoiceId, uniqueCode: assigned ? assigned.uniqueCode : null,
      amountUnique: assigned ? assigned.amountUnique : null, amount: finalAmount,
      periodMonth, periodYear, customerName: customer.name, billableDays, daysInMonth: dim, zeroPaid };
  })();
  // Audit41: audit sesudah commit (pelaku dari route).
  try { auditTrail.logAuditTrail({
    action: 'INSTALL_PRORATA_INVOICE', entity_type: 'invoice',
    entity_id: String(out.invoiceId),
    actor_type: (actor && actor.type) || 'admin',
    actor_id: (actor && actor.id) || null,
    actor_name: (actor && actor.name) || 'Admin',
    details: { customer_id: cid, customerName: out.customerName,
      period: out.periodMonth + '/' + out.periodYear,
      amount: out.amount, billableDays: out.billableDays,
      daysInMonth: out.daysInMonth, zeroPaid: Boolean(out.zeroPaid) },
    ip_address: (actor && actor.ip) || null,
    user_agent: (actor && actor.userAgent) || null }); } catch (_) {}
  return out;
}

function updatePaymentInfo(invoiceId, data) {
  const { gateway, order_id, link, reference, payload, expires_at, method, expectedOrderId } = data || {};
  const invId = moneyStatus.strictPositiveId44(invoiceId) ?? 0; // Audit45 #5
  if (!Number.isSafeInteger(invId) || invId <= 0) return { changes: 0 };
  // Audit32: hanya tagihan unpaid; bila pemanggil menyebut order
  // lama yang diharapkan, wajib cocok (race callback sah tidak
  // jadi stale oleh penimpaan diam-diam). Link lama superseded.
  let res;
  db.transaction(() => {
    const cols = invoiceTableColumns();
    const sets = ['payment_gateway = ?', 'payment_order_id = ?', 'payment_link = ?',
      'payment_reference = ?', 'payment_payload = ?', 'payment_expires_at = ?'];
    const vals = [gateway || '', order_id || '', link || '', reference || '',
      payload ? JSON.stringify(payload) : null, expires_at || null];
    if (cols.has('payment_method')) { sets.push('payment_method = ?'); vals.push(method || ''); }
    let where = "id = ? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid'";
    vals.push(invId);
    if (expectedOrderId !== undefined && expectedOrderId !== null) {
      where += " AND COALESCE(payment_order_id,'') = ?";
      vals.push(String(expectedOrderId || ''));
    }
    res = db.prepare(`UPDATE invoices SET ${sets.join(', ')} WHERE ${where}`).run(...vals);
    if (res.changes === 1 && order_id) {
      try {
        const inv = db.prepare('SELECT amount FROM invoices WHERE id=?').get(invId);
        require('./moneyAudit32Service').recordPaymentLink(db, {
          entityType: 'invoice', entityId: invId, gateway, method: method || gateway,
          orderId: order_id, link, amount: inv ? inv.amount : null, expiresAt: expires_at || ''
        });
      } catch (_) {}
    }
  })();
  // Audit34 S18: link terbuat tetapi gagal simpan = review persisten.
  if (link && (!res || res.changes !== 1)) {
    try { require('./moneyAudit34Service').recordLinkSaveFailure(db, {
      entityType: 'invoice', entityId: invId, orderId: order_id,
      detail: 'updatePaymentInfo changes=' + (res ? res.changes : 'null') }); } catch (_) {}
  }
  return res;
}

module.exports = {
  getInvoicesByAny,
  getInvoicesByCustomerId,
  getUnpaidInvoicesByCustomerId, getCashierBlockingInvoicesByCustomerId,
  renewCustomerPrepaidValidity,
  generateMonthlyInvoices, generateInvoiceForCustomer, createInstallProrataCatchUpInvoice, payInvoiceForCustomerPeriod, payInvoicesForCustomerMonths, getPaidMonthsForCustomerYear, getCustomerBillingYearSummary, getAllInvoices, getInvoiceById,
  markAsPaid, markAsUnpaid, approveCollectorPaymentRequest, deleteInvoice, isPaidInvoiceStatus, isUnpaidInvoiceStatus, isPendingMoneyStatus, PAID_INVOICE_STATUSES, paidInvoiceSql, unpaidInvoiceSql, pendingMoneySql, getLatestInvoiceForCustomer,
  getInvoiceSummary, getMonthlyRevenue,
  getDashboardStats, getRecentPayments, getTopUnpaid,
  getTodayRevenue,
  updatePaymentInfo, parseInstallYMD, computeInvoiceAmountAndMeta, withDeferredPaidEffects, flushDeferredPaidEffects, discardDeferredPaidEffects, deferredPaidEffectsOwnerToken
};
