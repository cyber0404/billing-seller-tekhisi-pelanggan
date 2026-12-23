'use strict';
/**
 * Regresi voucher tidak sinkron (audit 06.57.16):
 * 1) race timeout permukaan vs fetch dingin -> warmer berkala
 *    <30 menit, satu fetch bersama, kartu voucher berlabel sebagian.
 * 2) Laporan APK bulan berjalan = sumber bersama + reconcile web.
 * 3) Stok APK = stok MikroTik sumber bersama + batch DB berlabel,
 *    definisi unsold/sold sama Manajemen web.
 * 4) Hotspot teknisi hanya router Voucher; gagal = null partial.
 * 5) Owner Mikhmon break per-owner: dua bulan sama-sama terquery.
 * Fixture murni + asersi statis; tanpa DB/MikroTik/WA/pembayaran.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let n = 0;
const ok = (cond, msg) => { n++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { n++; assert.strictEqual(a, b, msg); };

(async () => {
  // ── 1) Warmer: segera, berkala < stale, satu fetch bersama ──
  const svc = require('../services/voucherOmzetService');
  ok(svc.WARM_INTERVAL_MS < svc.STALE_MS, 'interval warmer di bawah batas stale 30 menit');
  eq(svc.WARM_INTERVAL_MS, 5 * 60 * 1000, 'warmer tiap 5 menit');
  let fetches = 0;
  let releaseFetch = null;
  const warmer = svc.startVoucherCacheWarmer({
    intervalMs: 60 * 60 * 1000, // diminta 60 menit -> wajib dipangkas <30
    fetchSummary: () => {
      fetches++;
      return new Promise((resolve) => { releaseFetch = resolve; });
    }
  });
  eq(fetches, 1, 'warmer fetch segera saat start');
  ok(warmer.intervalMs < svc.STALE_MS, 'interval warmer dipangkas di bawah stale');
  const t1 = warmer.tick();
  const t2 = warmer.tick();
  eq(fetches, 1, 'tick bersamaan tidak fetch kedua (satu fetch bersama)');
  releaseFetch({ ok: true });
  await Promise.all([t1, t2]);
  warmer.stop();
  const svcSrc = read('services/voucherOmzetService.js');
  ok(svcSrc.includes('siblingKey') && svcSrc.includes('if (!includeStock) return sibling'),
    'omzet saja bergabung fetch lengkap yang sedang jalan');
  ok(svcSrc.includes('includeStock: true'), 'warmer menghangatkan cache lengkap stok+omzet');
  const appSrc = read('app-customer.js');
  eq((appSrc.match(/startVoucherCacheWarmer\(\)/g) || []).length, 2,
    'warmer dinyalakan di jalur listen utama + alternatif (singleton)');

  // ── 1b) Dashboard finance: sumber belum terbaca berlabel ──
  const { getAdminDashboardFinance, applyVoucherOmzetToMonthlyFinance } =
    require('../utils/adminDashboardFinance');
  const now = new Date();
  const fakeDb = {
    prepare(sql) {
      return {
        get() {
          if (sql.includes("strftime('%m','now'")) {
            return { m: now.getMonth() + 1, y: now.getFullYear() };
          }
          if (sql.includes('agent_transactions')) {
            return { today_amount: 0, today_count: 0, month_amount: 10000, month_count: 2 };
          }
          if (sql.includes('public_voucher_orders')) {
            return { today_amount: 0, today_count: 0, month_amount: 0, month_count: 0 };
          }
          if (sql.includes('period_year*12')) {
            return { period_amount: 0, period_count: 0, period_customers: 0,
              due_amount: 0, due_count: 0, due_customers: 0,
              future_amount: 0, future_count: 0, future_customers: 0,
              all_amount: 0, all_count: 0, all_customers: 0 };
          }
          if (sql.includes('period_month = ?')) {
            return { total_amount: 200000, total_count: 2, paid_amount: 100000,
              paid_count: 1, paid_customers: 1, unpaid_amount: 100000,
              unpaid_count: 1, unpaid_customers: 1, other_amount: 0, other_count: 0 };
          }
          return { today_amount: 0, today_count: 0, month_amount: 0, month_count: 0 };
        },
        all() { return []; }
      };
    }
  };
  const cold = getAdminDashboardFinance(fakeDb, null); // race timeout fetch dingin
  eq(cold.omzet.voucher.month.amount, 10000, 'voucher tercatat tetap tampil saat sumber belum terbaca');
  eq(cold.omzet.voucher.partial, true, 'kartu voucher partial saat sumber belum terbaca');
  eq(cold.omzet.voucher.partialLabel, 'aktivasi Mikhmon belum terbaca',
    'kartu voucher partialLabel saat sumber belum terbaca');
  eq(cold.omzet.totalMonth.partialLabel, 'aktivasi Mikhmon belum terbaca',
    'total 1 bulan ikut berlabel sebagian');
  eq(cold.voucherSource.partialLabel, 'aktivasi Mikhmon belum terbaca',
    'voucherSource null-case membawa partialLabel');
  const warm = getAdminDashboardFinance(fakeDb, {
    reportAvailable: true, partial: false, partialLabel: null,
    source: 'sumber bersama',
    today: { amount: 0, count: 0 },
    month: { amount: 45000, count: 5 },
    bySeller: { month: [] }, bySource: {}
  });
  eq(warm.omzet.voucher.month.amount, 45000, 'voucher hangat memakai omzet sumber bersama');
  eq(warm.omzet.voucher.partial, false, 'voucher lengkap tidak partial');
  eq(warm.omzet.voucher.partialLabel, null, 'voucher lengkap tanpa label sebagian');
  const dash = read('views/admin/dashboard.ejs');
  ok(dash.includes('_voucherPartialLabel')
    && dash.includes('Sebagian: <%= _voucherPartialLabel %>'),
    'kartu voucher dashboard menampilkan partialLabel');

  // ── 2) Laporan APK: reconcile bulan berjalan seperti web ──
  const voucherReportFinance = require('../utils/voucherReportFinance');
  const recDb = { prepare(sql) { return { get() {
    return sql.includes('agent_transactions')
      ? { amount: 10000, count: 2 } : { amount: 5000, count: 1 };
  } }; } };
  const recorded = voucherReportFinance.recordedVoucherMonth(
    recDb, now.getFullYear(), now.getMonth() + 1);
  const reconciled = voucherReportFinance.reconcileVoucherReportMonth({
    recorded, isCurrentMonth: true, isPastMonth: false,
    currentOmzet: {
      partial: false, partialLabel: null, source: 'sumber sama Dashboard',
      month: { amount: 45000, count: 5, recorded,
        activationUnrecorded: { amount: 30000, count: 2 } }
    }
  });
  const finance = {
    pppoeIncome: 100000, pppoeCount: 1, voucherIncome: 15000, voucherCount: 3,
    income: 115000,
    received: { pppoe: { amount: 100000, count: 1 },
      voucher: { amount: 15000, count: 3 },
      total: { amount: 115000, count: 4 } },
    periodBill: { pppoe: { amount: 100000, count: 1 },
      voucher: { amount: 15000, count: 3 },
      total: { amount: 115000, count: 4 } }
  };
  applyVoucherOmzetToMonthlyFinance(finance, reconciled);
  eq(finance.voucherIncome, 45000, 'laporan APK voucher = tercatat + aktivasi belum tercatat');
  eq(finance.income, 145000, 'income APK ikut omzet voucher rekonsiliasi');
  eq(finance.received.total.amount, 145000, 'received total sinkron');
  eq(finance.periodBill.total.amount, 145000, 'periodBill total sinkron');
  eq(finance.partial, false, 'laporan lengkap tidak partial');
  const partialFinance = JSON.parse(JSON.stringify(finance));
  applyVoucherOmzetToMonthlyFinance(partialFinance, {
    amount: 15000, count: 3, partial: true,
    partialLabel: 'aktivasi Mikhmon belum terbaca',
    source: 'tercatat saja', recorded,
    sellerRecorded: recorded.seller, publicRecorded: recorded.public,
    activationUnrecorded: { amount: null, count: null }
  });
  eq(partialFinance.partialLabel, 'aktivasi Mikhmon belum terbaca',
    'laporan sebagian membawa partialLabel');
  eq(partialFinance.received.voucher.partial, true, 'received voucher partial berlabel');
  const api = read('routes/customerAPI.js');
  ok(api.includes("router.get('/app/admin/reports', requireAdminApiAuth, requireAdminOnlyApiAuth, async"),
    'laporan APK async membaca sumber bersama');
  ok(api.includes('voucherSourceWithTimeout(false, 8000)')
    && api.includes('reconcileVoucherReportMonth')
    && api.includes('applyVoucherOmzetToMonthlyFinance(finance, reconciledVoucher)'),
    'laporan APK getVoucherSourceSummary + reconcile seperti web');
  ok(api.includes("reconciledVoucher.partialLabel = 'aktivasi Mikhmon belum terbaca'"),
    'sumber bulan ini belum terbaca tetap partialLabel di APK');

  // ── 3) Stok APK: MikroTik sumber bersama + DB berlabel ──
  const unreadStock = svc.shapeMikrotikStockForApi(null);
  eq(unreadStock.available, false, 'stok belum terbaca available false');
  eq(unreadStock.availableStock, null, 'stok belum terbaca null bukan 0');
  eq(unreadStock.partialLabel, 'stok MikroTik Voucher belum terbaca',
    'stok belum terbaca partialLabel');
  const readStock = svc.shapeMikrotikStockForApi({
    fetchedAt: '2026-12-23T00:00:00.000Z', stale: false,
    stock: { available: true, total: 5100, availableStock: 4900, used: 150,
      onlineUsers: 190, onlineSessions: 195, disabled: 40, unknown: 10,
      byProfile: [{ profile_name: '1-Hari', availableStock: 4900 }],
      routers: [{ routerId: 2 }], source: 'MikroTik Voucher' }
  });
  eq(readStock.availableStock, 4900, 'stok MikroTik tersedia dari sumber bersama');
  eq(readStock.partial, false, 'stok terbaca tidak partial');
  ok(api.includes('voucherSourceWithTimeout(true, 6000)')
    && api.includes('shapeMikrotikStockForApi(voucherSource)')
    && api.includes('mikrotikStock'),
    'stok APK dari getVoucherSourceSummary stok bersama');
  ok(api.includes("label: 'Batch tercatat di Billing (database)'")
    && api.includes('recordedStock') && api.includes('dbStock'),
    'angka DB batch tercatat berlabel database, terpisah stok MikroTik');
  ok(api.includes("COALESCE(v.status, '') IN ('created','ready','seen')")
    && api.includes('v.used_at IS NOT NULL OR v.status = \'used\''),
    'unsold/sold APK definisi Manajemen web');
  const stockEndpoint = api.slice(api.indexOf("router.get('/app/admin/vouchers'"),
    api.indexOf("router.get('/app/admin/vouchers/options'"));
  ok(stockEndpoint.length > 0
    && !stockEndpoint.includes("status = 'unused'")
    && !stockEndpoint.includes("status = 'active'"),
    'definisi status lama unused/active tidak dipakai lagi di stok APK');

  // ── 4) Hotspot teknisi hanya router Voucher ──
  const techSrc = read('services/techMonitoringService.js');
  const fnStart = techSrc.indexOf('function summarizeVoucherHotspot');
  const fnEnd = techSrc.indexOf('// ─── Snapshot dashboard', fnStart);
  ok(fnStart >= 0 && fnEnd > fnStart, 'helper summarizeVoucherHotspot ada');
  const summarizeVoucherHotspot = eval(
    '(' + techSrc.slice(fnStart, fnEnd).trim() + ')');
  const pppoeOkVoucherFail = summarizeVoucherHotspot([
    { id: 1, hotspotQueryOk: true, hotspotActive: 0, hotspotSessions: [] },
    { id: 2, hotspotQueryOk: false, hotspotActive: null, hotspotSessions: [] }
  ], [2]);
  eq(pppoeOkVoucherFail.hotspotVerified, false,
    'hotspot kosong PPPoE tidak memverifikasi voucher');
  eq(pppoeOkVoucherFail.voucherActive, null, 'voucher gagal terbaca null bukan 0');
  eq(pppoeOkVoucherFail.voucherUsersOnline, null, 'user voucher gagal terbaca null');
  eq(pppoeOkVoucherFail.partial, true, 'voucher gagal terbaca partial');
  ok(/belum terbaca/.test(pppoeOkVoucherFail.partialLabel),
    'voucher gagal terbaca partialLabel');
  const voucherOk = summarizeVoucherHotspot([
    { id: 1, hotspotQueryOk: true, hotspotActive: 7,
      hotspotSessions: [{ username: 'bukan-voucher' }] },
    { id: 2, hotspotQueryOk: true, hotspotActive: 3,
      hotspotSessions: [{ username: 'A' }, { username: 'a' }, { username: 'B' }] }
  ], [2]);
  eq(voucherOk.voucherActive, 3, 'voucherActive hanya router Voucher');
  eq(voucherOk.voucherUsersOnline, 2, 'user voucher unik hanya router Voucher');
  const oneOfTwoFail = summarizeVoucherHotspot([
    { id: 2, hotspotQueryOk: true, hotspotActive: 3, hotspotSessions: [] },
    { id: 3, hotspotQueryOk: false, hotspotActive: null, hotspotSessions: [] }
  ], [2, 3]);
  eq(oneOfTwoFail.voucherActive, null,
    'satu router Voucher gagal = total null partial, bukan jumlah sebagian');
  ok(techSrc.includes('mikrotikService.voucherRouterInfo().voucherRouters'),
    'router Voucher dari klasifikasi sumber bersama');

  // ── 5) Owner Mikhmon break per-owner ──
  const mt = read('services/mikrotikService.js');
  ok(mt.includes('const rowsBeforeOwner = rows.length'),
    'batas baris per owner dicatat');
  ok(mt.includes('if (rows.length > rowsBeforeOwner) break'),
    'break varian kapital per-owner');
  ok(!mt.includes('if (rows.length > 0) break'),
    'break global lama yang melewatkan bulan kedua sudah hilang');
  ok(mt.includes('failedOwners') && mt.includes('if (failedOwners > 0 && lastQueryError) throw'),
    'satu owner gagal total = laporan partial, bukan lengkap diam-diam');

  console.log(`test-audit-065716-voucher ok (${n} asersi)`);
})().catch((e) => { console.error(e); process.exit(1); });
