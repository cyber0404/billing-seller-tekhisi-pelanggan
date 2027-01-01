'use strict';
/*
 * Paket lokal loading Pelanggan + hapus permanen backup koreksi
 * (1 Jan 2027). Fixture saja: tanpa live/MikroTik/WA/upload.
 * Jalankan:
 * NODE_PATH=../../local-test/node_modules \
 *   node scripts/test-loading-customers-20270101.js
 * (sesuaikan NODE_PATH dari folder billing paket ini:
 *  ../../local-test/node_modules)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const crypto = require('crypto');
const vm = require('vm');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}
function requireLocal(name) {
  try { return require(name); } catch (_) {
    return require(path.join(root, '../../local-test/node_modules', name));
  }
}
const ejs = requireLocal('ejs');
const express = requireLocal('express');

function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
const stubDb = {
  prepare: () => ({ get: () => null, all: () => [], run: () => ({ changes: 0 }) }),
  exec: () => {}, pragma: () => {},
  transaction: (fn) => (...args) => fn(...args)
};
stub('config/database.js', stubDb);
stub('config/logger.js', { logger: {
  warn() {}, info() {}, error() {}, debug() {} } });
stub('config/settingsManager.js', {
  getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date() });

const mikrotik = require('../services/mikrotikService');
const { gzipCompression } = require('../middleware/gzipCompression');
const permanentDelete = require('../services/customerPermanentDeleteService');
const correction = require('../services/pppoePasswordCorrectionService');

function fixtureCustomers() {
  return Array.from({ length: 158 }, (_, i) => ({
    id: i + 1,
    name: 'Pelanggan ' + (i + 1),
    phone: '08000000' + String(i + 1).padStart(4, '0'),
    pppoe_username: 'user' + (i + 1),
    pppoe_password_display: 'contoh-password',
    hotspot_username: '',
    hotspot_password_display: '',
    router_id: 1,
    package_id: 1,
    package_name: 'Paket 10 Mbps',
    package_price: 150000,
    speed_down: 10000,
    speed_up: 10000,
    status: i < 154 ? 'active' : 'suspended',
    balance: 0,
    address: 'Alamat contoh ' + (i + 1),
    area: i % 2 ? 'Area B' : 'Area A',
    birth_date: '1990-01-01',
    auto_isolate: 1,
    isolate_day: 2,
    unpaid_count: i % 3 === 0 ? 1 : 0,
    unpaid_periods: i % 3 === 0 ? '1/2027' : '',
    unpaid_amount: i % 3 === 0 ? 150000 : 0,
    genieacs_tag: '',
    nik: '',
    email: '',
    mac_address: '',
    static_ip: '',
    connection_type: 'pppoe',
    package_billing_type: 'postpaid',
    expired_at: null,
    use_fup: 0,
    fup_limit_gb: 0,
    bytes_in: 0,
    bytes_out: 0
  }));
}
function renderCustomers(customers, extra = {}) {
  return ejs.renderFile(path.join(root, 'views/admin/customers.ejs'), {
    lang: 'id',
    t: (k, f) => f || k,
    company: 'Gobes Net',
    assetVersion: 'fixture',
    session: { isAdmin: true },
    msg: null,
    customers,
    stats: { total: 158, active: 154, suspended: 4, inactive: 0, ditangguhkan: 0 },
    packages: [{ id: 1, name: 'Paket 10 Mbps', price: 150000 }],
    routers: [{ id: 1, name: 'PPPoE', host: '192.168.1.1', is_active: 1 }],
    olts: [], odps: [], collectors: [],
    areas: ['Area A', 'Area B'], masterAreas: [],
    activeSessionsMap: new Map(),
    search: '', filterStatus: '', filterArea: '', selectedRouterId: null,
    sidebarSelectedRouterId: null,
    sidebarRouterPage: '/admin/customers',
    settings: { radius_enabled: '0', office_lat: '', office_lng: '' },
    getNowLocal: () => '1 Januari 2027',
    sidebarSections: [], sidebarBottomNavItems: [],
    ...extra
  });
}

async function testRenderAndStatic() {
  const admin = read('routes/adminPortal.js');
  const handlerStart = admin.indexOf("router.get('/customers'");
  const handlerEnd = admin.indexOf("router.post('/customers'", handlerStart);
  const handler = admin.slice(handlerStart, handlerEnd);
  ok(handlerStart >= 0 && !handler.includes('getAllActiveSessionsMap'),
    'route Pelanggan render tanpa await sesi MikroTik');
  ok(admin.includes("incomplete: Boolean(activeMap.incomplete)") &&
     admin.includes("refreshing: Boolean(activeMap.refreshing)"),
    'endpoint live-sessions meneruskan incomplete/refreshing');

  const tpl = read('views/admin/customers.ejs');
  const head = tpl.slice(0, tpl.indexOf('</head>'));
  ok(!/unpkg\.com\/leaflet/i.test(head),
    'Leaflet tidak dimuat di head daftar pelanggan');
  ok(tpl.includes('function loadLeaflet()') &&
     tpl.includes('await loadLeaflet()') &&
     tpl.includes('Peta gagal dimuat'),
    'Leaflet malas saat picker dibuka + gagal jujur koordinat manual');
  ok(tpl.includes('fetchLiveSessions(false);\nsetInterval') &&
     tpl.includes('}, 15000);'),
    'fetch sesi sekali saat buka + polling 15 detik');
  ok(!tpl.includes('id="sessions-data"'),
    'sesi MikroTik tidak ditanam di HTML awal');

  const customers = fixtureCustomers();
  const sessions = {};
  for (let i = 1; i <= 226; i++) {
    sessions['user' + i] = {
      username: 'user' + i, ip: '10.10.0.' + (i % 250 + 1),
      uptime: '1d2h', callerId: 'AA:BB:CC:DD:EE:' + String(i % 100).padStart(2, '0'),
      bytesIn: i * 1000000, bytesOut: i * 500000,
      type: 'pppoe', routerId: 1, routerName: 'PPPoE'
    };
  }
  const started = Date.now();
  const html = await renderCustomers(customers);
  const renderMs = Date.now() - started;
  const htmlBytes = Buffer.byteLength(html);
  const gzBytes = zlib.gzipSync(html).length;
  const sessionsJsonBytes = Buffer.byteLength(JSON.stringify({ ok: true, sessions }));
  console.log(`info - HTML 158 pelanggan ${htmlBytes} byte, gzip ${gzBytes} byte, render fixture ${renderMs} ms, JSON 226 sesi ${sessionsJsonBytes} byte`);
  ok((html.match(/<td class="cust-conn-cell"/g) || []).length === 158,
    'fixture render 158 baris pelanggan');
  ok((html.match(/MEMUAT…/g) || []).length >= 158,
    'sel koneksi awal MEMUAT, bukan terputus palsu');
  ok(!html.includes('user226') && !html.includes('user200'),
    '226 sesi tidak ikut HTML awal (sesi menyusul via API)');
  ok(gzBytes < htmlBytes * 0.2,
    'gzip HTML fixture turun >80%');
  ok(renderMs < 5000, 'render fixture tidak menunggu MikroTik lambat/timeout');

  const dataMatch = html.match(/<script id="customers-data"[^>]*>([\s\S]*?)<\/script>/);
  const embedded = JSON.parse(dataMatch[1]);
  ok(embedded.length === 158 && embedded[0].name === 'Pelanggan 1' &&
     embedded[0].pppoe_username === 'user1',
    'data edit/detail 158 pelanggan tetap tertanam benar');

  const filtered = customers.filter((c) =>
    c.status === 'suspended' && c.area === 'Area B');
  const filteredHtml = await renderCustomers(filtered, {
    filterStatus: 'suspended', filterArea: 'Area B', search: 'Pelanggan' });
  ok(filtered.length > 0 &&
     (filteredHtml.match(/<td class="cust-conn-cell"/g) || []).length === filtered.length &&
     filteredHtml.includes(filtered[0].name),
    'pencarian/filter subset render benar');

  // Compile semua template EJS.
  const views = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith('.ejs')) views.push(p);
    }
  })(path.join(root, 'views'));
  for (const file of views) {
    ejs.compile(fs.readFileSync(file, 'utf8'), { filename: file });
  }
  ok(views.length >= 100, `compile EJS ${views.length} template lulus`);
}

async function testClientJs() {
  const tpl = read('views/admin/customers.ejs');
  const liveBlock = tpl.slice(
    tpl.indexOf('// Status koneksi menyusul'),
    tpl.indexOf('function viewCustDetail(idx)'));
  const fetchBlock = tpl.slice(
    tpl.indexOf('async function fetchLiveSessions(force)'),
    tpl.indexOf('function filterByStatus(statusVal)'));

  const cells = [
    { dataset: { username: 'user1' }, innerHTML: 'MEMUAT…' },
    { dataset: { username: 'user2' }, innerHTML: 'MEMUAT…' },
    { dataset: { username: '' }, innerHTML: 'BELUM TERBACA' }
  ];
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) {
      elements.set(id, { id, textContent: '', innerHTML: '', dataset: {} });
    }
    return elements.get(id);
  };
  const responses = [];
  let intervalMs = null;
  let visibilityHandler = null;
  const context = {
    console,
    document: {
      hidden: false,
      querySelectorAll: (sel) => sel === '.cust-conn-cell' ? cells : [],
      getElementById: el,
      addEventListener: (name, fn) => {
        if (name === 'visibilitychange') visibilityHandler = fn;
      }
    },
    fetch: async () => {
      const next = responses.shift();
      if (!next) throw new Error('tidak ada fixture respons');
      if (next instanceof Error) throw next;
      return { ok: true, status: 200, json: async () => next };
    },
    setInterval: (fn, ms) => { intervalMs = ms; return 1; },
    clearTimeout,
    setTimeout,
    esc: (x) => String(x == null ? '' : x)
      .replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
    formatBytesVal: (b) => String(Number(b) || 0) + ' B',
    customersData: [
      { id: 1, name: 'Satu', pppoe_username: 'user1', bytes_in: 0, bytes_out: 0 },
      { id: 2, name: 'Dua', pppoe_username: 'user2', bytes_in: 10, bytes_out: 20 }
    ],
    activeSessionsMapObj: new Map(),
    currentDetailIdx: 1
  };
  context.globalThis = context;
  vm.createContext(context);

  responses.push({
    ok: true, stale: false, expired: false, incomplete: false,
    refreshing: false, ageMs: 100, fetchedAt: Date.now(),
    sessions: { user1: { username: 'user1', ip: '10.0.0.2', uptime: '2h',
      callerId: 'AA:BB', bytesIn: 1000, bytesOut: 500, type: 'pppoe' } }
  });
  vm.runInContext(liveBlock + '\n' + fetchBlock, context);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  ok(cells[0].innerHTML.includes('TERHUBUNG'),
    'sesi menyusul mengubah MEMUAT menjadi TERHUBUNG');
  ok(cells[1].innerHTML.includes('TERPUTUS'),
    'sesi hilang pada data lengkap menjadi TERPUTUS');
  ok(el('v_online_badge').innerHTML.includes('TERPUTUS'),
    'detail pelanggan mengikuti sesi lengkap');
  ok(intervalMs === 15000 && typeof visibilityHandler === 'function',
    'polling klien 15 detik + refresh saat tab terlihat');

  responses.push({
    ok: true, stale: true, expired: false, incomplete: true,
    refreshing: false, ageMs: 45000, fetchedAt: Date.now() - 45000,
    sessions: {}
  });
  await context.fetchLiveSessions(false);
  ok(cells[0].innerHTML.includes('BELUM TERBACA') &&
     !cells[0].innerHTML.includes('TERPUTUS'),
    'data sebagian/basi: ketiadaan sesi bukan TERPUTUS palsu');
  ok(el('live-sessions-status').textContent.includes('sebagian router belum terbaca'),
    'label umur/sebagian jujur di ringkasan status');

  responses.push({
    ok: true, stale: false, expired: false, incomplete: false,
    refreshing: false, ageMs: 0, fetchedAt: Date.now(),
    sessions: { user1: { username: 'user1', ambiguous: true, type: 'pppoe' } }
  });
  await context.fetchLiveSessions(false);
  ok(cells[0].innerHTML.includes('BELUM PASTI'),
    'username ambigu ditampilkan BELUM PASTI');

  responses.push(new Error('jaringan putus'));
  await context.fetchLiveSessions(false);
  ok(el('live-sessions-status').textContent.includes('gagal memperbarui'),
    'fetch gagal sesudah pernah loaded berlabel gagal memperbarui');
}

async function testSessionCache() {
  const create = mikrotik._internals.createActiveSessionsCache;
  ok(mikrotik._internals.ACTIVE_SESSIONS_FRESH_MS === 20000 &&
     mikrotik._internals.ACTIVE_SESSIONS_STALE_MS === 120000,
    'cache sesi 20 detik segar, basi berlabel maks 2 menit');

  let now = 1000000;
  let calls = 0;
  const cache = create({ now: () => now, failureRetryMs: 10000 });
  const fetchOk = async () => {
    calls++;
    return { data: new Map([['user1', { username: 'user1' }]]), complete: true };
  };
  let map = await cache.get(false, fetchOk);
  ok(map.has('user1') && !map.stale && calls === 1,
    'cache sesi: fetch pertama segar');
  now += 10000;
  map = await cache.get(false, fetchOk);
  ok(calls === 1 && !map.stale, 'cache sesi: fresh hit tidak fetch ulang');

  // Stale-while-revalidate: jawab langsung basi, refresh latar sekali.
  let release;
  const slowFetch = () => new Promise((resolve) => {
    calls++;
    release = () => resolve({
      data: new Map([['user2', { username: 'user2' }]]), complete: true });
  });
  now += 15000; // umur 25 detik
  map = await cache.get(false, slowFetch);
  ok(map.stale && map.refreshing && map.has('user1') && calls === 2,
    'cache sesi: stale langsung kembali berlabel + refresh latar');
  map = await cache.get(false, slowFetch);
  ok(calls === 2, 'cache sesi: refresh latar dedupe satu kali');
  release();
  await new Promise((r) => setImmediate(r));
  map = await cache.get(false, fetchOk);
  ok(map.has('user2') && !map.stale,
    'cache sesi: hasil refresh latar menggantikan data basi');

  // Invalidasi saat refresh berjalan: hasil sebelum aksi dibuang,
  // get mengulang fetch sesudah aksi.
  let releaseOld;
  let oldCalls = 0;
  const oldFetch = () => {
    oldCalls++;
    if (oldCalls === 1) {
      return new Promise((resolve) => {
        releaseOld = () => resolve({
          data: new Map([['sebelum-isolir', {}]]), complete: true });
      });
    }
    return Promise.resolve({
      data: new Map([['sesudah-isolir', {}]]), complete: true });
  };
  const pendingForce = cache.get(true, oldFetch);
  cache.invalidate(); // isolir/buka/putus/edit relevan
  releaseOld();
  map = await pendingForce;
  ok(oldCalls === 2 && map.has('sesudah-isolir') &&
     !map.has('sebelum-isolir'),
    'cache sesi: invalidasi membuang hasil sebelum aksi, fetch ulang sesudah aksi');

  // Hasil sebagian tidak menimpa data lengkap basi.
  let now2 = 2000000;
  const cache2 = create({ now: () => now2, failureRetryMs: 10000 });
  await cache2.get(false, async () => ({
    data: new Map([['a', {}], ['b', {}]]), complete: true }));
  now2 += 30000;
  map = await cache2.get(true, async () => ({
    data: new Map([['a', {}]]), complete: false }));
  ok(map.has('b') && map.stale && !map.incomplete,
    'cache sesi: hasil sebagian tidak membuat pelanggan router gagal terputus palsu');

  // Gagal total sesudah kedaluwarsa: expired/incomplete kosong.
  now2 += 200000;
  map = await cache2.get(false, async () => { throw new Error('timeout'); });
  ok(map.size === 0 && map.expired && map.incomplete,
    'cache sesi: gagal sesudah 2 menit = belum terbaca, bukan terputus');
  let failCalls = 0;
  map = await cache2.get(false, async () => {
    failCalls++; throw new Error('timeout lagi');
  });
  ok(failCalls === 0 && map.expired,
    'cache sesi: jeda gagal mencegah hammer MikroTik');
}

function rawRequest(port, pathName, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathName, method, headers
    }, (res) => {
      const chunks = [];
      let firstAt = null;
      res.on('data', (c) => {
        if (firstAt === null) firstAt = Date.now();
        chunks.push(c);
      });
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks), firstAt, endedAt: Date.now()
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function testGzip() {
  const app = express();
  app.use(gzipCompression());
  const bigHtml = '<html><body>' + 'Pelanggan Gobes Net '.repeat(500) + '</body></html>';
  app.get('/html', (req, res) => res.type('html').send(bigHtml));
  app.get('/small', (req, res) => res.type('html').send('<p>kecil</p>'));
  app.get('/json', (req, res) => res.json({ data: 'x'.repeat(5000) }));
  app.get('/download', (req, res) => {
    res.setHeader('Content-Disposition', 'attachment; filename="data.csv"');
    res.type('text/csv').send('a,b\n' + '1,2\n'.repeat(2000));
  });
  app.get('/range', (req, res) => {
    res.status(206);
    res.setHeader('Content-Range', 'bytes 0-4999/10000');
    res.type('html').send(bigHtml);
  });
  app.get('/sse', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    res.write('data: pertama\n\n');
    setTimeout(() => { res.write('data: kedua\n\n'); res.end(); }, 250);
  });
  app.get('/stream-big', (req, res) => {
    res.type('html');
    const chunk = 'y'.repeat(100000);
    for (let i = 0; i < 23; i++) res.write(chunk);
    res.end();
  });
  app.get('/binary', (req, res) => {
    res.type('application/octet-stream').send(Buffer.alloc(5000, 7));
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    let r = await rawRequest(port, '/html', { 'Accept-Encoding': 'gzip' });
    ok(r.headers['content-encoding'] === 'gzip' &&
       zlib.gunzipSync(r.body).toString() === bigHtml &&
       /accept-encoding/i.test(r.headers.vary || ''),
      'gzip HTML besar utuh sesudah gunzip + Vary');
    r = await rawRequest(port, '/html', {});
    ok(!r.headers['content-encoding'] && r.body.toString() === bigHtml,
      'tanpa Accept-Encoding tidak digzip');
    r = await rawRequest(port, '/html', { 'Accept-Encoding': 'gzip;q=0' });
    ok(!r.headers['content-encoding'], 'gzip;q=0 dihormati');
    r = await rawRequest(port, '/small', { 'Accept-Encoding': 'gzip' });
    ok(!r.headers['content-encoding'], 'respons kecil tidak digzip');
    r = await rawRequest(port, '/json', { 'Accept-Encoding': 'gzip' });
    ok(r.headers['content-encoding'] === 'gzip' &&
       JSON.parse(zlib.gunzipSync(r.body).toString()).data.length === 5000,
      'gzip JSON besar utuh');
    r = await rawRequest(port, '/download', { 'Accept-Encoding': 'gzip' });
    ok(!r.headers['content-encoding'] &&
       /attachment/.test(r.headers['content-disposition'] || ''),
      'download attachment tidak digzip');
    r = await rawRequest(port, '/range', { 'Accept-Encoding': 'gzip' });
    ok(r.status === 206 && !r.headers['content-encoding'],
      'range/206 tidak digzip');
    r = await rawRequest(port, '/html', {
      'Accept-Encoding': 'gzip', Range: 'bytes=0-100' });
    ok(!r.headers['content-encoding'], 'request Range tidak digzip');
    const sseStart = Date.now();
    r = await rawRequest(port, '/sse', { 'Accept-Encoding': 'gzip' });
    ok(!r.headers['content-encoding'] &&
       r.body.toString().includes('pertama') &&
       r.body.toString().includes('kedua') &&
       r.firstAt - sseStart < 200 && r.endedAt - sseStart >= 240,
      'SSE mengalir segera, tidak dibuffer/digzip');
    r = await rawRequest(port, '/stream-big', { 'Accept-Encoding': 'gzip' });
    ok(!r.headers['content-encoding'] && r.body.length === 2300000,
      'stream melewati batas buffer diteruskan utuh tanpa gzip');
    r = await rawRequest(port, '/binary', { 'Accept-Encoding': 'gzip' });
    ok(!r.headers['content-encoding'] && r.body.length === 5000,
      'biner tidak digzip');
    r = await rawRequest(port, '/html', { 'Accept-Encoding': 'gzip' }, 'HEAD');
    ok(!r.headers['content-encoding'] && r.body.length === 0,
      'HEAD tidak rusak/tidak digzip');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  ok(read('app-customer.js').includes('app.use(gzipCompression());'),
    'gzip terpasang di app sebelum static/route');
}

function testIndex() {
  ok(read('config/database.js').includes(
    'CREATE INDEX IF NOT EXISTS idx_invoices_customer_status ON invoices(customer_id, status)'),
    'index invoices(customer_id,status) idempoten di skema');
  const raw = new DatabaseSync(':memory:');
  raw.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
      status TEXT, amount INTEGER, period_month INTEGER, period_year INTEGER);`);
  const insC = raw.prepare('INSERT INTO customers (id,name) VALUES (?,?)');
  const insI = raw.prepare(
    'INSERT INTO invoices (customer_id,status,amount,period_month,period_year) VALUES (?,?,?,?,?)');
  for (let c = 1; c <= 158; c++) {
    insC.run(c, 'Pelanggan ' + c);
    for (let m = 1; m <= 12; m++) {
      insI.run(c, m % 3 ? 'paid' : 'unpaid', 150000, m, 2026);
    }
  }
  const query = `SELECT c.id,
      (SELECT COUNT(*) FROM invoices i WHERE i.customer_id=c.id AND i.status='unpaid') AS unpaid
    FROM customers c ORDER BY c.id`;
  const before = raw.prepare(query).all();
  raw.exec('CREATE INDEX IF NOT EXISTS idx_invoices_customer_status ON invoices(customer_id, status)');
  raw.exec('CREATE INDEX IF NOT EXISTS idx_invoices_customer_status ON invoices(customer_id, status)');
  const after = raw.prepare(query).all();
  const plan = raw.prepare(
    "EXPLAIN QUERY PLAN SELECT COUNT(*) FROM invoices WHERE customer_id=1 AND status='unpaid'"
  ).all().map((r) => r.detail).join(' ');
  ok(JSON.stringify(before) === JSON.stringify(after) && after.length === 158,
    'index invoice: hasil query 158 pelanggan/1896 invoice sama');
  ok(/idx_invoices_customer_status/.test(plan),
    'index invoice dipakai query customer+status');
}

function wrapDb(raw) {
  return {
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    pragma: () => {},
    transaction: (fn) => (...args) => {
      raw.exec('BEGIN');
      try { const r = fn(...args); raw.exec('COMMIT'); return r; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
    }
  };
}

async function testPermanentDelete() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(`
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY, name TEXT, phone TEXT, email TEXT,
      nik TEXT, birth_date TEXT, pppoe_username TEXT,
      pppoe_password TEXT, hotspot_username TEXT, hotspot_password TEXT,
      password TEXT, mac_address TEXT, static_ip TEXT, router_id INTEGER,
      package_id INTEGER, status TEXT, area TEXT, address TEXT,
      balance INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      period_month INTEGER, period_year INTEGER, amount INTEGER,
      status TEXT, paid_at TEXT, created_at TEXT, invoice_number TEXT,
      proof_status TEXT, qris_amount_unique INTEGER);
    CREATE TABLE collector_payment_requests (id INTEGER PRIMARY KEY,
      invoice_id INTEGER REFERENCES invoices(id) ON DELETE CASCADE,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
      status TEXT);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
      subject TEXT, status TEXT);
    CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL, status TEXT, proof_status TEXT);
    CREATE TABLE customer_usage (id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE);
    CREATE TABLE public_ppob_orders (id INTEGER PRIMARY KEY,
      customer_id INTEGER, status TEXT);
    CREATE TABLE promo_quota_returns (id INTEGER PRIMARY KEY,
      customer_id INTEGER, invoice_id INTEGER);
    CREATE TABLE tech_monitor_presence (customer_id INTEGER PRIMARY KEY);
    CREATE TABLE tech_monitor_transitions (id INTEGER PRIMARY KEY, customer_id INTEGER);
    CREATE TABLE tech_monitor_events (id INTEGER PRIMARY KEY, customer_id INTEGER);
    CREATE TABLE admin_notify_customer_state (customer_id INTEGER PRIMARY KEY);
    CREATE TABLE wa_manual_sends (id INTEGER PRIMARY KEY, customer_id INTEGER);
    CREATE TABLE broadcast_campaign_claims (id INTEGER PRIMARY KEY, customer_id TEXT);
    CREATE TABLE qris_amount_history (id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL DEFAULT 0, invoice_id INTEGER,
      amount INTEGER, expires_at_ms INTEGER);
    CREATE TABLE pppoe_password_correction_backup (
      run_id TEXT NOT NULL, customer_id INTEGER NOT NULL,
      old_password TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      rolled_back_at TEXT, PRIMARY KEY (run_id, customer_id));
    CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY,
      invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL);
    CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY,
      assigned_to_customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL);
    CREATE TABLE wa_chat_messages (id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL);
    CREATE TABLE ticket_chat_messages (id INTEGER PRIMARY KEY,
      ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL);
    CREATE TABLE tech_ticket_ratings (id INTEGER PRIMARY KEY,
      ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL);
    CREATE TABLE tech_stock_reports (id INTEGER PRIMARY KEY,
      ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      status TEXT);
    CREATE TABLE future_cascade_notes (id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE, note TEXT);
    CREATE TABLE future_setnull_notes (id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL, note TEXT);
    CREATE TABLE ticket_chat_archives (id INTEGER PRIMARY KEY,
      ticket_id INTEGER NOT NULL UNIQUE, customer_name TEXT, transcript_json TEXT);
    CREATE TABLE tech_ticket_assignment_versions (
      ticket_id INTEGER PRIMARY KEY, version INTEGER, technician_id INTEGER);
    CREATE TABLE tech_route_points (id INTEGER PRIMARY KEY, ticket_id INTEGER);
    CREATE TABLE tech_sync_operations (id INTEGER PRIMARY KEY, ticket_id INTEGER);
    CREATE TABLE inventory_logs (id INTEGER PRIMARY KEY, ticket_id INTEGER);
    CREATE TABLE tech_geofence_state (technician_id INTEGER PRIMARY KEY,
      ticket_id INTEGER, phase TEXT, armed INTEGER, outside_since_ms INTEGER);
    CREATE TABLE tech_stock_report_allocations (id INTEGER PRIMARY KEY,
      post_customer_id INTEGER);
  `);
  const db = wrapDb(raw);
  const seedCustomer = (id, name, username) => raw.prepare(
    `INSERT INTO customers (id,name,phone,pppoe_username,pppoe_password,
       router_id,package_id,status,area,address,balance)
     VALUES (?,?,?,?,?,1,1,'active','Area A','Alamat',0)`
  ).run(id, name, '0800' + id, username, 'Contoh123');
  seedCustomer(1, 'Hapus Satu', 'user-hapus');
  seedCustomer(2, 'Tetap Dua', 'user-tetap');
  seedCustomer(3, 'Blokir Tiga', 'user-blokir');
  seedCustomer(4, 'Gagal Empat', 'user-gagal');

  for (const cid of [1, 2, 4]) {
    raw.prepare('INSERT INTO invoices (id,customer_id,period_month,period_year,amount,status) VALUES (?,?,1,2027,150000,?)')
      .run(cid * 10, cid, 'paid');
    raw.prepare('INSERT INTO tickets (id,customer_id,subject,status) VALUES (?,?,?,?)')
      .run(cid * 10, cid, 'Gangguan', 'resolved');
    raw.prepare('INSERT INTO pppoe_password_correction_backup (run_id,customer_id,old_password) VALUES (?,?,?)')
      .run('run-fixture', cid, '@Contoh123');
    raw.prepare('INSERT INTO future_cascade_notes (customer_id,note) VALUES (?,?)')
      .run(cid, 'cascade');
    raw.prepare('INSERT INTO future_setnull_notes (customer_id,note) VALUES (?,?)')
      .run(cid, 'setnull');
    raw.prepare('INSERT INTO ticket_chat_archives (ticket_id,customer_name,transcript_json) VALUES (?,?,?)')
      .run(cid * 10, 'Nama', '[]');
    raw.prepare('INSERT INTO tech_ticket_assignment_versions (ticket_id,version) VALUES (?,1)')
      .run(cid * 10);
    raw.prepare('INSERT INTO tech_route_points (ticket_id) VALUES (?)').run(cid * 10);
    raw.prepare('INSERT INTO agent_transactions (customer_id,invoice_id) VALUES (?,?)')
      .run(cid, cid * 10);
    raw.prepare('INSERT INTO wa_chat_messages (customer_id) VALUES (?)').run(cid);
    raw.prepare('INSERT INTO tech_stock_report_allocations (post_customer_id) VALUES (?)').run(cid);
  }
  raw.prepare("INSERT INTO tech_geofence_state (technician_id,ticket_id,phase,armed,outside_since_ms) VALUES (1,10,'outside',1,123)").run();
  raw.prepare("INSERT INTO tech_geofence_state (technician_id,ticket_id,phase,armed,outside_since_ms) VALUES (2,20,'outside',1,456)").run();

  const count = (sql, ...args) => Number(raw.prepare(sql).get(...args).n);
  let secretCalls = 0;
  const deleteSecretVerified = async () => {
    secretCalls++;
    return { found: true, removed: true, sessionsRemoved: 1 };
  };

  const out = await permanentDelete.deleteCustomerPermanent({
    db, id: 1, confirmName: 'Hapus Satu', actor: 'fixture',
    deleteSecretVerified
  });
  ok(out.deleted && count('SELECT COUNT(*) n FROM customers WHERE id=1') === 0,
    'hapus permanen pelanggan dengan backup koreksi berhasil');
  ok(count("SELECT COUNT(*) n FROM pppoe_password_correction_backup WHERE customer_id=1") === 0 &&
     count("SELECT COUNT(*) n FROM pppoe_password_correction_backup WHERE customer_id=2") === 1,
    'backup koreksi pelanggan dihapus saja, pelanggan lain utuh');
  ok(out.counts.pppoe_password_correction_backup === 1,
    'counts arsip mencatat 1 backup koreksi terhapus');
  const archive = raw.prepare(
    'SELECT snapshot_json, counts_json FROM deleted_customers_archive WHERE customer_id=1'
  ).get();
  ok(archive && !archive.snapshot_json.includes('@Contoh123'),
    'password lama backup tidak disalin ke arsip hapus');
  ok(count('SELECT COUNT(*) n FROM future_cascade_notes WHERE customer_id=1') === 0 &&
     count('SELECT COUNT(*) n FROM future_cascade_notes WHERE customer_id=2') === 1,
    'tabel FK CASCADE masa depan otomatis dibersihkan');
  ok(count('SELECT COUNT(*) n FROM future_setnull_notes WHERE customer_id IS NULL') === 1 &&
     count('SELECT COUNT(*) n FROM future_setnull_notes WHERE customer_id=2') === 1,
    'tabel FK SET NULL masa depan otomatis dilepas');
  ok(count('SELECT COUNT(*) n FROM ticket_chat_archives WHERE ticket_id=10') === 0 &&
     count('SELECT COUNT(*) n FROM ticket_chat_archives WHERE ticket_id=20') === 1 &&
     count('SELECT COUNT(*) n FROM tech_route_points WHERE ticket_id IS NULL') === 1,
    'pointer tiket tanpa FK dibersihkan/dilepas, pelanggan lain utuh');
  const geo = raw.prepare('SELECT ticket_id, armed FROM tech_geofence_state WHERE technician_id=1').get();
  ok(geo.ticket_id === null && geo.armed === 0,
    'geofence tiket terhapus dilepas dan dimatikan');
  ok(count('SELECT COUNT(*) n FROM agent_transactions WHERE customer_id IS NULL') === 1 &&
     count('SELECT COUNT(*) n FROM customers WHERE id=2') === 1,
    'data pelanggan lain tidak ikut terhapus');

  // Rollback koreksi run yang sama sesudah satu pelanggan
  // terhapus permanen: pelanggan tersisa tetap bisa dikembalikan.
  const rolled = correction.rollbackRun(db, 'run-fixture', {
    wrongValue: '@Contoh123', correctValue: 'Contoh123' });
  const cust2 = raw.prepare('SELECT pppoe_password FROM customers WHERE id=2').get();
  const cust4 = raw.prepare('SELECT pppoe_password FROM customers WHERE id=4').get();
  ok(rolled.restored === 2 && cust2.pppoe_password === '@Contoh123' &&
     cust4.pppoe_password === '@Contoh123',
    'rollback koreksi pelanggan lain tetap jalan sesudah hapus permanen');

  // Tabel customer_id tanpa FK yang belum dikenal tetap memblokir
  // sebelum MikroTik disentuh.
  raw.exec('CREATE TABLE unknown_customer_notes (id INTEGER PRIMARY KEY, customer_id INTEGER, note TEXT)');
  raw.prepare('INSERT INTO unknown_customer_notes (customer_id,note) VALUES (3,?)').run('penting');
  const callsBeforeBlock = secretCalls;
  let blocked = null;
  try {
    await permanentDelete.deleteCustomerPermanent({
      db, id: 3, confirmName: 'Blokir Tiga', actor: 'fixture',
      deleteSecretVerified });
  } catch (e) { blocked = e; }
  ok(blocked && /unknown_customer_notes/.test(blocked.message) &&
     secretCalls === callsBeforeBlock &&
     count('SELECT COUNT(*) n FROM customers WHERE id=3') === 1,
    'tabel customer_id tak dikenal memblokir sebelum MikroTik, data utuh');

  // Gagal di tengah transaksi final: semua rollback utuh.
  raw.exec(`CREATE TRIGGER gagal_hapus_pelanggan
    BEFORE DELETE ON customers WHEN OLD.id = 4
    BEGIN SELECT RAISE(ABORT, 'gagal tengah fixture'); END`);
  let failed = null;
  try {
    await permanentDelete.deleteCustomerPermanent({
      db, id: 4, confirmName: 'Gagal Empat', actor: 'fixture',
      deleteSecretVerified });
  } catch (e) { failed = e; }
  ok(failed && /secret PPPoE di MikroTik SUDAH terhapus/.test(failed.message),
    'gagal tengah transaksi dilaporkan jujur secret sudah terhapus');
  ok(count('SELECT COUNT(*) n FROM customers WHERE id=4') === 1 &&
     count('SELECT COUNT(*) n FROM pppoe_password_correction_backup WHERE customer_id=4') === 1 &&
     count('SELECT COUNT(*) n FROM invoices WHERE customer_id=4') === 1 &&
     count('SELECT COUNT(*) n FROM ticket_chat_archives WHERE ticket_id=40') === 1 &&
     count('SELECT COUNT(*) n FROM future_cascade_notes WHERE customer_id=4') === 1,
    'gagal tengah transaksi: pelanggan/backup/tagihan/relasi rollback utuh');
  const pendingArchive = raw.prepare(
    "SELECT status FROM deleted_customers_archive WHERE customer_id=4 ORDER BY id DESC LIMIT 1"
  ).get();
  ok(pendingArchive.status === 'secret_removed_db_pending',
    'arsip saga menandai secret terhapus DB pending, bukan sukses palsu');

  raw.exec('DROP TRIGGER gagal_hapus_pelanggan');
  const retry = await permanentDelete.deleteCustomerPermanent({
    db, id: 4, confirmName: 'Gagal Empat', actor: 'fixture',
    deleteSecretVerified });
  ok(retry.deleted && count('SELECT COUNT(*) n FROM customers WHERE id=4') === 0 &&
     count('SELECT COUNT(*) n FROM pppoe_password_correction_backup WHERE customer_id=4') === 0,
    'ulangi hapus sesudah gagal tengah berhasil menyelesaikan');
}

function testPaymentHashes() {
  const expected = {
    'services/paymentService.js': '223591f76da77596b6fea7d44f284c87ff6f43f334d1af7850e9dab80f2e8460',
    'services/voucherPaymentService.js': 'b30cb742707954af1b2d2012690c22e7038c6fc990b23b0d1839df7b00262ff6',
    'services/paymentNotifyService.js': '42a7257e4362e0e03b92a5a9e073eb14300f659dc7fb32bb9230b0a3de9ae09a',
    'services/uniqueCodeService.js': 'f784bda32193ab079557b14471e4b8129babc379ecc372d0dabf089d9ab1828c',
    'utils/qrisUtil.js': '52cef0478f1854ef213094685ef5268b7c0958fa85b9d45d01099216d5e87144',
    'utils/paymentCallbackGuard.js': '19c93d6947fe8b8c6cd80f0d7a2a3fa9612142d4808fb570ac4d62ae584e0e51',
    'config/donationQris.js': '1d9e695f93ab121257fcb04ac7953fbdfb13625d96cf43617f6d4c04c0d452bd'
  };
  for (const [file, hash] of Object.entries(expected)) {
    const actual = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(root, file))).digest('hex');
    ok(actual === hash, 'hash pembayaran identik: ' + file);
  }
}

(async () => {
  await testRenderAndStatic();
  await testClientJs();
  await testSessionCache();
  await testGzip();
  testIndex();
  await testPermanentDelete();
  testPaymentHashes();
  console.log(`\n${n}/${n} tes loading Pelanggan + hapus permanen lulus`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
