'use strict';
/**
 * Omzet + stok voucher satu sumber untuk web Admin, APK, NOC, dan
 * briefing. Router Voucher ditentukan resolusi peran yang sama
 * dengan NOC; filter router eksplisit tetap dihormati.
 * Kegagalan MikroTik tidak diganti angka karangan: komponen
 * aktivasi/stok ditandai belum terbaca/sebagian.
 */
const db = require('../config/database');
const {
  mergeVoucherOmzet, summarizeHotspotStock,
  ownerForMonth, jakartaParts, shiftDay
} = require('../utils/voucherSourceSummary');

let cache = { ts: 0, key: '', data: null };
let pending = null;

function voucherRouters(routerId) {
  const rid = Number(routerId) > 0 ? Number(routerId) : null;
  let rows = [];
  try {
    rows = db.prepare('SELECT id, name FROM routers WHERE is_active = 1').all() || [];
  } catch (_) {}
  if (rid) {
    const row = rows.find(r => Number(r.id) === rid);
    return [{ id: rid, name: row ? row.name : null }];
  }
  try {
    const noc = require('./nocService');
    const list = noc.getNocRouters() || [];
    const voucher = list.find(r => r.role === 'voucher' || r.role === 'dual');
    if (voucher) return [{ id: voucher.id, name: voucher.name || null }];
  } catch (_) {}
  return rows.length === 1 ? [{ id: rows[0].id, name: rows[0].name }] : [];
}

async function getVoucherSourceSummary(opts = {}) {
  const routerId = Number(opts.routerId) > 0 ? Number(opts.routerId) : null;
  const includeStock = opts.includeStock !== false;
  const key = `${routerId || 'voucher'}|${includeStock ? 'stock' : 'omzet'}`;
  if (!opts.force && cache.data && cache.key === key && Date.now() - cache.ts < 30000) {
    return cache.data;
  }
  if (!opts.force && pending && pending.key === key) return pending.promise;
  const promise = (async () => {
    const routers = voucherRouters(routerId);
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
    const omzet = mergeVoucherOmzet(db, reports, { routerId });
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
    cache = { ts: Date.now(), key, data };
    return data;
  })();
  pending = { key, promise };
  try { return await promise; } finally {
    if (pending && pending.promise === promise) pending = null;
  }
}

module.exports = { getVoucherSourceSummary, voucherRouters };
