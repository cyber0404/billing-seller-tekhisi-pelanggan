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
 *
 * ACS/RX juga satu sumber di sini: ringkasan + alert ACS dibentuk
 * dari cache ACS yang sama dengan NOC (nocService), dengan ambang
 * yang sama (utils/acsSources). Dashboard tidak lagi menghitung
 * RX sendiri per jalur fallback (dulu: lemah segar saja di jalur
 * NOC, semua RX <=-25 termasuk kritis+basi di jalur customerDevice,
 * onus_weak OLT di jalur OLT) dan peringatan ACS basi/terputus
 * tidak lagi terkubur di baris sumber kecil.
 */
const crypto = require('crypto');
const { RX_WEAK_DBM, RX_CRITICAL_DBM } = require('../utils/acsSources');

const VOUCHER_TIMEOUT_MS = 8000;
const VOUCHER_PARTIAL_LABEL = 'aktivasi Mikhmon belum terbaca';
const VOUCHER_STOCK_PARTIAL_LABEL = 'stok MikroTik Voucher belum terbaca';
const SNAPSHOT_TTL_MS = 2500;
const ACS_TIMEOUT_MS = 2500;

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
    const status = String(row.status || '').trim().toLowerCase();
    stats.total += count;
    // Audit44 integrasi: alias legacy sama definisi tulis
    // pelanggan (aktif/isolir/terisolir/nonaktif/paused).
    if (status === 'active' || status === 'aktif') stats.active += count;
    else if (['ditangguhkan', 'deferred', 'paused'].includes(status)) {
      stats.deferred += count;
    } else if (status === 'suspended') stats.suspendedOnly += count;
    else if (['isolated', 'isolir', 'terisolir'].includes(status)) stats.isolated += count;
    else if (status === 'inactive' || status === 'nonaktif') stats.inactive += count;
  }
  stats.ditangguhkan = stats.deferred;
  stats.suspended = stats.suspendedOnly + stats.isolated;
  stats.other = Math.max(0, stats.total - stats.active - stats.deferred
    - stats.suspended - stats.inactive);
  stats.available = true;
  return stats;
}

function numOrNull(v) {
  return v === null || v === undefined || v === '' ||
    !Number.isFinite(Number(v)) ? null : Number(v);
}
function ageLabelMs(ageMs) {
  const sec = Math.round(Number(ageMs) / 1000);
  if (!Number.isFinite(sec) || sec < 0) return null;
  if (sec < 60) return sec + ' detik lalu';
  return Math.floor(sec / 60) + ' menit lalu';
}

/**
 * Alert ACS/RX SATU definisi untuk NOC (buildNocAlerts) dan banner
 * Dashboard: type/severity/count/stale/message persis sama.
 * weak = segar -27 < RX <= -25; critical = segar RX <= -27
 * (termasuk LOS segar); yang inform-nya basi masuk staleWeak/
 * staleCritical terpisah, tidak dicampur ke angka segar.
 */
function acsAlertsFromStats(stats) {
  const acs = stats && typeof stats === 'object' ? stats : {};
  const alerts = [];
  const push = (type, severity, count, stale, message, extra = {}) => {
    if (!(Number(count) > 0)) return;
    alerts.push({ id: type, type, severity, count: Number(count),
      stale: Boolean(stale), message, ...extra });
  };
  const acsStale = Boolean(acs.stale);
  const age = ageLabelMs(acs.ageMs);
  if (acs.configured && !acs.pending && acs.available === false) {
    push('acs-offline', 'critical', 1, acsStale, 'ACS TR-069 belum terhubung');
  } else if (acs.partial) {
    push('acs-partial', 'warning', 1, acsStale,
      'Sebagian server ACS TR-069 belum terhubung');
  }
  // Basi juga saat ACS terputus tetapi angka terakhir masih tampil
  // (retained): banner wajib menyebut keduanya, bukan angka basi
  // tampil seolah bacaan sekarang.
  if (acsStale && (acs.available || Number(acs.total) > 0)) {
    push('acs-stale', 'warning', 1, true,
      'Data ACS basi, menampilkan data terakhir' +
      (age ? ` (${age})` : ''));
  }
  push('rx-critical', 'critical', acs.critical, acsStale,
    `${Number(acs.critical) || 0} ONT redaman kritis (≤ ${RX_CRITICAL_DBM} dBm)` +
    (Number(acs.losFresh) > 0 ? `, termasuk ${acs.losFresh} LOS` : ''),
    { losCount: Number(acs.losCount) || 0, losFresh: Number(acs.losFresh) || 0 });
  push('rx-weak', 'warning', acs.weak ?? acs.rxWeak, acsStale,
    `${Number(acs.weak ?? acs.rxWeak) || 0} ONT redaman lemah (${RX_CRITICAL_DBM} < RX ≤ ${RX_WEAK_DBM} dBm)`);
  push('rx-stale-critical', 'warning', acs.staleCritical, true,
    `${Number(acs.staleCritical) || 0} ONT redaman kritis pada data basi`);
  push('rx-unknown', 'warning', acs.rxUnknown, acsStale,
    `${Number(acs.rxUnknown) || 0} ONT redaman belum terbaca`);
  const rank = { critical: 0, warning: 1, info: 2 };
  alerts.sort((a, b) => (rank[a.severity] - rank[b.severity]) ||
    a.type.localeCompare(b.type));
  return alerts;
}

/**
 * Ringkasan ACS snapshot dari statistik cache NOC. Angka RX hanya
 * angka bila benar-benar terbaca (ACS menjawab atau data terakhir
 * retained); belum terbaca = null, bukan 0 sehat palsu.
 * warning = weak + critical segar (RX <= -25), sama dengan label
 * kartu Peringatan Dashboard dan jumlah alert rx-weak+rx-critical
 * NOC.
 */
function acsSnapshotFromStats(stats, now = Date.now()) {
  const s = stats && typeof stats === 'object' ? stats : {};
  const total = numOrNull(s.total);
  const online = numOrNull(s.online);
  const rxKnown = numOrNull(s.rxKnown);
  const rxUnknown = numOrNull(s.rxUnknown);
  const rxRead = Boolean(s.available) ||
    (total !== null && total > 0 &&
      ((rxKnown || 0) + (rxUnknown || 0) > 0 || s.lastSuccessAt));
  const rxNum = (v) => (rxRead ? (numOrNull(v) ?? 0) : null);
  const weak = rxNum(s.weak ?? s.rxWeak);
  const critical = rxNum(s.critical);
  const lastSuccessAt = s.lastSuccessAt || null;
  const ageMs = numOrNull(s.ageMs) ??
    (lastSuccessAt ? Math.max(0, now - Number(lastSuccessAt)) : null);
  const snapshot = {
    configured: s.configured === null || s.configured === undefined
      ? null : Boolean(s.configured),
    available: Boolean(s.available),
    partial: Boolean(s.partial),
    pending: Boolean(s.pending),
    stale: Boolean(s.stale),
    timedOut: Boolean(s.timedOut),
    total,
    online,
    offline: total !== null && online !== null
      ? Math.max(0, total - online) : null,
    onlineViaPppoe: numOrNull(s.onlineViaPppoe),
    weak,
    rxWeak: weak,
    critical,
    warning: weak === null || critical === null ? null : weak + critical,
    staleWeak: rxNum(s.staleWeak),
    staleCritical: rxNum(s.staleCritical),
    losCount: rxNum(s.losCount),
    losFresh: rxNum(s.losFresh),
    losStale: rxNum(s.losStale),
    rxKnown: rxRead ? rxKnown : null,
    rxUnknown: rxRead ? rxUnknown : null,
    weakThresholdDbm: RX_WEAK_DBM,
    criticalThresholdDbm: RX_CRITICAL_DBM,
    redamanOk: Boolean(s.redamanOk),
    failedServers: (Array.isArray(s.servers) ? s.servers : [])
      .filter((srv) => srv && srv.available === false)
      .map((srv) => String(srv.name || 'ACS')),
    lastSuccessAt,
    lastUpdated: s.lastUpdated || null,
    ageMs,
    longestOffline: Array.isArray(s.longestOffline)
      ? s.longestOffline.slice(0, 8) : []
  };
  snapshot.alerts = acsAlertsFromStats({ ...s, ageMs });
  return snapshot;
}

/**
 * Snapshot ACS saja (tanpa voucher/keuangan) dari cache yang sama
 * dengan NOC, untuk /api/stats Dashboard yang harus tetap cepat.
 * Timeout/gagal = pending jujur, bukan klaim ACS terputus.
 */
async function getAcsSnapshot(opts = {}) {
  const getAcsStats = opts.getAcsStats || (() =>
    require('./nocService').getAcsStatsCachedEnriched());
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs) : ACS_TIMEOUT_MS;
  try {
    const stats = await Promise.race([
      getAcsStats(),
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs))
    ]);
    if (!stats) {
      return acsSnapshotFromStats({ pending: true, timedOut: true });
    }
    return acsSnapshotFromStats(stats);
  } catch (_) {
    return acsSnapshotFromStats({ pending: true, timedOut: true });
  }
}

async function buildSnapshot(deps, timeoutMs, hasDeps = false) {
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
  // ACS diambil sejajar (cache NOC, timeout sendiri) agar snapshot
  // tidak lebih lambat dari jalur voucher yang sudah ada. Fixture
  // tes (deps disuntik) tidak menyentuh ACS asli kecuali
  // getAcsStats ikut disuntik.
  let voucherSource = null;
  let timedOut = false;
  const voucherPromise = (async () => {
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
  })();
  const acsPromise = (deps.getAcsStats || !hasDeps)
    ? getAcsSnapshot({ getAcsStats: deps.getAcsStats })
    : Promise.resolve(null);
  const [, acs] = await Promise.all([voucherPromise, acsPromise]);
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
    voucherStock: stock || null,
    acs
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
  const build = buildSnapshot(opts.deps || {}, timeoutMs, Boolean(opts.deps));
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
  getAcsSnapshot,
  acsSnapshotFromStats,
  acsAlertsFromStats,
  resetDashboardSnapshotCache,
  customerStatsFromDb,
  withSellerRankAliases,
  VOUCHER_TIMEOUT_MS,
  VOUCHER_PARTIAL_LABEL,
  VOUCHER_STOCK_PARTIAL_LABEL,
  SNAPSHOT_TTL_MS,
  ACS_TIMEOUT_MS,
  RX_WEAK_DBM,
  RX_CRITICAL_DBM
};
