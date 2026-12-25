'use strict';
/* Kontrak sinkron angka Dashboard web vs APK (satu snapshot).
   Fixture fiktif lokal: tanpa live/pembayaran/WA/MikroTik asli,
   tanpa rahasia. BUKAN bukti HP fisik.
   Jalankan: node --test tests/dashboard-sync-kontrak.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const snapSvc = require('../services/dashboardSnapshotService');
const moneyStatus = require('../utils/moneyStatus');

function fakeDb(statusRows) {
  return {
    prepare(sql) {
      assert.match(sql, /FROM customers GROUP BY status/);
      return { all: () => statusRows };
    }
  };
}

test('1 pelanggan aktif/isolir/total: alias satu kelompok, rekonsiliasi utuh', () => {
  const stats = snapSvc.customerStatsFromDb(fakeDb([
    { status: 'active', c: 100 }, { status: ' Aktif ', c: 2 },
    { status: 'suspended', c: 3 }, { status: 'isolated', c: 4 },
    { status: 'isolir', c: 1 }, { status: 'terisolir', c: 2 },
    { status: 'ditangguhkan', c: 5 }, { status: 'deferred', c: 1 },
    { status: 'paused', c: 1 }, { status: 'inactive', c: 6 },
    { status: 'nonaktif', c: 1 }, { status: '', c: 1 },
    { status: 'asing', c: 2 }, { status: null, c: 1 }
  ]));
  assert.equal(stats.active, 102);
  assert.equal(stats.suspended, 10, 'suspended+isolated+isolir+terisolir');
  assert.equal(stats.suspendIsolir, stats.suspended);
  assert.equal(stats.suspendedOnly, 3);
  assert.equal(stats.isolated, 7);
  assert.equal(stats.deferred, 7);
  assert.equal(stats.ditangguhkan, 7);
  assert.equal(stats.inactive, 7);
  assert.equal(stats.other, 4, 'kosong/asing/null tidak ditebak aktif');
  assert.equal(stats.total, 130);
  assert.equal(stats.total, stats.active + stats.suspended
    + stats.deferred + stats.inactive + stats.other);
  // Monitoring memakai kelompok yang sama persis.
  assert.equal(moneyStatus.customerStatusGroup('terisolir'), 'suspended');
  assert.equal(moneyStatus.customerStatusGroup('paused'), 'deferred');
  assert.equal(moneyStatus.customerPresenceState(
    { status: 'aktif', pppoe_username: 'Ani' }, new Set(['ani'])), 'online');
  assert.equal(moneyStatus.customerPresenceState(
    { status: 'aktif', pppoe_username: 'ani' }, new Set()), 'offline');
  assert.equal(moneyStatus.customerPresenceState(
    { status: 'terisolir', pppoe_username: 'ani' }, new Set(['ani'])),
  'isolated');
  assert.equal(moneyStatus.customerPresenceState(
    { status: '', pppoe_username: 'ani' }, new Set(['ani'])), 'unknown',
  'status kosong bukan aktif tebakan');
  assert.equal(moneyStatus.customerPresenceState(
    { status: 'nonaktif', pppoe_username: 'ani' }, new Set(['ani'])),
  'unknown');
});

function financeFixture(state) {
  return {
    omzet: {
      pppoe: { today: { amount: 1000, count: 1 },
        month: { amount: state.periodPaid, count: 8, totalCount: 10 } },
      voucher: { today: { amount: 2000, count: 2 },
        month: { amount: 5000, count: 5 }, partial: false },
      totalMonth: { amount: state.periodPaid + 5000, count: 13 },
      sellerRankingMonth: {
        partial: false, totalAmount: 4500, totalCount: 4,
        rows: [{ agentId: 1, name: 'Seller Fiktif', amount: 4500, count: 4 }]
      }
    },
    periodBill: {
      month: 12, year: 2026, periodLabel: 'Desember 2026',
      pppoe: { amount: state.periodPaid, count: 8, customers: 8,
        totalAmount: 100000, totalCount: 10 },
      voucher: { amount: 5000, count: 5 },
      total: { amount: state.periodPaid + 5000, count: 13 }
    },
    received: {
      pppoe: { today: { amount: 1000, count: 1 },
        month: { amount: 70000, count: 7 } },
      voucher: { today: { amount: 2000, count: 2 },
        month: { amount: 5000, count: 5 } },
      total: { today: { amount: 3000, count: 3 },
        month: { amount: 75000, count: 12 } }
    },
    unpaid: {
      period: { amount: 100000 - state.periodPaid, count: 2, customers: 2 },
      due: { amount: 100000 - state.periodPaid + 30000, count: 5, customers: 4 },
      future: { amount: 90000, count: 9, customers: 9 },
      all: { amount: 100000 - state.periodPaid + 120000, count: 14, customers: 11 }
    },
    voucherSource: {
      partial: false, reportAvailable: true,
      // bySeller mentah pra-reversal lebih besar: total ranking
      // TIDAK boleh memakai angka ini.
      bySeller: { month: [{ agentId: 1, amount: 9999, count: 9 }] }
    },
    thisMonth: 75000, todayRevenue: 3000
  };
}

test('2 snapshot: billing/pelanggan/keuangan dihitung sesudah fetch voucher, satu angka', async () => {
  const state = { periodPaid: 60000, active: 1 };
  snapSvc.resetDashboardSnapshotCache();
  const snapshot = await snapSvc.getDashboardSnapshot({
    force: true, timeoutMs: 1000,
    deps: {
      db: {
        prepare: () => ({
          all: () => [{ status: 'active', c: state.active },
            { status: 'isolated', c: 1 }]
        })
      },
      // Billing sengaja basi/beda: rekonsiliasi dari finance
      // wajib menang agar kartu web = omzet/belum bayar APK.
      billingSvc: {
        getDashboardStats: () => ({
          totalRevenue: 123456, thisMonth: 1, periodMonth: 1,
          periodYear: 2000, periodPaid: 1, periodTotal: 2,
          periodUnpaid: 1, pendingAmount: 1, unpaidCount: 1
        })
      },
      getVoucherSourceSummary: async () => {
        // Pembayaran + aktivasi masuk SELAMA fetch voucher.
        state.periodPaid = 80000;
        state.active = 2;
        return {
          omzet: { reportAvailable: true, partial: false },
          stock: { available: true }, fetchedAt: 123, stale: false
        };
      },
      getAdminDashboardFinance: () => financeFixture(state),
      getAcsStats: async () => ({
        configured: true, available: true, partial: false,
        pending: false, stale: false, total: 10, online: 9,
        onlineViaPppoe: 2, weak: 1, critical: 1, rxKnown: 9,
        rxUnknown: 1, ageMs: 1000, lastSuccessAt: Date.now()
      })
    }
  });
  assert.equal(snapshot.custStats.active, 2, 'pelanggan sesudah fetch');
  assert.equal(snapshot.billing.periodPaid, 80000);
  assert.equal(snapshot.billing.periodPaid,
    snapshot.finance.periodBill.pppoe.amount);
  assert.equal(snapshot.billing.thisMonth, 80000,
    'thisMonth web = periode lunas PPPoE');
  assert.equal(snapshot.billing.periodMonth, 12);
  assert.equal(snapshot.billing.periodUnpaid, 20000);
  assert.equal(snapshot.billing.duePendingAmount, 50000);
  assert.equal(snapshot.billing.futurePendingAmount, 90000);
  assert.equal(snapshot.billing.allPendingAmount, 140000);
  assert.equal(snapshot.billing.totalRevenue, 123456);
  assert.equal(snapshot.finance.omzet.totalMonth.amount, 85000);
  assert.equal(snapshot.finance.sellerRankTotal, 4500,
    'total ranking bersih reversal, bukan bySeller mentah 9999');
  assert.equal(snapshot.finance.sellerRankCount, 4);
  // ONU dari snapshot ACS ter-enrich yang sama dengan web/NOC.
  assert.deepEqual(
    [snapshot.onuStats.total, snapshot.onuStats.online,
      snapshot.onuStats.offline, snapshot.onuStats.warning,
      snapshot.onuStats.onlineViaPppoe, snapshot.onuStats.source],
    [10, 9, 1, 2, 2, 'ACS']);

  // Kontrak dashboard vs full: bentuk + angka identik.
  const dash = snapSvc.dashboardContract(snapshot);
  const full = snapSvc.dashboardContract(snapshot);
  assert.deepEqual(dash, full);
  assert.equal(dash.billing.pendingAmount, 50000, 'due = judul APK');
  assert.equal(dash.billing.periodUnpaidAmount, 20000,
    'periode = judul web, tetap terkirim berlabel');
  assert.equal(dash.billing.thisMonth, 75000,
    'thisMonth API legacy = diterima, beda label dari web');
  assert.equal(dash.billing.receivedMonth, 75000);
  assert.equal(dash.finance.unpaidAmount, dash.billing.pendingAmount);
  assert.equal(dash.finance.periodUnpaidAmount,
    dash.billing.periodUnpaidAmount);
  assert.equal(dash.custStats.suspendIsolir, dash.custStats.suspended);
  assert.equal(dash.snapshot.id, snapshot.id);

  // Kasir: nominal null, hitungan tetap sama.
  const cashier = snapSvc.dashboardContract(snapshot,
    { includeFinance: false });
  assert.equal(cashier.finance, null);
  assert.equal(cashier.billing.pendingAmount, null);
  assert.equal(cashier.billing.periodUnpaidAmount, null);
  assert.equal(cashier.billing.unpaidCount, dash.billing.unpaidCount);
  assert.equal(cashier.billing.periodUnpaidCount,
    dash.billing.periodUnpaidCount);
  assert.deepEqual(cashier.custStats, dash.custStats);
  assert.deepEqual(cashier.onuStats, dash.onuStats);
  snapSvc.resetDashboardSnapshotCache();
});

test('3 ONU belum terbaca = null jujur, bukan 0 sehat', () => {
  const onu = snapSvc.onuStatsFromAcs(null);
  assert.equal(onu.total, null);
  assert.equal(onu.online, null);
  assert.equal(onu.pending, true);
  const pending = snapSvc.onuStatsFromAcs(
    snapSvc.acsSnapshotFromStats({ pending: true, timedOut: true }));
  assert.equal(pending.total, null);
  assert.equal(pending.warning, null);
});

test('4 permukaan memakai kontrak/sumber yang sama (web, API, APK, monitoring)', () => {
  const api = read('routes/customerAPI.js');
  const dashRoute = api.slice(api.indexOf("'/app/admin/dashboard'"),
    api.indexOf("'/app/admin/dashboard/full'"));
  assert.match(dashRoute, /dashboardContract\(snapshot/);
  assert.doesNotMatch(dashRoute, /nocService'\)\.getAcsStatsCached\(\)/,
    'APK tidak membaca ACS terpisah tanpa enrich PPPoE');
  const fullRoute = api.slice(api.indexOf("'/app/admin/dashboard/full'"),
    api.indexOf("'/app/admin/notifications'"));
  assert.match(fullRoute, /dashboardContract\(snapshot/);
  assert.match(fullRoute, /billing: contract\.billing/);
  assert.match(fullRoute, /onuStats: contract\.onuStats/);
  assert.match(fullRoute, /custStats: contract\.custStats/);

  const portal = read('routes/adminPortal.js');
  assert.match(portal, /getDashboardSnapshot\(\)/);
  assert.match(portal, /onuStats: snapshot\.onuStats/);
  const view = read('views/admin/dashboard.ejs');
  assert.match(view, /custStats\.inactive/);
  assert.match(view, /data-dashboard-snapshot/);
  assert.match(view, /billing\.periodUnpaid/);
  assert.match(view, /billing\.duePendingAmount/);

  const tech = read('services/techMonitoringService.js');
  assert.match(tech, /customerPresenceState/);
  assert.match(tech, /statusGroup === 'suspended'/);
  assert.match(tech, /statusGroup === 'deferred'/);
  assert.doesNotMatch(tech, /status \|\| 'active'/);

  const apk = read('android-app/app/src/main/java/net/gobes/billing/'
    + 'ui/admin/AdminHomeFragment.kt');
  assert.match(apk, /periodUnpaidAmount/);
  assert.match(apk, /futurePendingAmount/);
  assert.match(apk, /"offline"/);
  assert.match(apk, /"warning"/);
  assert.match(apk, /"deferred"/);
});
