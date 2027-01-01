'use strict';
/**
 * Omzet + stok voucher satu sumber untuk web Admin, APK, NOC, dan
 * briefing. Router tujuan bisa MikroTik Voucher mana pun yang
 * dipilih; kosong/Semua = Voucher utama, PPPoE tidak jadi sumber.
 * Kegagalan MikroTik tidak diganti angka karangan: komponen
 * aktivasi/stok ditandai belum terbaca/sebagian.
 */
// DB dimuat malas: modul ini boleh di-require (mis. fixture tes /
// warmer) tanpa membuka database; fetch asli tetap memakai koneksi
// yang sama lewat cache require Node.
function getDb() { return require('../config/database'); }
const {
  mergeVoucherOmzet, buildVoucherSalesReport, summarizeHotspotStock,
  sellerStockFromCommentGroups, sellerAttribution,
  ownerForMonth, jakartaParts, shiftDay, MIKHMON_REPORT_FRESH_MS
} = require('../utils/voucherSourceSummary');

// Cache per lingkup router+jenis, BUKAN satu slot bersama: dulu
// panggilan Dashboard/APK (omzet saja, router kosong), halaman
// Voucher/Paket (router eksplisit), dan NOC (router Voucher) saling
// mengusir cache satu sama lain, sehingga tiap permukaan membaca
// ulang MikroTik (stok ribuan user + laporan Mikhmon) dan race
// timeout NOC kalah -> "belum terbaca" padahal halaman Voucher
// berhasil membaca angka yang sama.
const caches = new Map(); // key -> { ts, data }
const pendings = new Map(); // key -> Promise
// Imam 2026-12-25: voucher ikut snapshot 30 detik; cache segar
// 30 detik (dulu 60) agar label umur tidak menyembunyikan data
// semenit di balik snapshot yang tampak baru.
const FRESH_MS = 30000;
const STALE_MS = 30 * 60 * 1000;
// Pemanasan berkala jauh di bawah batas stale 30 menit: permukaan
// dengan race timeout pendek (Dashboard/APK 8 dtk, Paket/Manajemen
// 6 dtk, NOC 4 dtk) hampir selalu menemukan cache hangat dan tidak
// lagi menampilkan Rp0/stok belum terbaca hanya karena fetch dingin
// MikroTik (laporan Mikhmon + ribuan hotspot user) lebih lama dari
// timeout permukaannya.
const WARM_INTERVAL_MS = 5 * 60 * 1000; // warmer voucher lama; snapshot 30 dtk tidak memaksa fetch voucher saat idle

function voucherRouters(routerId, opts) {
  // Stok/omzet dari MikroTik Voucher mana pun yang dipilih; kosong/
  // Semua = Voucher utama. Filter PPPoE tidak pernah jadi sumber
  // stok voucher (kecuali konfirmasi jelas pemanggil).
  try {
    const mikrotik = require('./mikrotikService');
    const id = mikrotik.lockedVoucherRouterId(routerId, opts);
    const info = mikrotik.voucherRouterInfo();
    const all = [...info.voucherRouters, ...info.pppoeRouters, ...info.unknownRouters];
    const row = all.find(r => String(r.id) === String(id));
    return [{ id, name: row ? row.name : null }];
  } catch (_) {
    return [];
  }
}

function cacheKeyFor(routerId, includeStock, routers) {
  const ids = (routers || []).map(r => r.id).join(',') || 'none';
  // Lingkup omzet tercatat (router tertentu vs semua) ikut kunci agar
  // angka tercatat tidak tercampur antar filter.
  return `${ids}|${routerId || 'all'}|${includeStock ? 'stock' : 'omzet'}`;
}

function isDegraded(data, includeStock) {
  if (!data) return true;
  if (includeStock && !(data.stock && data.stock.available)) return true;
  return !(data.omzet && data.omzet.reportAvailable);
}

function rawFetch(key, routerId, includeStock, routers) {
  const promise = (async () => {
    const data = await fetchVoucherSourceSummary(routerId, includeStock, routers);
    const prev = caches.get(key);
    // Kegagalan sesaat tidak menimpa bacaan bagus terakhir: tampilkan
    // data terakhir (bertanda stale + fetchedAt lama) sambil mencoba
    // lagi, bukan berubah jadi "belum terbaca". Lewat batas stale,
    // hasil terbaru apa adanya yang dipakai.
    if (prev && isDegraded(data, includeStock) && !isDegraded(prev.data, includeStock)
        && Date.now() - prev.ts < STALE_MS) {
      return { ...prev.data, stale: true, cacheAgeMs: Date.now() - prev.ts };
    }
    caches.set(key, { ts: Date.now(), data });
    return data;
  })();
  pendings.set(key, promise);
  promise.catch(() => {}).finally(() => {
    if (pendings.get(key) === promise) pendings.delete(key);
  });
  return promise;
}

function startFetch(key, routerId, includeStock, routers) {
  if (pendings.has(key)) return pendings.get(key);
  // Satu fetch bersama lintas jenis lingkup yang sama: permintaan
  // omzet saja bergabung ke fetch lengkap (stok+omzet) yang sedang
  // jalan (mis. warmer), dan permintaan stok menunggu fetch omzet
  // yang sedang jalan selesai dulu sebelum fetch lengkapnya, agar
  // MikroTik Voucher tidak ditanya dua kali bersamaan untuk laporan
  // Mikhmon yang sama hanya karena Dashboard/APK dan Paket/NOC
  // membuka halaman pada detik yang sama saat cache dingin.
  const siblingKey = key.endsWith('|stock')
    ? key.slice(0, -'|stock'.length) + '|omzet'
    : key.slice(0, -'|omzet'.length) + '|stock';
  const sibling = pendings.get(siblingKey);
  if (sibling) {
    if (!includeStock) return sibling;
    const chained = sibling.catch(() => null)
      .then(() => rawFetch(key, routerId, includeStock, routers));
    pendings.set(key, chained);
    chained.catch(() => {}).finally(() => {
      if (pendings.get(key) === chained) pendings.delete(key);
    });
    return chained;
  }
  return rawFetch(key, routerId, includeStock, routers);
}

async function getVoucherSourceSummary(opts = {}) {
  const routerId = Number(opts.routerId) > 0 ? Number(opts.routerId) : null;
  const includeStock = opts.includeStock !== false;
  const routers = voucherRouters(routerId, opts);
  // Satu lingkup untuk Dashboard/APK/NOC/Paket: tanpa router eksplisit
  // = router Voucher teresolusi, cache dan angka tercatatnya sama.
  const effectiveRouterId = routers.length === 1 ? routers[0].id : null;
  const fullKey = cacheKeyFor(effectiveRouterId, true, routers);
  const ownKey = cacheKeyFor(effectiveRouterId, includeStock, routers);
  // Permintaan omzet saja boleh memakai cache lengkap (stok+omzet)
  // lingkup yang sama; sebaliknya tidak.
  const lookupKey = !includeStock && caches.has(fullKey) ? fullKey : ownKey;
  const entry = caches.get(lookupKey);
  // Cache-saja (tick warmer snapshot): pakai cache sumber yang ada
  // berlabel umur/stale, TANPA memicu fetch MikroTik baru walau
  // tidak ada yang membuka dashboard. Cache kosong sama sekali =
  // fetch sekali untuk mengisi (dingin), bukan tiap tick.
  if (opts.cacheOnly && entry) {
    const age = Date.now() - entry.ts;
    return age < FRESH_MS ? entry.data
      : { ...entry.data, stale: true, cacheAgeMs: age };
  }
  if (!opts.force && entry) {
    const age = Date.now() - entry.ts;
    // Hasil belum terbaca tidak ditahan fresh semenit: coba lagi
    // lebih cepat (stale-while-revalidate di bawah), angka bagus
    // tetap fresh penuh agar MikroTik tidak ditanya terus-menerus.
    const freshMs = isDegraded(entry.data, lookupKey === fullKey) ? 15000 : FRESH_MS;
    if (age < freshMs) return entry.data;
    if (age < STALE_MS) {
      // Stale-while-revalidate: jawab seketika dengan bacaan terakhir
      // (NOC tidak menunggu MikroTik), refresh jalan di latar.
      startFetch(lookupKey, effectiveRouterId, lookupKey === fullKey, routers)
        .catch(() => {});
      return { ...entry.data, stale: true, cacheAgeMs: age };
    }
  }
  return startFetch(ownKey, effectiveRouterId, includeStock, routers);
}

/**
 * Rekonsiliasi batch tercatat Billing vs pengguna hotspot MikroTik
 * per router, berdasarkan kode persis (bukan tebakan comment):
 * pengguna MikroTik = kode batch Billing yang ada di MikroTik +
 * pengguna di luar batch Billing (generate langsung Mikhmon dll).
 * Batch legacy tanpa router dihitung terpisah. Hanya hitungan,
 * kode voucher tidak ikut keluar fungsi ini.
 */
function batchStockReconciliation(users, routerId, dbOverride) {
  if (!Array.isArray(users)) return null;
  let rows = [];
  try {
    rows = (dbOverride || getDb()).prepare(`
      SELECT v.code, v.batch_id, v.router_id AS voucher_router_id,
        b.router_id AS batch_router_id
      FROM vouchers v JOIN voucher_batches b ON b.id = v.batch_id`).all() || [];
  } catch (_) { rows = []; }
  const rid = routerId === null || routerId === undefined
    ? null : Number(routerId);
  const inScope = (r) => {
    const vr = r.voucher_router_id === null
      || r.voucher_router_id === undefined ? null : Number(r.voucher_router_id);
    const br = r.batch_router_id === null
      || r.batch_router_id === undefined ? null : Number(r.batch_router_id);
    if (rid === null) return vr !== null || br !== null;
    return vr === rid || (vr === null && br === rid);
  };
  const scoped = rows.filter(inScope);
  const legacy = rows.filter(r => (r.voucher_router_id === null
      || r.voucher_router_id === undefined)
    && (r.batch_router_id === null || r.batch_router_id === undefined));
  const codeCounts = new Map();
  for (const r of scoped) {
    const code = String(r.code || '').trim().toLowerCase();
    if (code) codeCounts.set(code, (codeCounts.get(code) || 0) + 1);
  }
  const mikrotikNames = users.map(u =>
    String((u && u.name) || '').trim().toLowerCase()).filter(Boolean);
  const mikrotikSet = new Set(mikrotikNames);
  const dbCodesInMikrotik = [...codeCounts.keys()]
    .filter(code => mikrotikSet.has(code)).length;
  const mikrotikInDbBatch = mikrotikNames
    .filter(name => codeCounts.has(name)).length;
  return {
    routerId: rid,
    dbBatches: new Set(scoped.map(r => r.batch_id)).size,
    dbVouchers: scoped.length,
    dbUniqueCodes: codeCounts.size,
    dbDuplicateCodes: [...codeCounts.values()].filter(c => c > 1).length,
    dbCodesInMikrotik,
    dbCodesNotInMikrotik: codeCounts.size - dbCodesInMikrotik,
    mikrotikUsers: users.length,
    mikrotikInDbBatch,
    mikrotikNotInDbBatch: users.length - mikrotikInDbBatch,
    legacyBatches: new Set(legacy.map(r => r.batch_id)).size,
    legacyVouchers: legacy.length,
    residual: users.length - mikrotikInDbBatch
      - (users.length - mikrotikInDbBatch)
  };
}

async function fetchVoucherSourceSummary(routerId, includeStock, routers) {
  {
    const parts = jakartaParts(new Date());
    const yesterday = shiftDay(parts, -1);
    const owners = [...new Set([
      ownerForMonth(parts.year, parts.month),
      ownerForMonth(yesterday.year, yesterday.month)
    ])];
    const mikrotik = require('./mikrotikService');
    const reports = [];
    const stocks = [];
    for (const router of routers) {
      try {
        const rows = await mikrotik.getMikhmonReportScripts(router.id, owners);
        reports.push({ routerId: router.id, routerName: router.name, ok: true, rows });
      } catch (e) {
        reports.push({
          routerId: router.id, routerName: router.name, ok: false,
          rows: null, error: e.message || 'Laporan Mikhmon belum terbaca'
        });
      }
      if (includeStock) {
        try {
          const [users, active, profiles] = await Promise.all([
            mikrotik.getHotspotUsers(router.id),
            mikrotik.getHotspotActive(router.id).catch(() => null),
            mikrotik.getHotspotUserProfiles(router.id).catch(() => [])
          ]);
          stocks.push({
            routerId: router.id, routerName: router.name,
            ...summarizeHotspotStock(users, active, profiles),
            batchReconciliation: batchStockReconciliation(users, router.id)
          });
        } catch (e) {
          stocks.push({
            routerId: router.id, routerName: router.name,
            ...summarizeHotspotStock(null, null, []),
            error: e.message || 'Stok MikroTik belum terbaca'
          });
        }
      }
    }
    if (!routers.length) {
      reports.push({
        routerId: null, routerName: null, ok: false, rows: null,
        error: 'Router Voucher belum terdeteksi'
      });
      if (includeStock) {
        stocks.push({
          routerId: null, routerName: null,
          ...summarizeHotspotStock(null, null, []),
          error: 'Router Voucher belum terdeteksi'
        });
      }
    }
    const omzet = mergeVoucherOmzet(getDb(), reports, { routerId });
    // Stok belum login per seller dari comment hotspot yang sama
    // (Mikhmon+Billing satu MikroTik, nama seller sama). Dihitung
    // dari kelompok comment utuh sebelum dipotong 200 untuk tampil.
    let sellerStock = null;
    const stockOk = stocks.length > 0 && stocks.every(s => s.available);
    const sumStock = (field) => stockOk
      ? stocks.reduce((a, s) => a + Number(s[field] || 0), 0) : null;
    const byProfile = new Map();
    if (stockOk) {
      for (const stock of stocks) {
        for (const row of stock.byProfile || []) {
          const prev = byProfile.get(row.profile_name) || {
            ...row, total: 0, availableStock: 0, used: 0,
            onlineUsers: 0, disabled: 0, unknown: 0
          };
          for (const field of ['total', 'availableStock', 'used', 'onlineUsers', 'disabled', 'unknown']) {
            prev[field] += Number(row[field] || 0);
          }
          byProfile.set(row.profile_name, prev);
        }
      }
    }
    const byCommentMap = new Map();
    const commentKinds = new Map();
    if (stockOk) {
      for (const stock of stocks) {
        for (const g of stock.byComment || []) {
          const key = [g.kind, g.batchId ?? '', g.generatedAt || '',
            g.sellerName || '', g.validity || '', g.profile || '',
            g.kind === 'comment-tidak-dikenal' ? g.comment : ''].join('|');
          const cur = byCommentMap.get(key) || {
            ...g, total: 0, availableStock: 0, used: 0,
            disabled: 0, unknown: 0, routerIds: [] };
          for (const f of ['total', 'availableStock', 'used', 'disabled', 'unknown']) {
            cur[f] += Number(g[f] || 0);
          }
          if (!cur.routerIds.includes(stock.routerId)) {
            cur.routerIds.push(stock.routerId);
          }
          byCommentMap.set(key, cur);
        }
        for (const k of (stock.commentReconciliation
            && stock.commentReconciliation.byKind) || []) {
          const cur = commentKinds.get(k.kind) || {
            kind: k.kind, groups: 0, total: 0, availableStock: 0,
            used: 0, disabled: 0, unknown: 0 };
          for (const f of ['groups', 'total', 'availableStock', 'used', 'disabled', 'unknown']) {
            cur[f] += Number(k[f] || 0);
          }
          commentKinds.set(k.kind, cur);
        }
      }
    }
    const byCommentAll = [...byCommentMap.values()]
      .sort((a, b) => b.total - a.total);
    if (stockOk) {
      try {
        sellerStock = sellerStockFromCommentGroups(
          byCommentAll, sellerAttribution(getDb(), routerId));
      } catch (_) { sellerStock = null; }
    }
    const batchRecs = stocks.map(x => x.batchReconciliation).filter(Boolean);
    const batchReconciliation = stockOk && batchRecs.length ? {
      dbBatches: batchRecs.reduce((a, r) => a + r.dbBatches, 0),
      dbVouchers: batchRecs.reduce((a, r) => a + r.dbVouchers, 0),
      dbUniqueCodes: batchRecs.reduce((a, r) => a + r.dbUniqueCodes, 0),
      dbDuplicateCodes: batchRecs.reduce((a, r) => a + r.dbDuplicateCodes, 0),
      dbCodesInMikrotik: batchRecs.reduce((a, r) => a + r.dbCodesInMikrotik, 0),
      dbCodesNotInMikrotik: batchRecs.reduce((a, r) => a + r.dbCodesNotInMikrotik, 0),
      mikrotikUsers: batchRecs.reduce((a, r) => a + r.mikrotikUsers, 0),
      mikrotikInDbBatch: batchRecs.reduce((a, r) => a + r.mikrotikInDbBatch, 0),
      mikrotikNotInDbBatch: batchRecs.reduce((a, r) => a + r.mikrotikNotInDbBatch, 0),
      legacyBatches: batchRecs[0].legacyBatches,
      legacyVouchers: batchRecs[0].legacyVouchers,
      residual: batchRecs.reduce((a, r) => a + r.residual, 0),
      routers: batchRecs
    } : null;
    const data = {
      available: true,
      fetchedAt: new Date().toISOString(),
      routers,
      omzet,
      stock: {
        available: stockOk,
        total: sumStock('total'),
        availableStock: sumStock('availableStock'),
        used: sumStock('used'),
        onlineUsers: stocks.every(s => s.onlineUsers !== null) && stocks.length
          ? stocks.reduce((a, s) => a + Number(s.onlineUsers || 0), 0) : null,
        onlineSessions: stocks.every(s => s.onlineSessions !== null) && stocks.length
          ? stocks.reduce((a, s) => a + Number(s.onlineSessions || 0), 0) : null,
        disabled: sumStock('disabled'),
        unknown: sumStock('unknown'),
        byProfile: [...byProfile.values()],
        // null = stok belum terbaca (bukan 0); seller tanpa baris
        // di bySeller berarti tidak ada stok comment atas namanya.
        bySeller: sellerStock ? sellerStock.bySeller : null,
        unmatchedSellerStock: sellerStock ? sellerStock.unmatched : null,
        byComment: byCommentAll.slice(0, 200),
        byCommentGroups: byCommentAll.length,
        byCommentTruncated: Math.max(0, byCommentAll.length - 200),
        commentReconciliation: stockOk ? {
          total: sumStock('total'),
          groupedTotal: byCommentAll.reduce((a, g) => a + g.total, 0),
          residual: sumStock('total')
            - byCommentAll.reduce((a, g) => a + g.total, 0),
          batchGroups: byCommentAll
            .filter(g => g.kind === 'mikhmon-batch').length,
          byKind: [...commentKinds.values()]
            .sort((a, b) => b.total - a.total)
        } : null,
        batchReconciliation,
        routers: stocks.map(x => ({
          ...x,
          byComment: (x.byComment || []).slice(0, 200),
          byCommentGroups: (x.byComment || []).length,
          byCommentTruncated: Math.max(0, (x.byComment || []).length - 200)
        })),
        source: stockOk
          ? 'MikroTik Voucher: hotspot user + sesi aktif'
          : 'Stok MikroTik Voucher belum terbaca'
      }
    };
    return data;
  }
}


/**
 * Report penjualan voucher ala Mikhmon untuk bulan terpilih.
 * Aktivasi dibaca dari laporan Mikhmon MikroTik Voucher (owner
 * bulan itu); gagal baca = partial jujur, baris tercatat tetap tampil.
 *
 * Umur cache: getMikhmonReportScripts mengembalikan array polos
 * dan diam-diam memakai cache segar 60 detik / bacaan bagus
 * terakhir s.d. 30 menit saat router gagal. Array yang sama
 * (referensi identik) yang kembali sesudah jendela segar itu
 * adalah cache basi, bukan bacaan baru: di sini pertama kali
 * array itu terlihat dicatat per router+owner, sehingga laporan
 * bisa berlabel "cache Mikhmon basi umur X (sebagian)" dan
 * fetchedAt menunjuk waktu bacaan aslinya, bukan waktu halaman
 * dibuka. Bacaan baru selalu array baru. Gagal baca total dengan
 * bacaan bagus terakhir <=30 menit di lapisan ini juga disajikan
 * berlabel basi yang sama, bukan hilang jadi belum terbaca.
 * opts._now/_routers/_db/_fetchMikhmonReportScripts hanya fixture
 * tes lokal; route tidak pernah mengisinya.
 */
const mikhmonReportSeen = new Map(); // router|owner -> {rows, firstSeenAt}
function trackMikhmonReportRows(routerId, owner, rows, nowMs) {
  const key = `${routerId ?? ''}|${owner}`;
  // Entri lewat batas basi tidak dipakai lagi sebagai fallback;
  // buang agar baris laporan bulan lama tidak tertahan di memori.
  for (const [k, entry] of mikhmonReportSeen) {
    if (k !== key && nowMs - entry.firstSeenAt >= STALE_MS) {
      mikhmonReportSeen.delete(k);
    }
  }
  const prev = mikhmonReportSeen.get(key);
  if (prev && prev.rows === rows) {
    const age = Math.max(0, nowMs - prev.firstSeenAt);
    return { cacheAgeMs: age, stale: age > MIKHMON_REPORT_FRESH_MS,
      fetchedAt: new Date(prev.firstSeenAt).toISOString() };
  }
  mikhmonReportSeen.set(key, { rows, firstSeenAt: nowMs });
  return { cacheAgeMs: 0, stale: false,
    fetchedAt: new Date(nowMs).toISOString() };
}
async function getVoucherSalesReport(opts = {}) {
  const nowMs = Number.isFinite(Number(opts._now))
    ? Number(opts._now) : Date.now();
  const parts = jakartaParts(new Date(nowMs));
  const year = Math.min(2100, Math.max(2000, Number(opts.year) || parts.year));
  const month = Math.min(12, Math.max(1, Number(opts.month) || parts.month));
  const owner = ownerForMonth(year, month);
  const routers = Array.isArray(opts._routers)
    ? opts._routers : voucherRouters(opts.routerId, opts);
  const fetchScripts = typeof opts._fetchMikhmonReportScripts === 'function'
    ? opts._fetchMikhmonReportScripts
    : (routerId, owners) => require('./mikrotikService')
      .getMikhmonReportScripts(routerId, owners);
  const reports = [];
  for (const router of routers) {
    try {
      const rows = await fetchScripts(router.id, [owner]);
      const meta = trackMikhmonReportRows(router.id, owner, rows, nowMs);
      reports.push({ routerId: router.id, routerName: router.name,
        ok: true, rows, ownersRequested: [owner], ...meta });
    } catch (e) {
      const prev = mikhmonReportSeen.get(`${router.id ?? ''}|${owner}`);
      const age = prev ? nowMs - prev.firstSeenAt : null;
      if (prev && Array.isArray(prev.rows) && age >= 0 && age < STALE_MS) {
        reports.push({ routerId: router.id, routerName: router.name,
          ok: true, rows: prev.rows, ownersRequested: [owner],
          cacheAgeMs: age, stale: true,
          fetchedAt: new Date(prev.firstSeenAt).toISOString(),
          error: e.message || 'Laporan Mikhmon belum terbaca' });
      } else {
        reports.push({ routerId: router.id, routerName: router.name,
          ok: false, rows: null, ownersRequested: [owner],
          error: e.message || 'Laporan Mikhmon belum terbaca' });
      }
    }
  }
  if (!routers.length) {
    reports.push({ routerId: null, routerName: null, ok: false, rows: null,
      ownersRequested: [owner],
      error: 'Router Voucher belum terdeteksi' });
  }
  const { _now, _routers, _db, _fetchMikhmonReportScripts,
    ...reportOpts } = opts;
  const report = buildVoucherSalesReport(_db || getDb(), reports, {
    ...reportOpts, year, month,
    routerId: routers.length === 1 ? routers[0].id : null
  });
  return { ...report, routers,
    // fetchedAt = waktu bacaan Mikhmon tertua yang dipakai,
    // generatedAt = waktu laporan ini disusun. Cache basi tidak
    // lagi tampil segar hanya karena halaman baru dibuka.
    fetchedAt: report.mikhmonFetchedAt || null,
    generatedAt: new Date(nowMs).toISOString(),
    reportError: reports.find(r => !r.ok)?.error || null };
}

/**
 * Bentuk stok MikroTik untuk API APK: sumber bersama yang sama
 * dengan web Paket/Manajemen/NOC (getVoucherSourceSummary stok).
 * Belum terbaca/timeout = available:false + angka null + label
 * sebagian, tidak pernah diganti 0 atau angka batch database.
 */
function shapeMikrotikStockForApi(summary) {
  const stock = summary && summary.stock ? summary.stock : null;
  if (!stock || !stock.available) {
    return {
      available: false, partial: true,
      partialLabel: 'stok MikroTik Voucher belum terbaca',
      total: null, availableStock: null, used: null,
      onlineUsers: null, onlineSessions: null,
      disabled: null, unknown: null, byProfile: [], byComment: [],
      commentReconciliation: null, batchReconciliation: null,
      routers: stock && Array.isArray(stock.routers) ? stock.routers : [],
      source: (stock && stock.source) || 'Stok MikroTik Voucher belum terbaca',
      fetchedAt: (summary && summary.fetchedAt) || null,
      stale: Boolean(summary && summary.stale),
      cacheAgeMs: summary && summary.cacheAgeMs !== undefined
        ? summary.cacheAgeMs : null
    };
  }
  return {
    available: true, partial: false, partialLabel: null,
    total: stock.total, availableStock: stock.availableStock,
    used: stock.used, onlineUsers: stock.onlineUsers,
    onlineSessions: stock.onlineSessions,
    disabled: stock.disabled, unknown: stock.unknown,
    byProfile: stock.byProfile || [],
    bySeller: stock.bySeller || null,
    unmatchedSellerStock: stock.unmatchedSellerStock || null,
    byComment: stock.byComment || [],
    byCommentGroups: stock.byCommentGroups ?? null,
    byCommentTruncated: stock.byCommentTruncated ?? null,
    commentReconciliation: stock.commentReconciliation || null,
    batchReconciliation: stock.batchReconciliation || null,
    routers: stock.routers || [],
    source: stock.source || 'MikroTik Voucher: hotspot user + sesi aktif',
    fetchedAt: summary.fetchedAt || null,
    stale: Boolean(summary.stale),
    cacheAgeMs: summary.cacheAgeMs !== undefined ? summary.cacheAgeMs : null
  };
}

let warmerHandle = null;
/**
 * Pemanasan cache voucher: satu fetch lengkap (stok+omzet) saat
 * server start lalu berkala tiap WARM_INTERVAL_MS (< batas stale
 * 30 menit). Fetch-nya fetch bersama yang sama dengan semua
 * permukaan (pendings), jadi warmer tidak pernah menambah query
 * MikroTik kedua di samping permintaan halaman yang sedang jalan.
 * Kegagalan warmer ditelan: cache lama berlabel stale / label
 * sebagian di permukaan yang bicara, bukan crash server.
 * opts.fetchSummary/intervalMs hanya untuk fixture tes.
 */
function startVoucherCacheWarmer(opts = {}) {
  const injected = typeof opts.fetchSummary === 'function';
  if (!injected && warmerHandle) return warmerHandle;
  const fetchSummary = injected
    ? opts.fetchSummary
    : () => getVoucherSourceSummary({ includeStock: true });
  const intervalMs = Math.max(1000,
    Math.min(Number(opts.intervalMs) || WARM_INTERVAL_MS, STALE_MS - 60000));
  let stopped = false;
  let ticking = null;
  const tick = () => {
    if (stopped) return Promise.resolve(null);
    if (ticking) return ticking;
    try {
      ticking = Promise.resolve(fetchSummary());
    } catch (_) {
      ticking = Promise.resolve(null);
    }
    ticking = ticking.catch(() => null)
      .finally(() => { ticking = null; });
    return ticking;
  };
  // Hangatkan segera saat start, jangan tunggu interval pertama.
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

module.exports = {
  getVoucherSourceSummary, getVoucherSalesReport, voucherRouters,
  batchStockReconciliation,
  startVoucherCacheWarmer, shapeMikrotikStockForApi,
  WARM_INTERVAL_MS, STALE_MS, FRESH_MS,
  _internals: { trackMikhmonReportRows, mikhmonReportSeen }
};
