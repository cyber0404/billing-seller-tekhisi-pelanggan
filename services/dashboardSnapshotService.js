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
const { customerStatusGroup } = require('../utils/moneyStatus');

const VOUCHER_TIMEOUT_MS = 8000;
const VOUCHER_PARTIAL_LABEL = 'aktivasi Mikhmon belum terbaca';
const VOUCHER_STOCK_PARTIAL_LABEL = 'stok MikroTik Voucher belum terbaca';
// Imam 2026-12-25: snapshot diperbarui otomatis tiap 30 detik di
// server (warmer latar, satu build bersama), web/APK membaca
// snapshot yang sama. Tick warmer membangun dari cache sumber
// yang ada TANPA memaksa fetch voucher/ACS/OLT saat tidak ada
// yang membuka (beban STB); force sumber hanya tombol Refresh
// manual / penonton dashboard aktif. Build paksa dibatasi jeda
// minimum agar klik beruntun / banyak HP tidak menumpuk query
// MikroTik+ACS+OLT yang sama.
const SNAPSHOT_TTL_MS = 30000;
const SNAPSHOT_REFRESH_INTERVAL_MS = 30000;
const SNAPSHOT_FORCE_MIN_INTERVAL_MS = 5000;
const ACS_TIMEOUT_MS = 2500;
const OLT_TIMEOUT_MS = 2500;

let cached = null; // { at, snapshot }
let pending = null;
let lastForceBuildAt = 0;

function withSellerRankAliases(finance) {
  if (!finance) return null;
  const ranking = finance.omzet?.sellerRankingMonth || {};
  const rows = Array.isArray(ranking.rows) ? ranking.rows : [];
  const sellerRank = rows.map((r) => ({
    ...r, sellerName: r.name, omzet: r.amount, total: r.amount,
    sales: r.amount, qty: r.count, transactions: r.count
  }));
  // Total ranking = semua seller bulan ini SESUDAH reversal
  // (finance menghitungnya sebelum potong 5 teratas). Dulu total
  // dijumlah dari voucherSource.bySeller mentah pra-reversal,
  // sehingga total != jumlah baris ranking dan != omzet seller
  // bersih pada snapshot yang sama.
  const sellerRankTotal = Number.isFinite(Number(ranking.totalAmount))
    && ranking.totalAmount !== null && ranking.totalAmount !== undefined
    ? Number(ranking.totalAmount)
    : rows.reduce((sum, r) => sum + Number(r.amount || 0), 0);
  const sellerRankCount = Number.isFinite(Number(ranking.totalCount))
    && ranking.totalCount !== null && ranking.totalCount !== undefined
    ? Number(ranking.totalCount)
    : rows.reduce((sum, r) => sum + Number(r.count || 0), 0);
  return {
    ...finance, sellerRank, rankSeller: sellerRank, topSellers: sellerRank,
    sellerRankTotal, sellerRankCount,
    sellerRankPartial: Boolean(ranking.partial)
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
    // Kelompok satu definisi utils/moneyStatus.customerStatusGroup
    // (sama monitoring/NOC): alias legacy aktif/isolir/terisolir/
    // nonaktif/paused ikut kelompoknya, kosong/asing = other.
    const group = customerStatusGroup(status);
    if (group === 'active') stats.active += count;
    else if (group === 'deferred') stats.deferred += count;
    else if (group === 'inactive') stats.inactive += count;
    else if (group === 'suspended') {
      if (status === 'suspended') stats.suspendedOnly += count;
      else stats.isolated += count;
    }
  }
  stats.ditangguhkan = stats.deferred;
  stats.suspended = stats.suspendedOnly + stats.isolated;
  // Alias eksplisit label web/APK "Suspend/Isolir"/"Isolir":
  // angka yang sama persis, bukan hitungan kedua.
  stats.suspendIsolir = stats.suspended;
  stats.other = Math.max(0, stats.total - stats.active - stats.deferred
    - stats.suspended - stats.inactive);
  stats.available = true;
  return stats;
}

/**
 * Router MikroTik PPPoE + Voucher untuk snapshot bersama:
 * nama + peran saja (tanpa host/kredensial), klasifikasi satu
 * definisi dengan penjaga voucher (pengaturan eksplisit, nama,
 * bukti pemakaian DB). Tabel kosong/gagal baca = available
 * false jujur, bukan daftar karangan.
 */
function routersFromDb(db, settings) {
  try {
    const rows = db.prepare(
      'SELECT id, name, description, is_active FROM routers ORDER BY id ASC'
    ).all() || [];
    if (!rows.length) {
      return { available: false, pppoe: [], voucher: [], unknown: [] };
    }
    let cfg = settings;
    if (!cfg) {
      try { cfg = require('../config/settingsManager').getSettingsWithCache() || {}; }
      catch (_) { cfg = {}; }
    }
    const usage = { voucherRouterIds: new Set(), pppoeRouterIds: new Set() };
    const collect = (sql, set) => {
      try {
        for (const row of db.prepare(sql).all()) {
          if (row.router_id !== null && row.router_id !== undefined) {
            set.add(String(row.router_id));
          }
        }
      } catch (_) {}
    };
    collect('SELECT DISTINCT router_id FROM voucher_packages WHERE router_id IS NOT NULL', usage.voucherRouterIds);
    collect('SELECT DISTINCT router_id FROM voucher_batches WHERE router_id IS NOT NULL', usage.voucherRouterIds);
    collect('SELECT DISTINCT router_id FROM vouchers WHERE router_id IS NOT NULL', usage.voucherRouterIds);
    collect("SELECT DISTINCT router_id FROM customers WHERE router_id IS NOT NULL AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''", usage.pppoeRouterIds);
    const { classifyVoucherRouters } = require('../utils/voucherRouterGuard');
    const c = classifyVoucherRouters(rows, cfg, usage);
    const shape = (list) => list.map((r) => ({
      id: r.id, name: r.name || null, role: r.role || null
    }));
    return {
      available: true,
      pppoe: shape(c.pppoeRouters),
      voucher: shape(c.voucherRouters),
      unknown: shape(c.unknownRouters)
    };
  } catch (_) {
    return { available: false, pppoe: [], voucher: [], unknown: [] };
  }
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
 * Statistik ONU kartu Dashboard dari snapshot ACS yang sama
 * dengan web /admin/api/stats jalur utama + NOC: total = modem
 * inform TR-069, online = inform segar ATAU inform basi yang
 * sesi PPPoE-nya aktif (onlineViaPppoe, dari cache ACS
 * ter-enrich). Dulu endpoint APK membaca getAcsStatsCached()
 * tanpa enrich PPPoE secara terpisah sesudah snapshot, sehingga
 * online APK < online web dan waktunya pun beda dari snapshot.
 * Belum terbaca = null, bukan 0.
 */
function onuStatsFromAcs(acs) {
  const a = acs && typeof acs === 'object' ? acs : null;
  if (!a) {
    return {
      total: null, online: null, offline: null, warning: null,
      weak: null, critical: null, onlineViaPppoe: null,
      configured: null, available: false, partial: null,
      pending: true, stale: null, ageMs: null,
      rxKnown: null, rxUnknown: null, source: 'ACS',
      definition: 'modem inform TR-069; online = inform segar atau sesi PPPoE aktif'
    };
  }
  return {
    total: a.total ?? null,
    online: a.online ?? null,
    offline: a.offline ?? null,
    warning: a.warning ?? null,
    weak: a.weak ?? null,
    critical: a.critical ?? null,
    onlineViaPppoe: a.onlineViaPppoe ?? null,
    configured: a.configured ?? null,
    available: Boolean(a.available),
    partial: Boolean(a.partial),
    pending: Boolean(a.pending),
    stale: Boolean(a.stale),
    ageMs: a.ageMs ?? null,
    rxKnown: a.rxKnown ?? null,
    rxUnknown: a.rxUnknown ?? null,
    source: 'ACS',
    definition: 'modem inform TR-069; online = inform segar atau sesi PPPoE aktif'
  };
}

/**
 * Ringkasan OLT snapshot (tanpa host/komunitas SNMP): total ONU
 * PON dari cache/refresh OLT yang sama untuk web/APK. Belum
 * terbaca/timeout = angka null + pending, bukan 0.
 */
function oltSnapshotFromStats(stats, now = Date.now()) {
  if (!stats || typeof stats !== 'object') {
    return {
      available: false, partial: true, pending: true, stale: null,
      total: null, online: null, offline: null, weak: null,
      cachedAt: null, ageMs: null, errorCount: null, olts: []
    };
  }
  const cachedAt = stats.cached_at || null;
  const ageMs = numOrNull(stats.cache_age_ms) ??
    (cachedAt ? Math.max(0, now - new Date(cachedAt).getTime()) : null);
  const total = numOrNull(stats.onus_total);
  return {
    available: total !== null,
    partial: Boolean(stats.partial) || total === null,
    pending: false,
    stale: Boolean(stats.stale),
    total,
    online: numOrNull(stats.onus_online),
    offline: numOrNull(stats.onus_offline),
    weak: numOrNull(stats.onus_weak),
    cachedAt,
    ageMs: Number.isFinite(ageMs) ? ageMs : null,
    errorCount: Array.isArray(stats.errors) ? stats.errors.length : null,
    olts: (Array.isArray(stats.olts_summary) ? stats.olts_summary : [])
      .map((o) => ({
        id: o.id ?? null, name: o.name || 'OLT',
        status: o.status || null,
        total: numOrNull(o.onus_total), online: numOrNull(o.onus_online),
        offline: numOrNull(o.onus_offline), weak: numOrNull(o.onus_weak),
        cachedAt: o.cached_at || null,
        ageMs: numOrNull(o.cache_age_ms), stale: Boolean(o.stale)
      }))
  };
}

async function getOltSnapshot(opts = {}) {
  const getOltStats = opts.getOltStats || (() =>
    require('./oltService').getAllOltsStats(false,
      { forceRefresh: Boolean(opts.force),
        cacheOnly: !opts.force }));
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs) : OLT_TIMEOUT_MS;
  try {
    const stats = await Promise.race([
      getOltStats({ force: Boolean(opts.force),
        cacheOnly: !opts.force }),
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs))
    ]);
    if (!stats) return oltSnapshotFromStats(null);
    return oltSnapshotFromStats(stats);
  } catch (_) {
    return oltSnapshotFromStats(null);
  }
}

/**
 * Meta snapshot untuk label "Terakhir diperbarui + umur data"
 * web/APK: satu bentuk, umur dihitung saat disajikan (bukan saat
 * build) agar label jujur walau snapshot berumur 29 detik.
 */
function snapshotMeta(snapshot, now = Date.now()) {
  if (!snapshot) return null;
  const generatedAt = Number(snapshot.generatedAt) || null;
  const acs = snapshot.acs || null;
  const olt = snapshot.olt || null;
  return {
    id: snapshot.id,
    generatedAt,
    serverTime: now,
    ageMs: generatedAt ? Math.max(0, now - generatedAt) : null,
    ttlMs: SNAPSHOT_TTL_MS,
    refreshIntervalMs: SNAPSHOT_REFRESH_INTERVAL_MS,
    nextRefreshAt: generatedAt
      ? generatedAt + SNAPSHOT_REFRESH_INTERVAL_MS : null,
    voucher: snapshot.voucher,
    acs: acs ? {
      available: Boolean(acs.available), partial: Boolean(acs.partial),
      pending: Boolean(acs.pending), stale: Boolean(acs.stale),
      lastSuccessAt: acs.lastSuccessAt || null,
      ageMs: acs.lastSuccessAt
        ? Math.max(0, now - Number(acs.lastSuccessAt)) : (acs.ageMs ?? null)
    } : null,
    olt: olt ? {
      available: Boolean(olt.available), partial: Boolean(olt.partial),
      pending: Boolean(olt.pending), stale: olt.stale,
      cachedAt: olt.cachedAt || null,
      ageMs: olt.cachedAt
        ? Math.max(0, now - new Date(olt.cachedAt).getTime())
        : (olt.ageMs ?? null)
    } : null
  };
}

/**
 * Billing (billingService.getDashboardStats) dan finance
 * (utils/adminDashboardFinance) dulu menghitung periode +
 * belum bayar masing-masing; pembayaran yang masuk di antara
 * dua query (atau beda bulan di batas periode) membuat kartu
 * web, omzet, dan APK selisih dalam snapshot yang sama.
 * Sekarang finance = sumber tunggal periode/belum bayar:
 * field billing diturunkan darinya. totalRevenue tetap dari
 * billing (finance tidak menghitungnya). Murni, tanpa mutasi
 * input; pembayaran tidak disentuh.
 */
function reconcileBillingWithFinance(billing, finance) {
  const b = billing && typeof billing === 'object' ? { ...billing } : {};
  const pb = finance && finance.periodBill;
  const unpaid = finance && finance.unpaid;
  if (!pb || !unpaid) return b;
  const periodPaid = Number(pb.pppoe?.amount || 0);
  const periodTotal = Number(pb.pppoe?.totalAmount || 0);
  const periodUnpaid = Number(unpaid.period?.amount || 0);
  b.periodMonth = Number(pb.month) || b.periodMonth;
  b.periodYear = Number(pb.year) || b.periodYear;
  b.periodLabel = pb.periodLabel || b.periodLabel || null;
  b.periodTotal = periodTotal;
  b.periodPaid = periodPaid;
  // thisMonth billing web = tagihan periode ini lunas (PPPoE
  // saja). API memakai nama sama untuk diterima total; kontrak
  // di bawah memberi label eksplisit agar tidak tertukar.
  b.thisMonth = periodPaid;
  b.periodPaidCount = Number(pb.pppoe?.count || 0);
  b.periodPaidCustomers = Number(pb.pppoe?.customers || 0);
  b.periodCount = Number(pb.pppoe?.totalCount || 0);
  b.periodUnpaid = periodUnpaid;
  b.periodUnpaidCount = Number(unpaid.period?.count || 0);
  b.periodUnpaidCustomers = Number(unpaid.period?.customers || 0);
  b.periodOther = Math.max(0, periodTotal - periodPaid - periodUnpaid);
  b.periodOtherCount = Math.max(0,
    b.periodCount - b.periodPaidCount - b.periodUnpaidCount);
  b.duePendingAmount = Number(unpaid.due?.amount || 0);
  b.dueUnpaidCount = Number(unpaid.due?.count || 0);
  b.dueUnpaidCustomers = Number(unpaid.due?.customers || 0);
  b.futurePendingAmount = Number(unpaid.future?.amount || 0);
  b.futureUnpaidCount = Number(unpaid.future?.count || 0);
  b.futureUnpaidCustomers = Number(unpaid.future?.customers || 0);
  b.allPendingAmount = Number(unpaid.all?.amount || 0);
  b.allUnpaidCount = Number(unpaid.all?.count || 0);
  b.allUnpaidCustomers = Number(unpaid.all?.customers || 0);
  b.pendingAmount = b.allPendingAmount;
  b.unpaidCount = b.allUnpaidCount;
  b.periodReconciled =
    periodPaid + periodUnpaid + b.periodOther === periodTotal;
  b.collectionPercent = periodTotal > 0
    ? Math.round(periodPaid / periodTotal * 1000) / 10 : 0;
  b.collectionCountPercent = b.periodCount > 0
    ? Math.round(b.periodPaidCount / b.periodCount * 1000) / 10 : 0;
  return b;
}

/**
 * Kontrak angka dashboard SATU bentuk untuk
 * /api/customer/app/admin/dashboard dan .../dashboard/full
 * (dulu full tanpa billing/onuStats dan finance-nya beralias
 * rata yang tidak ada di dashboard, sehingga APK menggabungkan
 * dua bentuk berbeda). includeFinance=false (kasir): nominal
 * keuangan null, hitungan tagihan/pelanggan/ONU tetap sama
 * seperti dashboard kasir sebelumnya.
 */
function dashboardContract(snapshot, opts = {}) {
  const includeFinance = opts.includeFinance !== false;
  const billing = (snapshot && snapshot.billing) || {};
  const custStats = (snapshot && snapshot.custStats) || {};
  const finance = includeFinance && snapshot ? snapshot.finance : null;
  const amount = (v) => (finance ? Number(v || 0) : null);
  return {
    snapshot: snapshotMeta(snapshot,
      Number(opts.now) > 0 ? Number(opts.now) : Date.now()),
    custStats: {
      total: Number(custStats.total || 0),
      active: Number(custStats.active || 0),
      // suspended = suspended+isolated (+alias isolir/terisolir),
      // sama label Suspend/Isolir web dan Isolir APK.
      suspended: Number(custStats.suspended || 0),
      suspendIsolir: Number(custStats.suspended || 0),
      suspendedOnly: Number(custStats.suspendedOnly || 0),
      isolated: Number(custStats.isolated || 0),
      deferred: Number(custStats.deferred || 0),
      ditangguhkan: Number(custStats.ditangguhkan
        ?? custStats.deferred ?? 0),
      inactive: Number(custStats.inactive || 0),
      other: Number(custStats.other || 0),
      available: custStats.available !== false
    },
    billing: {
      // Legacy APK: thisMonth/todayRevenue = DITERIMA menurut
      // paid_at (PPPoE+voucher). Beda definisi dari
      // billing.thisMonth web (periode lunas PPPoE saja);
      // label eksplisit received*/period* di bawah yang dipakai.
      thisMonth: finance ? finance.thisMonth : null,
      receivedMonth: finance ? finance.received.total.month.amount : null,
      receivedToday: finance ? finance.received.total.today.amount : null,
      periodBillTotal: finance ? finance.periodBill.total.amount : null,
      periodMonth: billing.periodMonth ?? null,
      periodYear: billing.periodYear ?? null,
      periodLabel: finance ? finance.periodBill.periodLabel
        : (billing.periodLabel || null),
      periodPaidAmount: amount(billing.periodPaid),
      periodPaidCount: Number(billing.periodPaidCount || 0),
      periodTotalCount: Number(billing.periodCount || 0),
      periodTotalAmount: amount(billing.periodTotal),
      totalRevenue: amount(billing.totalRevenue),
      todayRevenue: finance ? finance.todayRevenue : null,
      // Belum bayar tertagih s.d. periode ini (due) = judul
      // kartu APK; periode ini saja = judul kartu web. Keduanya
      // selalu terkirim berlabel agar angka sama persis.
      pendingAmount: amount(billing.duePendingAmount
        ?? billing.pendingAmount),
      unpaidCount: Number(billing.dueUnpaidCount
        ?? billing.unpaidCount ?? 0),
      unpaidCustomers: Number(billing.dueUnpaidCustomers || 0),
      periodUnpaidAmount: amount(billing.periodUnpaid),
      periodUnpaidCount: Number(billing.periodUnpaidCount || 0),
      periodUnpaidCustomers: Number(billing.periodUnpaidCustomers || 0),
      futurePendingAmount: amount(billing.futurePendingAmount),
      futureUnpaidCount: Number(billing.futureUnpaidCount || 0),
      futureUnpaidCustomers: Number(billing.futureUnpaidCustomers || 0),
      allPendingAmount: amount(billing.allPendingAmount
        ?? billing.pendingAmount),
      allUnpaidCount: Number(billing.allUnpaidCount
        ?? billing.unpaidCount ?? 0),
      allUnpaidCustomers: Number(billing.allUnpaidCustomers || 0)
    },
    finance: finance ? {
      ...finance,
      totalRevenue: Number(billing.totalRevenue || 0),
      unpaidAmount: Number(finance.unpaid.due.amount),
      unpaidCount: Number(finance.unpaid.due.count),
      unpaidCustomers: Number(finance.unpaid.due.customers),
      periodUnpaidAmount: Number(finance.unpaid.period.amount),
      periodUnpaidCount: Number(finance.unpaid.period.count),
      periodUnpaidCustomers: Number(finance.unpaid.period.customers),
      futureUnpaidAmount: Number(finance.unpaid.future.amount),
      futureUnpaidCount: Number(finance.unpaid.future.count),
      futureUnpaidCustomers: Number(finance.unpaid.future.customers),
      allUnpaidAmount: Number(finance.unpaid.all.amount),
      allUnpaidCount: Number(finance.unpaid.all.count),
      allUnpaidCustomers: Number(finance.unpaid.all.customers)
    } : null,
    onuStats: snapshot && snapshot.onuStats
      ? snapshot.onuStats : onuStatsFromAcs(snapshot && snapshot.acs),
    oltStats: snapshot && snapshot.olt
      ? snapshot.olt : oltSnapshotFromStats(null)
  };
}

/**
 * Snapshot ACS saja (tanpa voucher/keuangan) dari cache yang sama
 * dengan NOC, untuk /api/stats Dashboard yang harus tetap cepat.
 * Timeout/gagal = pending jujur, bukan klaim ACS terputus.
 */
async function getAcsSnapshot(opts = {}) {
  // Refresh manual membaca ACS segar; tick warmer/baca biasa
  // memakai cache ACS yang sama dengan NOC tanpa memicu fetch
  // saat idle. Fetch segar tetap satu promise bersama.
  const getAcsStats = (opts.force && opts.getAcsStatsFresh)
    || opts.getAcsStats
    || (() => opts.force
      ? require('./nocService').getAcsStatsFreshEnriched()
      : require('./nocService').getAcsStatsCachedOnlyEnriched());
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

async function buildSnapshot(deps, timeoutMs, hasDeps = false, forceSources = false) {
  const db = deps.db || require('../config/database');
  const billingSvc = deps.billingSvc || require('./billingService');
  const getVoucherSourceSummary = deps.getVoucherSourceSummary
    || require('./voucherOmzetService').getVoucherSourceSummary;
  const getAdminDashboardFinance = deps.getAdminDashboardFinance
    || require('../utils/adminDashboardFinance').getAdminDashboardFinance;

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
        getVoucherSourceSummary({ includeStock: true,
          force: forceSources, cacheOnly: !forceSources }),
        new Promise((resolve) => setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, timeoutMs))
      ]);
    } catch (_) {
      voucherSource = null;
    }
  })();
  const acsPromise = (deps.getAcsStats || deps.getAcsStatsFresh || !hasDeps)
    ? getAcsSnapshot({
      getAcsStats: deps.getAcsStats,
      getAcsStatsFresh: deps.getAcsStatsFresh,
      force: forceSources
    })
    : Promise.resolve(null);
  // OLT ringkas sejajar voucher+ACS (timeout sendiri): warmer
  // 30 detik menghangatkan cache OLT, snapshot tidak ditahan SNMP
  // lambat. Fixture tanpa getOltStats tidak menyentuh OLT asli.
  const oltPromise = (deps.getOltStats || !hasDeps)
    ? getOltSnapshot({ getOltStats: deps.getOltStats, force: forceSources })
    : Promise.resolve(null);
  const [, acs, olt] = await Promise.all(
    [voucherPromise, acsPromise, oltPromise]);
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
  // Billing/pelanggan/keuangan dihitung SESUDAH fetch voucher+ACS
  // selesai, pada saat yang sama: dulu billing+custStats dihitung
  // sebelum fetch (bisa 8 dtk) dan finance sesudahnya, sehingga
  // pembayaran/isolir yang masuk selama fetch membuat kartu web
  // != omzet/belum bayar APK dalam snapshot ber-id sama.
  // generatedAt = saat angka-angka ini dihitung.
  const generatedAt = Date.now();
  const meta = {
    id: crypto.randomBytes(8).toString('hex'),
    generatedAt,
    voucher: voucherMeta
  };
  let custStats;
  try {
    custStats = customerStatsFromDb(db);
  } catch (_) {
    custStats = {
      total: 0, active: 0, ditangguhkan: 0, deferred: 0, suspended: 0,
      suspendIsolir: 0, suspendedOnly: 0, isolated: 0, inactive: 0,
      other: 0, available: false
    };
  }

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
  // Periode/belum bayar billing diturunkan dari finance (sumber
  // tunggal); bila finance gagal, billing apa adanya jadi
  // cadangan dan finance null jujur di semua permukaan.
  const billing = reconcileBillingWithFinance(
    billingSvc.getDashboardStats(), finance);

  return {
    ...meta,
    billing,
    custStats,
    finance,
    voucherSource,
    voucherStock: stock || null,
    acs,
    olt,
    routers: routersFromDb(db, deps.settings),
    onuStats: onuStatsFromAcs(acs)
  };
}

/**
 * Ambil snapshot bersama. Pemanggil bersamaan berbagi satu build;
 * pemanggil dalam TTL 30 detik menerima snapshot yang sama persis
 * (id sama) sehingga angka Dashboard/NOC/APK tidak selisih hanya
 * karena dihitung pada detik berbeda. Build biasa/tick warmer
 * membaca cache sumber (tanpa force fetch idle); hanya
 * forceSources (Refresh manual/penonton aktif) yang memaksa
 * voucher/ACS/OLT segar, masing-masing satu fetch bersama.
 * `deps`/`timeoutMs`/`ttlMs` hanya untuk fixture tes.
 */
async function getDashboardSnapshot(opts = {}) {
  const ttlMs = opts.ttlMs !== undefined ? Number(opts.ttlMs) : SNAPSHOT_TTL_MS;
  if (pending) return pending;
  if (!opts.force && cached && Date.now() - cached.at < ttlMs) {
    return cached.snapshot;
  }
  // Refresh paksa beruntun: snapshot yang baru dibuat <5 detik
  // lalu dikembalikan apa adanya (label umur tetap jujur), bukan
  // query MikroTik/ACS/OLT baru tiap klik/HP.
  const forceMinMs = opts.forceMinIntervalMs !== undefined
    ? Number(opts.forceMinIntervalMs) : SNAPSHOT_FORCE_MIN_INTERVAL_MS;
  if (opts.force && cached && forceMinMs > 0 &&
      Date.now() - cached.at < forceMinMs) {
    return cached.snapshot;
  }
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs) : VOUCHER_TIMEOUT_MS;
  const forceSources = opts.forceSources === true;
  if (forceSources) lastForceBuildAt = Date.now();
  const build = buildSnapshot(opts.deps || {}, timeoutMs,
    Boolean(opts.deps), forceSources);
  pending = build.then((snapshot) => {
    cached = { at: Date.now(), snapshot };
    return snapshot;
  }).finally(() => { pending = null; });
  return pending;
}

/**
 * Refresh manual (tombol Refresh web/APK): memaksa build sekarang
 * melewati TTL 30 detik, berbagi build yang sedang jalan, dan
 * jujur bila ditahan jeda minimum anti-tumpuk.
 */
async function refreshDashboardSnapshot(opts = {}) {
  const before = cached;
  const wasPending = Boolean(pending);
  const snapshot = await getDashboardSnapshot(
    { ...opts, force: true, forceSources: opts.forceSources !== false });
  const throttled = Boolean(before && snapshot === before.snapshot &&
    !wasPending);
  const ageMs = snapshot && snapshot.generatedAt
    ? Math.max(0, Date.now() - snapshot.generatedAt) : null;
  return {
    snapshot,
    forced: !throttled,
    sharedBuild: wasPending,
    throttled,
    retryAfterMs: throttled
      ? Math.max(0, SNAPSHOT_FORCE_MIN_INTERVAL_MS - (ageMs || 0)) : 0,
    ageMs
  };
}

let warmerHandle = null;
/**
 * Warmer latar snapshot: build segera saat server start lalu tiap
 * 30 detik, satu build bersama (tick yang datang saat build jalan
 * bergabung, tidak menumpuk). Kegagalan ditelan: snapshot terakhir
 * + label umur yang bicara, bukan crash server. Singleton;
 * opts.fetchSnapshot/intervalMs hanya untuk fixture tes.
 */
function startDashboardSnapshotWarmer(opts = {}) {
  const injected = typeof opts.fetchSnapshot === 'function';
  if (!injected && warmerHandle) return warmerHandle;
  // Tick: bangun ulang snapshot dari cache sumber yang ada,
  // tanpa force fetch voucher/ACS/OLT saat idle.
  const fetchSnapshot = injected
    ? opts.fetchSnapshot
    : () => getDashboardSnapshot({ force: true });
  const intervalMs = Math.max(1000,
    Number(opts.intervalMs) || SNAPSHOT_REFRESH_INTERVAL_MS);
  let stopped = false;
  let ticking = null;
  const tick = () => {
    if (stopped) return Promise.resolve(null);
    if (ticking) return ticking;
    try {
      ticking = Promise.resolve(fetchSnapshot());
    } catch (_) {
      ticking = Promise.resolve(null);
    }
    ticking = ticking.catch(() => null)
      .finally(() => { ticking = null; });
    return ticking;
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  const handle = {
    intervalMs,
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
      if (warmerHandle === handle) warmerHandle = null;
    }
  };
  if (!injected) warmerHandle = handle;
  return handle;
}

/**
 * Penonton dashboard aktif (web/APK sedang membuka & poll 30
 * detik): bila umur sumber melewati 30 detik, segarkan sumber di
 * latar satu build bersama. Saat tidak ada penonton, warmer tick
 * saja yang jalan dari cache (tanpa beban fetch idle).
 */
function maybeRefreshSourcesForViewer(snapshot, opts = {}) {
  if (!snapshot || pending) return false;
  const now = Date.now();
  const staleAfterMs = Number(opts.staleAfterMs) > 0
    ? Number(opts.staleAfterMs) : SNAPSHOT_REFRESH_INTERVAL_MS;
  const ageOf = (v) => {
    if (!v) return Infinity;
    const t = typeof v === 'number' ? v : new Date(v).getTime();
    return Number.isFinite(t) ? now - t : Infinity;
  };
  const sourceStale =
    ageOf(snapshot.voucher && snapshot.voucher.fetchedAt) > staleAfterMs ||
    ageOf(snapshot.acs && snapshot.acs.lastSuccessAt) > staleAfterMs ||
    ageOf(snapshot.olt && snapshot.olt.cachedAt) > staleAfterMs;
  if (!sourceStale) return false;
  if (now - lastForceBuildAt < SNAPSHOT_REFRESH_INTERVAL_MS - 5000) {
    return false;
  }
  refreshDashboardSnapshot(opts).catch(() => {});
  return true;
}

/** Snapshot terakhir dari cache saja (tanpa memicu build): jalur
 *  cepat NOC agar poll wallboard tidak ditahan build snapshot. */
function getCachedDashboardSnapshot() {
  return cached ? cached.snapshot : null;
}

function resetDashboardSnapshotCache() {
  cached = null;
  pending = null;
  lastForceBuildAt = 0;
}

module.exports = {
  getDashboardSnapshot,
  getCachedDashboardSnapshot,
  refreshDashboardSnapshot,
  maybeRefreshSourcesForViewer,
  startDashboardSnapshotWarmer,
  snapshotMeta,
  getAcsSnapshot,
  getOltSnapshot,
  oltSnapshotFromStats,
  acsSnapshotFromStats,
  acsAlertsFromStats,
  resetDashboardSnapshotCache,
  customerStatsFromDb,
  routersFromDb,
  withSellerRankAliases,
  onuStatsFromAcs,
  reconcileBillingWithFinance,
  dashboardContract,
  VOUCHER_TIMEOUT_MS,
  VOUCHER_PARTIAL_LABEL,
  VOUCHER_STOCK_PARTIAL_LABEL,
  SNAPSHOT_TTL_MS,
  SNAPSHOT_REFRESH_INTERVAL_MS,
  SNAPSHOT_FORCE_MIN_INTERVAL_MS,
  ACS_TIMEOUT_MS,
  OLT_TIMEOUT_MS,
  RX_WEAK_DBM,
  RX_CRITICAL_DBM
};
