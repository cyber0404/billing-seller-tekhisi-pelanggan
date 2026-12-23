'use strict';
/**
 * Audit 2026-12-23: sesi antar peran tidak saling menendang +
 * angka Dashboard/NOC/APK satu snapshot sumber.
 *
 * Tes HTTP lokal sungguhan (express + express-session, cookie
 * bersama `customer.sid`): login semua peran dalam satu browser,
 * logout satu per satu, peran lain wajib tetap hidup; sesi hanya
 * dihancurkan saat peran terakhir keluar. Regenerate login
 * pelanggan juga wajib mempertahankan peran lain.
 *
 * Snapshot: tiga permukaan fixture (dashboard/noc/apk) membaca
 * getDashboardSnapshot yang sama -> id, angka, dan label sebagian
 * voucher (termasuk saat timeout) identik.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
function requireLocal(name) {
  try { return require(name); } catch (_) {
    return require(path.join(__dirname, '..', '..', '..',
      'local-test', 'node_modules', name));
  }
}
const express = requireLocal('express');
const session = requireLocal('express-session');
const {
  logoutRoles, preservedRoleData, presentRoles
} = require('../utils/roleSession');
const snapshotSvc = require('../services/dashboardSnapshotService');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let passed = 0;
function ok(name, cond) {
  assert(cond, name);
  passed++;
  console.log('ok -', name);
}

// ── Wiring sumber: tidak ada destroy sesi bersama di luar util ──
for (const rel of ['routes/adminPortal.js', 'routes/agentPortal.js',
  'routes/collectorPortal.js', 'routes/techPortal.js',
  'routes/customerPortal.js']) {
  ok(rel + ' tanpa session.destroy langsung',
    !read(rel).includes('req.session.destroy'));
  ok(rel + ' memakai logoutRoles', read(rel).includes('logoutRoles'));
}
ok('dashboard web satu snapshot',
  read('routes/adminPortal.js').includes('dashboardSnapshotService')
  && read('routes/adminPortal.js').includes('dashboardSnapshot:'));
ok('APK dashboard/full/voucher satu snapshot',
  (read('routes/customerAPI.js').match(/adminDashboardSnapshot\(\)/g) || [])
    .length >= 4);
ok('NOC tanpa race voucher 4 detik sendiri',
  !read('services/nocService.js').includes('resolve(null), 4000)')
  && read('services/nocService.js').includes('dashboardSnapshotForNoc'));
ok('tidak ada timeout voucher 6 detik tersisa di routes',
  !read('routes/adminPortal.js').includes('resolve(null), 6000)')
  && !read('routes/customerAPI.js').includes('voucherSourceWithTimeout'));
ok('file baru permanen update',
  read('services/gobesnetUpdateService.js')
    .includes("'services/dashboardSnapshotService.js'")
  && read('services/gobesnetUpdateService.js')
    .includes("'utils/roleSession.js'"));

// ── Fixture HTTP ────────────────────────────────────────────────
const app = express();
app.use(express.json());
app.use(session({
  secret: 'fixture-secret', resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', path: '/' },
  name: 'customer.sid'
}));
const ROLE_DATA = {
  admin: { isAdmin: true, adminUser: 'admin', _gobesnetUpdateToken: 'tok' },
  cashier: { isCashier: true, cashierId: 2, cashierName: 'Kasir' },
  agent: { isAgent: true, agentId: 3, agentName: 'Seller', _agentReceipt: { id: 1 } },
  collector: { isCollector: true, collectorId: 4, collectorName: 'Kolektor', collectorArea: 'A' },
  tech: { isTechnician: true, techId: 5, techName: 'Teknisi' },
  customer: { phone: '081200000000', pppoe_username: 'cust1', router_id: 1 }
};
app.post('/login/:role', (req, res) => {
  Object.assign(req.session, ROLE_DATA[req.params.role]);
  req.session.lang = 'id';
  res.json({ roles: presentRoles(req.session) });
});
const LOGOUT_ROLES = {
  admin: ['admin', 'cashier'], agent: ['agent'], collector: ['collector'],
  tech: ['tech'], customer: ['customer']
};
app.get('/logout/:role', (req, res) => {
  logoutRoles(req, res, LOGOUT_ROLES[req.params.role],
    '/login-page/' + req.params.role);
});
app.get('/login-page/:role', (req, res) => {
  res.json({ page: req.params.role, roles: presentRoles(req.session) });
});
app.get('/who', (req, res) => {
  res.json({ roles: presentRoles(req.session), session: req.session });
});
app.post('/customer-login-regenerate', (req, res) => {
  const preserved = preservedRoleData(req.session, ['customer']);
  req.session.regenerate(() => {
    Object.assign(req.session, preserved,
      { phone: '089900000000', pppoe_username: 'cust-baru' });
    res.json({ roles: presentRoles(req.session) });
  });
});

// Snapshot fixture: DB/billing/voucher palsu terkendali.
let voucherMode = 'ok';
let voucherCalls = 0;
const fakeDb = {
  prepare(sql) {
    if (sql.includes('FROM customers GROUP BY status')) {
      return { all: () => [
        { status: 'active', c: 10 }, { status: 'ditangguhkan', c: 2 },
        { status: 'deferred', c: 1 }, { status: 'suspended', c: 3 },
        { status: 'isolated', c: 4 }, { status: 'inactive', c: 5 },
        { status: 'aneh', c: 6 }
      ] };
    }
    throw new Error('SQL fixture tak dikenal: ' + sql);
  }
};
const fakeDeps = {
  db: fakeDb,
  billingSvc: { getDashboardStats: () => ({ periodPaid: 123000, periodCount: 9 }) },
  getAdminDashboardFinance: (db, omzet) => ({
    omzet: { sellerRankingMonth: { rows: [], partial: !omzet } },
    voucherSource: { bySeller: { month: [] }, partial: !omzet,
      partialLabel: omzet ? null : 'aktivasi Mikhmon belum terbaca' },
    periodBill: { total: { amount: omzet ? 200000 : 100000 } }
  }),
  getVoucherSourceSummary: async () => {
    voucherCalls++;
    if (voucherMode === 'timeout') {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (voucherMode === 'partial') {
      return {
        fetchedAt: '2026-12-23T00:00:00.000Z',
        omzet: { reportAvailable: false, partial: true,
          partialLabel: 'aktivasi Mikhmon belum terbaca' },
        stock: { available: false, total: null }
      };
    }
    return {
      fetchedAt: '2026-12-23T00:00:00.000Z',
      omzet: { reportAvailable: true, partial: false, partialLabel: null },
      stock: { available: true, total: 100, availableStock: 40, used: 60,
        onlineUsers: 12, onlineSessions: 13, disabled: 2 }
    };
  }
};
for (const surface of ['dashboard', 'noc', 'apk']) {
  app.get('/snapshot/' + surface, async (req, res) => {
    const snap = await snapshotSvc.getDashboardSnapshot({
      deps: fakeDeps, timeoutMs: 60
    });
    // NOC tidak menerima nominal: hanya meta + pelanggan + stok.
    if (surface === 'noc') {
      return res.json({ id: snap.id, generatedAt: snap.generatedAt,
        voucher: snap.voucher, custStats: snap.custStats,
        stock: snap.voucherStock });
    }
    return res.json({ id: snap.id, generatedAt: snap.generatedAt,
      voucher: snap.voucher, custStats: snap.custStats,
      billing: snap.billing, finance: snap.finance,
      stock: snap.voucherStock });
  });
}

async function main() {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  async function call(method, url, { follow = true } = {}) {
    const res = await fetch(base + url, {
      method, redirect: follow ? 'follow' : 'manual',
      headers: cookie ? { cookie } : {}
    });
    const setCookies = res.headers.getSetCookie
      ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      const [name, value] = pair.split('=');
      if (name === 'customer.sid') {
        cookie = value ? pair : '';
      }
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, setCookies,
      location: res.headers.get('location') };
  }

  try {
    // Login semua peran dalam satu cookie bersama.
    for (const role of ['admin', 'agent', 'collector', 'tech', 'customer']) {
      const r = await call('POST', '/login/' + role);
      assert.strictEqual(r.status, 200, 'login ' + role);
    }
    let who = await call('GET', '/who');
    assert.deepStrictEqual(who.json.roles.sort(),
      ['admin', 'agent', 'collector', 'customer', 'tech']);
    ok('semua peran hidup dalam satu cookie customer.sid', true);
    const sidBefore = cookie;

    // Logout seller: peran lain tidak tertendang, cookie sama.
    let out = await call('GET', '/logout/agent', { follow: false });
    assert.strictEqual(out.location, '/login-page/agent');
    assert(!out.setCookies.some((c) => c.startsWith('customer.sid=;')
      || /customer\.sid=;/.test(c)), 'cookie sesi tidak dibersihkan');
    who = await call('GET', '/who');
    assert.deepStrictEqual(who.json.roles.sort(),
      ['admin', 'collector', 'customer', 'tech']);
    assert.strictEqual(cookie, sidBefore);
    assert(!('agentId' in who.json.session)
      && !('_agentReceipt' in who.json.session));
    ok('logout seller hanya kunci seller, peran lain tetap', true);

    // Logout kolektor + teknisi bergantian.
    await call('GET', '/logout/collector');
    await call('GET', '/logout/tech');
    who = await call('GET', '/who');
    assert.deepStrictEqual(who.json.roles.sort(), ['admin', 'customer']);
    ok('logout kolektor/teknisi tidak menendang admin/pelanggan', true);

    // Regenerate login pelanggan: admin tetap, pelanggan berganti.
    await call('POST', '/login/agent');
    const regen = await call('POST', '/customer-login-regenerate');
    assert.deepStrictEqual(regen.json.roles.sort(),
      ['admin', 'agent', 'customer']);
    who = await call('GET', '/who');
    assert.strictEqual(who.json.session.phone, '089900000000');
    assert.strictEqual(who.json.session.adminUser, 'admin');
    assert.strictEqual(who.json.session.lang, 'id');
    ok('regenerate login pelanggan mempertahankan peran lain', true);

    // Logout admin (termasuk kasir) + pelanggan: seller tersisa.
    await call('POST', '/login/cashier');
    await call('GET', '/logout/admin');
    who = await call('GET', '/who');
    assert.deepStrictEqual(who.json.roles.sort(), ['agent', 'customer']);
    assert(!('_gobesnetUpdateToken' in who.json.session));
    ok('logout admin membersihkan admin+kasir+token update saja', true);
    await call('GET', '/logout/customer');
    who = await call('GET', '/who');
    assert.deepStrictEqual(who.json.roles, ['agent']);
    ok('logout pelanggan tidak menendang seller', true);

    // Peran terakhir keluar: sesi dihancurkan + cookie dibersihkan.
    out = await call('GET', '/logout/agent', { follow: false });
    assert(out.setCookies.some((c) => /^customer\.sid=;/.test(c)
      || /^customer\.sid=%3A;/.test(c) || c.includes('Expires=Thu, 01 Jan 1970')),
      'cookie sesi dibersihkan saat peran terakhir: ' + out.setCookies);
    who = await call('GET', '/who');
    assert.deepStrictEqual(who.json.roles, []);
    ok('logout peran terakhir menghancurkan sesi + cookie', true);

    // ── Snapshot satu sumber ────────────────────────────────────
    snapshotSvc.resetDashboardSnapshotCache();
    voucherMode = 'ok'; voucherCalls = 0;
    const [dash, noc, apk] = await Promise.all([
      call('GET', '/snapshot/dashboard'),
      call('GET', '/snapshot/noc'),
      call('GET', '/snapshot/apk')
    ]);
    assert.strictEqual(dash.json.id, noc.json.id);
    assert.strictEqual(dash.json.id, apk.json.id);
    assert.strictEqual(voucherCalls, 1);
    assert.deepStrictEqual(dash.json.custStats, noc.json.custStats);
    assert.deepStrictEqual(dash.json.custStats, apk.json.custStats);
    assert.strictEqual(dash.json.custStats.suspended, 7); // 3+4 isolir
    assert.strictEqual(dash.json.custStats.deferred, 3); // 2+1
    assert.strictEqual(dash.json.custStats.total, 31);
    assert.strictEqual(dash.json.custStats.other, 6);
    assert.strictEqual(dash.json.stock.total, noc.json.stock.total);
    assert.strictEqual(dash.json.finance.snapshot.id, dash.json.id);
    assert(!('finance' in noc.json) && !('billing' in noc.json));
    ok('dashboard/NOC/APK satu snapshot id+angka, NOC tanpa nominal', true);

    // Timeout voucher: label sebagian sama persis di semua permukaan.
    snapshotSvc.resetDashboardSnapshotCache();
    voucherMode = 'timeout';
    const tDash = await call('GET', '/snapshot/dashboard');
    const tNoc = await call('GET', '/snapshot/noc');
    const tApk = await call('GET', '/snapshot/apk');
    for (const r of [tDash, tNoc, tApk]) {
      assert.strictEqual(r.json.voucher.timedOut, true);
      assert.strictEqual(r.json.voucher.partial, true);
      assert.strictEqual(r.json.voucher.partialLabel,
        'aktivasi Mikhmon belum terbaca');
      assert.strictEqual(r.json.voucher.stockPartialLabel,
        'stok MikroTik Voucher belum terbaca');
    }
    assert.strictEqual(tDash.json.id, tApk.json.id);
    assert.strictEqual(tDash.json.finance.voucherSource.partialLabel,
      'aktivasi Mikhmon belum terbaca');
    ok('timeout voucher label partial sama dashboard/NOC/APK', true);

    // Sumber terbaca tapi partial: label sumber yang sama dipakai.
    snapshotSvc.resetDashboardSnapshotCache();
    voucherMode = 'partial';
    const pDash = await call('GET', '/snapshot/dashboard');
    const pNoc = await call('GET', '/snapshot/noc');
    assert.strictEqual(pDash.json.voucher.timedOut, false);
    assert.strictEqual(pDash.json.voucher.partialLabel,
      pNoc.json.voucher.partialLabel);
    assert.strictEqual(pDash.json.voucher.stockPartial, true);
    ok('partial terbaca label sama, bukan timeout', true);

    console.log('\n' + passed + ' pemeriksaan lulus.');
  } finally {
    server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
