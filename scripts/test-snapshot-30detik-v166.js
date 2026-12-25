'use strict';
/* v166 snapshot 30 detik (Imam 2026-12-25):
 * - warmer latar tiap 30 dtk, satu build bersama, tick dari cache
 *   sumber TANPA force fetch voucher/ACS/OLT saat idle;
 * - tombol Refresh manual memaksa sumber segar, throttle anti-tumpuk;
 * - label terakhir diperbarui + umur di web & APK;
 * - speed/traffic NOC live tetap real-time (tidak dilambatkan).
 * Fixture fiktif lokal: tanpa live/pembayaran/WA/MikroTik asli. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const svc = require('../services/dashboardSnapshotService');
let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('OK  ', name); }
  else { fail++; console.log('GAGAL', name); }
}
function eq(a, b, name) { ok(a === b, `${name} (${a} === ${b})`); }

function financeFixture() {
  return {
    omzet: { pppoe: { today: { amount: 1, count: 1 },
        month: { amount: 80000, count: 8, totalCount: 10 } },
      voucher: { today: { amount: 2, count: 1 },
        month: { amount: 5000, count: 5 } },
      totalMonth: { amount: 85000, count: 13 },
      sellerRankingMonth: { rows: [], partial: false,
        totalAmount: 0, totalCount: 0 } },
    periodBill: { month: 12, year: 2026, periodLabel: 'Desember 2026',
      pppoe: { amount: 80000, count: 8, customers: 8,
        totalAmount: 100000, totalCount: 10 },
      voucher: { amount: 5000, count: 5 },
      total: { amount: 85000, count: 13 } },
    received: { pppoe: { today: { amount: 1, count: 1 },
        month: { amount: 70000, count: 7 } },
      voucher: { today: { amount: 2, count: 1 },
        month: { amount: 5000, count: 5 } },
      total: { today: { amount: 3, count: 2 },
        month: { amount: 75000, count: 12 } } },
    unpaid: { period: { amount: 20000, count: 2, customers: 2 },
      due: { amount: 50000, count: 5, customers: 4 },
      future: { amount: 0, count: 0, customers: 0 },
      all: { amount: 50000, count: 5, customers: 4 } },
    voucherSource: { partial: false, reportAvailable: true },
    thisMonth: 75000, todayRevenue: 3
  };
}
function makeDeps(calls, delayMs = 0) {
  const wait = () => delayMs
    ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve();
  return {
    db: { prepare: () => ({ all: () => [{ status: 'active', c: 3 }] }) },
    billingSvc: { getDashboardStats: () => ({ totalRevenue: 1 }) },
    getVoucherSourceSummary: async (opts) => {
      calls.voucher.push(opts); await wait();
      return { omzet: { reportAvailable: true, partial: false },
        stock: { available: true },
        fetchedAt: new Date().toISOString(), stale: false };
    },
    getAdminDashboardFinance: () => financeFixture(),
    getAcsStats: async () => { calls.acsCached++;
      return { configured: true, available: true, total: 10, online: 9,
        weak: 1, critical: 0, rxKnown: 9, rxUnknown: 1,
        lastSuccessAt: Date.now() }; },
    getAcsStatsFresh: async () => { calls.acsFresh++;
      return { configured: true, available: true, total: 10, online: 10,
        weak: 0, critical: 0, rxKnown: 10, rxUnknown: 0,
        lastSuccessAt: Date.now() }; },
    getOltStats: async (opts) => { calls.olt.push(opts);
      return { onus_total: 12, onus_online: 11, onus_offline: 1,
        onus_weak: 1, partial: false, stale: false,
        cached_at: new Date().toISOString(), cache_age_ms: 1000,
        errors: [], olts_summary: [{ id: 1, name: 'OLT Fiktif',
          host: '192.0.2.1', status: 'Online', onus_total: 12,
          onus_online: 11, onus_offline: 1, onus_weak: 1,
          cached_at: new Date().toISOString(), cache_age_ms: 1000,
          stale: false }] }; }
  };
}
const newCalls = () => ({ voucher: [], acsCached: 0, acsFresh: 0, olt: [] });

(async () => {
  eq(svc.SNAPSHOT_TTL_MS, 30000, 'TTL snapshot 30 detik');
  eq(svc.SNAPSHOT_REFRESH_INTERVAL_MS, 30000, 'interval warmer 30 detik');
  eq(svc.SNAPSHOT_FORCE_MIN_INTERVAL_MS, 5000, 'jeda minimum force 5 detik');

  // Tick/build biasa: dari cache sumber, tanpa force fetch idle.
  svc.resetDashboardSnapshotCache();
  let calls = newCalls();
  const snap = await svc.getDashboardSnapshot(
    { force: true, deps: makeDeps(calls) });
  eq(calls.voucher.length, 1, 'build tick satu baca voucher');
  ok(calls.voucher[0].cacheOnly === true &&
     calls.voucher[0].force === false,
     'tick voucher cacheOnly, bukan force fetch');
  eq(calls.acsCached, 1, 'tick ACS dari cache');
  eq(calls.acsFresh, 0, 'tick ACS tidak force fetch');
  ok(calls.olt[0].cacheOnly === true && calls.olt[0].force === false,
     'tick OLT cacheOnly, bukan force SNMP');
  eq(snap.olt.total, 12, 'ringkasan OLT masuk snapshot');
  ok(!JSON.stringify(snap.olt).includes('192.0.2.1'),
     'host OLT tidak bocor ke snapshot');
  const meta = svc.snapshotMeta(snap, snap.generatedAt + 7000);
  eq(meta.ageMs, 7000, 'meta umur data dihitung saat disajikan');
  eq(meta.nextRefreshAt, snap.generatedAt + 30000,
     'meta jadwal refresh berikut +30 detik');
  ok(meta.voucher && meta.acs && meta.olt,
     'meta umur voucher/ACS/OLT ikut label');

  // Baca dalam TTL: snapshot sama persis, tanpa build baru.
  const again = await svc.getDashboardSnapshot(
    { deps: makeDeps(newCalls()) });
  ok(again === snap, 'baca dalam TTL = snapshot yang sama (id sama)');

  // Refresh manual: force sumber segar.
  const refreshed = await svc.refreshDashboardSnapshot(
    { deps: makeDeps(calls), forceMinIntervalMs: 0 });
  ok(refreshed.forced && !refreshed.throttled,
     'Refresh manual memaksa build sekarang');
  ok(calls.voucher[1].force === true &&
     calls.voucher[1].cacheOnly === false,
     'Refresh manual force voucher');
  eq(calls.acsFresh, 1, 'Refresh manual ACS segar');
  ok(calls.olt[1].force === true, 'Refresh manual OLT forceRefresh');

  // Refresh beruntun: throttle, tanpa fetch baru.
  const before = calls.voucher.length;
  const throttled = await svc.refreshDashboardSnapshot(
    { deps: makeDeps(calls) });
  ok(throttled.throttled && throttled.retryAfterMs > 0,
     'Refresh beruntun ditahan jeda minimum jujur');
  eq(calls.voucher.length, before, 'throttle tanpa fetch sumber baru');

  // Satu build bersama: pemanggil bersamaan tidak menumpuk.
  svc.resetDashboardSnapshotCache();
  calls = newCalls();
  const deps = makeDeps(calls, 60);
  const [a, b, c] = await Promise.all([
    svc.getDashboardSnapshot({ force: true, deps }),
    svc.getDashboardSnapshot({ force: true, deps }),
    svc.refreshDashboardSnapshot({ deps })
  ]);
  ok(a === b && b === c.snapshot, 'build bersamaan satu snapshot');
  eq(calls.voucher.length, 1, 'build bersamaan satu fetch voucher');

  // Warmer: tick bersamaan satu, interval 30 detik.
  let ticks = 0;
  const warmer = svc.startDashboardSnapshotWarmer({
    intervalMs: 30000,
    fetchSnapshot: async () => {
      ticks++; await new Promise((r) => setTimeout(r, 30));
      return null;
    }
  });
  eq(warmer.intervalMs, 30000, 'warmer interval 30 detik');
  await Promise.all([warmer.tick(), warmer.tick(), warmer.tick()]);
  eq(ticks, 1, 'tick warmer bersamaan tidak menumpuk');
  warmer.stop();

  // Penonton aktif: sumber basi >30 dtk disegarkan di latar;
  // sumber segar tidak.
  svc.resetDashboardSnapshotCache();
  calls = newCalls();
  const staleSnap = {
    voucher: { fetchedAt: new Date(Date.now() - 60000).toISOString() },
    acs: { lastSuccessAt: Date.now() },
    olt: { cachedAt: new Date().toISOString() }
  };
  ok(svc.maybeRefreshSourcesForViewer(staleSnap,
      { deps: makeDeps(calls) }) === true,
     'penonton aktif + sumber basi = segarkan latar');
  await new Promise((r) => setTimeout(r, 30));
  ok(calls.voucher.length >= 1 && calls.voucher[0].force === true,
     'segarkan penonton memakai force sumber');
  const freshSnap = {
    voucher: { fetchedAt: new Date().toISOString() },
    acs: { lastSuccessAt: Date.now() },
    olt: { cachedAt: new Date().toISOString() }
  };
  ok(svc.maybeRefreshSourcesForViewer(freshSnap,
      { deps: makeDeps(newCalls()) }) === false,
     'sumber segar tidak disegarkan ulang');

  // Kontrak kasir: tanpa nominal, meta+OLT tetap ada.
  const contract = svc.dashboardContract(snap,
    { includeFinance: false, now: snap.generatedAt + 3000 });
  eq(contract.finance, null, 'kasir tanpa nominal keuangan');
  eq(contract.snapshot.ageMs, 3000, 'kontrak meta umur untuk label');
  eq(contract.oltStats.total, 12, 'kontrak oltStats satu sumber');

  // Sumber cacheOnly + irama layanan.
  const voucherSvc = read('services/voucherOmzetService.js');
  ok(voucherSvc.includes('opts.cacheOnly && entry'),
     'voucher cacheOnly tanpa fetch idle');
  ok(voucherSvc.includes('const FRESH_MS = 30000'),
     'cache voucher segar 30 detik');
  ok(voucherSvc.includes('const WARM_INTERVAL_MS = 5 * 60 * 1000'),
     'warmer voucher idle tetap 5 menit (beban STB)');
  const oltSvc = read('services/oltService.js');
  ok(oltSvc.includes('opts.cacheOnly && cached'),
     'OLT cacheOnly tanpa SNMP idle');
  ok(oltSvc.includes('full ? 30000 : 10000'),
     'cache tabel OLT penuh 30 detik');
  const nocSvc = read('services/nocService.js');
  ok(nocSvc.includes('getAcsStatsCachedOnlyEnriched'),
     'ACS cacheOnly untuk tick warmer');
  ok(nocSvc.includes('getAcsStatsFreshEnriched'),
     'ACS segar hanya Refresh/penonton');
  // NOC live TIDAK dilambatkan.
  ok(nocSvc.includes('const CACHE_TTL_MS = 1000'),
     'cache NOC live tetap 1 detik');
  ok(/setInterval\(async \(\) => \{[\s\S]{0,2000}?\}, 2500\)/.test(nocSvc),
     'sampler traffic NOC live tetap 2,5 detik');
  const techMon = read('services/techMonitoringService.js');
  ok(techMon.includes('const SAMPLE_INTERVAL_MS = 30 * 1000'),
     'sampler MikroTik teknisi 30 detik');
  ok(techMon.includes('const SNAPSHOT_TTL_MS = 30000'),
     'snapshot MikroTik TTL 30 detik satu build bersama');

  // Endpoint + peran.
  const api = read('routes/customerAPI.js');
  ok(api.includes("'/app/admin/dashboard/refresh'") &&
     /dashboard\/refresh'[\s\S]{0,200}requireAdminApiAuth/.test(api),
     'endpoint Refresh API khusus admin/root/kasir');
  ok(api.includes('maybeRefreshSourcesForViewer'),
     'APK penonton aktif menyegarkan sumber basi');
  const portal = read('routes/adminPortal.js');
  ok(portal.includes("router.get('/api/dashboard/snapshot'") &&
     portal.includes("router.post('/api/dashboard/refresh'"),
     'endpoint snapshot + Refresh web');
  ok((portal.match(/requireSidebarMenuAccess\('dashboard'\)/g) || [])
      .length >= 3,
     'endpoint web terikat menu dashboard per peran');
  const app = read('app-customer.js');
  eq((app.match(/startDashboardSnapshotWarmer\(\)/g) || []).length, 2,
     'warmer snapshot nyala di jalur listen utama + alternatif');

  // Label + tombol + poll web.
  const view = read('views/admin/dashboard.ejs');
  for (const needle of ['id="snapshot-label"', 'id="btn-snapshot-refresh"',
      'Terakhir diperbarui', 'setInterval(pollSnapshot30, 30000)',
      "fetchSnapshot(true)", "'/admin/api/dashboard/refresh'",
      'applySnapshotData']) {
    ok(view.includes(needle), 'web dashboard: ' + needle);
  }
  // Label + tombol + auto APK.
  const kt = read('android-app/app/src/main/java/net/gobes/billing/' +
    'ui/admin/AdminHomeFragment.kt');
  for (const needle of ['tvSnapshotLabel', 'btnRefreshSnapshot',
      'Terakhir diperbarui', 'repeatOnLifecycle',
      'tick % 30 == 0', 'dashboard/refresh", "POST"',
      'fetchDashboardData(manual = true)']) {
    ok(kt.includes(needle), 'APK dashboard: ' + needle);
  }
  const xml = read('android-app/app/src/main/res/layout/' +
    'fragment_admin_home.xml');
  ok(xml.includes('@+id/tv_snapshot_label') &&
     xml.includes('@+id/btn_refresh_snapshot'),
     'layout APK label + tombol Refresh');
  const gradle = read('android-app/app/build.gradle.kts');
  ok(gradle.includes('versionCode = 48') &&
     gradle.includes('versionName = "1.6.6"'),
     'APK v166 (1.6.6/code48)');

  svc.resetDashboardSnapshotCache();
  console.log(`\n${pass} lulus, ${fail} gagal`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
