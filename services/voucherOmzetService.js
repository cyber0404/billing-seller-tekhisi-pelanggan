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
  ownerForMonth, jakartaParts, shiftDay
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
            ...summarizeHotspotStock(users, active, profiles)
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
        routers: stocks,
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
 */
async function getVoucherSalesReport(opts = {}) {
  const parts = jakartaParts(new Date());
  const year = Math.min(2100, Math.max(2000, Number(opts.year) || parts.year));
  const month = Math.min(12, Math.max(1, Number(opts.month) || parts.month));
  const routers = voucherRouters(opts.routerId, opts);
  const mikrotik = require('./mikrotikService');
  const reports = [];
  for (const router of routers) {
    try {
      const rows = await mikrotik.getMikhmonReportScripts(
        router.id, [ownerForMonth(year, month)]);
      reports.push({ routerId: router.id, routerName: router.name, ok: true, rows });
    } catch (e) {
      reports.push({ routerId: router.id, routerName: router.name, ok: false,
        rows: null, error: e.message || 'Laporan Mikhmon belum terbaca' });
    }
  }
  if (!routers.length) {
    reports.push({ routerId: null, routerName: null, ok: false, rows: null,
      error: 'Router Voucher belum terdeteksi' });
  }
  const report = buildVoucherSalesReport(getDb(), reports, {
    ...opts, year, month,
    routerId: routers.length === 1 ? routers[0].id : null
  });
  return { ...report, routers, fetchedAt: new Date().toISOString(),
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
      disabled: null, unknown: null, byProfile: [],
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
  startVoucherCacheWarmer, shapeMikrotikStockForApi,
  WARM_INTERVAL_MS, STALE_MS, FRESH_MS
};
