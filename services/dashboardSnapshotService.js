'use strict';
/**
 * Snapshot angka Dashboard web + NOC + APK dari SATU sumber.
 *
 * Dulu tiap permukaan menghitung sendiri dengan race timeout
 * voucher yang berbeda (Dashboard/APK 8 dtk, stok APK 6 dtk,
 * NOC 4 dtk), sehingga pada fetch dingin yang sama satu layar
 * menampilkan angka lengkap sedangkan layar lain "belum terbaca",
 * dan statistik pelanggan NOC (suspended+isolated) beda definisi
 * dari Dashboard/APK (suspended saja padahal labelnya
 * "Suspend/Isolir").
 *
 * Sekarang: satu snapshot (billing + statistik pelanggan +
 * keuangan + sumber voucher stok&omzet) dibuat sekali, dibagikan
 * ke pemanggil bersamaan dan selama TTL singkat, lengkap dengan
 * id + waktu buat + label sebagian voucher yang sama persis untuk
 * semua permukaan. Timeout voucher tidak membatalkan fetch-nya;
 * fetch tetap menghangatkan cache voucher untuk snapshot berikut.
 *
 * Privasi: snapshot memuat keuangan; pemanggil yang melayani
 * kasir/NOC publik WAJIB hanya mengambil bagian non-keuangan
 * (billing hitungan tagihan, custStats, meta voucher tanpa
 * nominal) seperti sebelumnya.
 */
const crypto = require('crypto');

const VOUCHER_TIMEOUT_MS = 8000;
const VOUCHER_PARTIAL_LABEL = 'aktivasi Mikhmon belum terbaca';
const VOUCHER_STOCK_PARTIAL_LABEL = 'stok MikroTik Voucher belum terbaca';
const SNAPSHOT_TTL_MS = 2500;

let cached = null; // { at, snapshot }
let pending = null;

function withSellerRankAliases(finance) {
  if (!finance) return null;
  const ranking = finance.omzet?.sellerRankingMonth || {};
  const rows = Array.isArray(ranking.rows) ? ranking.rows : [];
  const sellerRank = rows.map((r) => ({
    ...r, sellerName: r.name, omzet: r.amount, total: r.amount,
    sales: r.amount, qty: r.count, transactions: r.count
  }));
  const bySellerMonth = finance.voucherSource?.bySeller?.month;
  const sellerRankTotal = Array.isArray(bySellerMonth)
    ? bySellerMonth.reduce((sum, r) => sum + Number(r.amount || 0), 0)
    : rows.reduce((sum, r) => sum + Number(r.amount || 0), 0);
  return {
    ...finance, sellerRank, rankSeller: sellerRank, topSellers: sellerRank,
    sellerRankTotal, sellerRankPartial: Boolean(ranking.partial)
  };
}

// Statistik pelanggan satu definisi: suspended = suspended+isolated
// (label semua permukaan "Suspend/Isolir"/"Terisolir"), deferred =
// ditangguhkan+deferred. Rekonsiliasi:
// total = active + deferred + suspended + inactive + other.
function customerStatsFromDb(db) {
  const stats = {
    total: 0, active: 0, ditangguhkan: 0, deferred: 0,
    suspended: 0, suspendedOnly: 0, isolated: 0, inactive: 0,
    other: 0, available: false
  };
  const rows = db.prepare(
    'SELECT status, COUNT(*) AS c FROM customers GROUP BY status').all();
  for (const row of rows) {
    const count = Number(row.c || 0);
    const status = String(row.status || '').toLowerCase();
    stats.total += count;
    if (status === 'active') stats.active += count;
    else if (status === 'ditangguhkan' || status === 'deferred') {
      stats.deferred += count;
    } else if (status === 'suspended') stats.suspendedOnly += count;
    else if (status === 'isolated') stats.isolated += count;
    else if (status === 'inactive') stats.inactive += count;
  }
  stats.ditangguhkan = stats.deferred;
  stats.suspended = stats.suspendedOnly + stats.isolated;
  stats.other = Math.max(0, stats.total - stats.active - stats.deferred
    - stats.suspended - stats.inactive);
  stats.available = true;
  return stats;
}

async function buildSnapshot(deps, timeoutMs) {
  const db = deps.db || require('../config/database');
  const billingSvc = deps.billingSvc || require('./billingService');
  const getVoucherSourceSummary = deps.getVoucherSourceSummary
    || require('./voucherOmzetService').getVoucherSourceSummary;
  const getAdminDashboardFinance = deps.getAdminDashboardFinance
    || require('../utils/adminDashboardFinance').getAdminDashboardFinance;

  const generatedAt = Date.now();
  const billing = billingSvc.getDashboardStats();
  let custStats;
  try {
    custStats = customerStatsFromDb(db);
  } catch (_) {
    custStats = {
      total: 0, active: 0, ditangguhkan: 0, deferred: 0, suspended: 0,
      suspendedOnly: 0, isolated: 0, inactive: 0, other: 0,
      available: false
    };
  }

  // Satu fetch voucher lengkap (stok+omzet), satu timeout untuk
  // Dashboard/NOC/APK. Timeout/gagal = sumber null + label
  // sebagian yang sama; angka tercatat tidak tampil seolah lengkap.
  let voucherSource = null;
  let timedOut = false;
  try {
    voucherSource = await Promise.race([
      getVoucherSourceSummary({ includeStock: true }),
      new Promise((resolve) => setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, timeoutMs))
    ]);
  } catch (_) {
    voucherSource = null;
  }
  const omzet = voucherSource ? voucherSource.omzet : null;
  const stock = voucherSource ? voucherSource.stock : null;
  const omzetPartial = !omzet || !omzet.reportAvailable || Boolean(omzet.partial);
  const stockPartial = !stock || !stock.available;
  const voucherMeta = {
    available: Boolean(voucherSource),
    timedOut,
    timeoutMs,
    partial: omzetPartial,
    partialLabel: omzetPartial
      ? ((omzet && omzet.reportAvailable && omzet.partialLabel)
        || VOUCHER_PARTIAL_LABEL)
      : null,
    stockPartial,
    stockPartialLabel: stockPartial ? VOUCHER_STOCK_PARTIAL_LABEL : null,
    reportAvailable: Boolean(omzet && omzet.reportAvailable),
    fetchedAt: voucherSource ? (voucherSource.fetchedAt || null) : null,
    stale: Boolean(voucherSource && voucherSource.stale),
    cacheAgeMs: voucherSource && voucherSource.cacheAgeMs !== undefined
      ? voucherSource.cacheAgeMs : null
  };
  const meta = {
    id: crypto.randomBytes(8).toString('hex'),
    generatedAt,
    voucher: voucherMeta
  };

  let finance = null;
  try {
    finance = withSellerRankAliases(
      getAdminDashboardFinance(db, omzet || null));
    finance.snapshot = meta;
    if (finance.voucherSource) {
      finance.voucherSource = {
        ...finance.voucherSource,
        partial: voucherMeta.partial,
        partialLabel: voucherMeta.partialLabel,
        timedOut,
        stockPartial,
        stockPartialLabel: voucherMeta.stockPartialLabel,
        fetchedAt: voucherMeta.fetchedAt,
        stale: voucherMeta.stale
      };
    }
  } catch (_) {
    finance = null;
  }

  return {
    ...meta,
    billing,
    custStats,
    finance,
    voucherSource,
    voucherStock: stock || null
  };
}

/**
 * Ambil snapshot bersama. Pemanggil bersamaan berbagi satu build;
 * pemanggil dalam TTL menerima snapshot yang sama persis (id sama)
 * sehingga angka Dashboard/NOC/APK tidak selisih hanya karena
 * dihitung pada detik berbeda. `deps`/`timeoutMs`/`ttlMs` hanya
 * untuk fixture tes.
 */
async function getDashboardSnapshot(opts = {}) {
  const ttlMs = opts.ttlMs !== undefined ? Number(opts.ttlMs) : SNAPSHOT_TTL_MS;
  if (!opts.force && cached && Date.now() - cached.at < ttlMs) {
    return cached.snapshot;
  }
  if (pending) return pending;
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs) : VOUCHER_TIMEOUT_MS;
  const build = buildSnapshot(opts.deps || {}, timeoutMs);
  pending = build.then((snapshot) => {
    cached = { at: Date.now(), snapshot };
    return snapshot;
  }).finally(() => { pending = null; });
  return pending;
}

function resetDashboardSnapshotCache() {
  cached = null;
  pending = null;
}

module.exports = {
  getDashboardSnapshot,
  resetDashboardSnapshotCache,
  customerStatsFromDb,
  withSellerRankAliases,
  VOUCHER_TIMEOUT_MS,
  VOUCHER_PARTIAL_LABEL,
  VOUCHER_STOCK_PARTIAL_LABEL,
  SNAPSHOT_TTL_MS
};
