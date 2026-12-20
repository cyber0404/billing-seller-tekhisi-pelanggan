'use strict';
/**
 * Uji fixture: (1) migrasi updated_at RADIUS skema lama,
 * (2) NOC default router PPPoE nyata (Rumahan) tanpa entri settings
 * fiktif, (3) default router Voucher, (4) status ACS selaras +
 * anti-spam log hotspot. Semua jaringan/DB di-stub.
 * Jalankan: node scripts/test-router-radius-monitoring.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (a, b, m) => { checks++; assert.strictEqual(a, b, `${m}: ${a} !== ${b}`); };
const ok = (c, m) => { checks++; assert.ok(c, m); };

// ─── (1) Migrasi RADIUS pada skema lama ────────────────────────────────────
function testRadiusMigration() {
  const src = fs.readFileSync(path.join(root, 'config/database.js'), 'utf8');
  const nasCreate = src.slice(src.indexOf('CREATE TABLE IF NOT EXISTS radius_nas'),
    src.indexOf('CREATE TABLE IF NOT EXISTS radius_accounting'));
  ok(nasCreate.includes('updated_at'), 'CREATE radius_nas memuat updated_at');
  const fnMatch = src.match(/function ensureTimestampColumns[\s\S]*?\n}\n/);
  ok(fnMatch, 'ensureTimestampColumns ada di database.js');
  const ensureTimestampColumns = eval(`(${fnMatch[0].replace(/^function ensureTimestampColumns/, 'function')})`);

  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(':memory:');
  // Skema lama live: radius_nas tanpa updated_at, accounting juga.
  raw.exec(`
    CREATE TABLE radius_nas (
      id INTEGER PRIMARY KEY AUTOINCREMENT, nasname TEXT NOT NULL UNIQUE,
      shortname TEXT DEFAULT '', secret TEXT NOT NULL,
      description TEXT DEFAULT '', is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT '2026-01-01 00:00:00');
    CREATE TABLE radius_accounting (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL,
      session_id TEXT NOT NULL, status_type INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT '2026-01-01 00:00:00');
    INSERT INTO radius_nas (nasname, secret) VALUES ('10.0.0.1', 'x');
    INSERT INTO radius_accounting (username, session_id) VALUES ('u1', 's1');
  `);
  const db = {
    prepare: (sql) => ({ all: () => raw.prepare(sql).all() }),
    exec: (sql) => raw.exec(sql)
  };
  ensureTimestampColumns(db, 'radius_nas');
  ensureTimestampColumns(db, 'radius_accounting');
  ensureTimestampColumns(db, 'radius_nas'); // idempotent: jalan kedua aman
  ensureTimestampColumns(db, 'radius_accounting');

  // Query persis route /admin/radius-settings + toggle NAS.
  const nas = raw.prepare(
    'SELECT id, nasname, shortname, description, is_active, created_at, updated_at FROM radius_nas ORDER BY id DESC'
  ).all();
  eq(nas.length, 1, 'nasList terbaca sesudah migrasi');
  eq(nas[0].updated_at, '2026-01-01 00:00:00', 'updated_at terisi dari created_at');
  raw.prepare("UPDATE radius_nas SET is_active = ?, updated_at = '2026-01-02 00:00:00' WHERE id = ?").run(0, nas[0].id);
  const acct = raw.prepare('SELECT updated_at FROM radius_accounting').all();
  eq(acct[0].updated_at, '2026-01-01 00:00:00', 'accounting updated_at terisi');
  raw.close();
}

// ─── Stub bersama ──────────────────────────────────────────────────────────
let settings = {};
let routersFixture = [];
let axiosBehavior = async () => ({ status: 200, data: [] });
const logLines = [];
const loggerStub = {
  info: (...a) => logLines.push(['info', a.join(' ')]),
  warn: (...a) => logLines.push(['warn', a.join(' ')]),
  error: (...a) => logLines.push(['error', a.join(' ')]),
  debug: () => {}
};
const dbStub = {
  prepare(sql) {
    const q = String(sql);
    return {
      all() {
        if (q.includes('voucher_batches') || q.includes('FROM vouchers') ||
            q.includes('voucher_packages') || q.includes("connection_type = 'hotspot'")) {
          return [{ router_id: 2 }];
        }
        if (q.includes('pppoe_username')) return [{ router_id: 1 }];
        if (q.includes('GROUP BY status')) return [{ status: 'active', c: 10 }];
        if (q.includes('FROM genieacs_servers')) return [];
        return [];
      },
      get(id) {
        if (q.includes('FROM routers WHERE id')) {
          return { id, name: 'Voucher', host: '127.0.0.1', port: 1, user: 'x', password: 'y', is_active: 1 };
        }
        if (q.includes('audit_trail')) return { c: 0 };
        return undefined;
      },
      run() { return { changes: 1 }; }
    };
  }
};
function menuFixture(routerId) {
  const base = {
    '/system/resource': [{ 'board-name': 'RB', version: '7.15', 'cpu-load': '5',
      'total-memory': '1000', 'free-memory': '500',
      'total-hdd-space': '1000', 'free-hdd-space': '500', uptime: '1d' }],
    '/system/health': [{ voltage: '24.0', temperature: '40' }],
    '/interface': [{ name: 'ether1', type: 'ether', running: 'true',
      'rx-byte': '1000', 'tx-byte': '1000' }],
    '/ip/route': [{ 'dst-address': '0.0.0.0/0', 'immediate-gw': '1.1.1.1%ether1', active: 'true' }],
    '/ppp/active': [], '/ppp/secret': [],
    '/ip/hotspot/active': [], '/ip/hotspot/user': [], '/ip/hotspot': []
  };
  return base;
}
const mikrotikStub = {
  getAllRouters: () => routersFixture,
  async getConnection(routerId) {
    const fixture = menuFixture(routerId);
    return {
      api: {
        send: async (words) => fixture[String(words[0]).replace(/\/print$/, '')] || [],
        close: async () => {}
      },
      client: { menu: (p) => ({ get: async () => fixture[p] || [] }) }
    };
  },
  checkConnection: async () => true
};
let useRealMikrotik = false;
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'axios') return { get: (...a) => axiosBehavior(...a) };
  if (request === 'routeros-client') return { RouterOSClient: class {} };
  if (request.startsWith('node-routeros/')) {
    return { Channel: class {}, Receiver: class {}, RosException: class extends Error {} };
  }
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('config/settingsManager')) {
    return {
      getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d),
      getSettings: () => settings,
      getSettingsWithCache: () => settings
    };
  }
  if (request.endsWith('config/logger')) return { logger: loggerStub };
  if (!useRealMikrotik &&
      (request.endsWith('services/mikrotikService') || request === './mikrotikService')) {
    return mikrotikStub;
  }
  return origLoad.call(this, request, ...args);
};
function fresh(rel) {
  const p = require.resolve(path.join(root, rel));
  delete require.cache[p];
  return require(p);
}

async function main() {
  testRadiusMigration();

  // ─── (2)+(3) Rumahan/Voucher live, settings lama basi ───────────────────
  routersFixture = [
    { id: 2, name: 'Voucher', host: '10.0.0.2', is_active: 1 },
    { id: 1, name: 'Rumahan', host: '10.0.0.1', is_active: 1 }
  ];
  settings = { mikrotik_host: '10.0.0.99', mikrotik_name: '', genieacs_url: '' };
  axiosBehavior = async () => ({ status: 200, data: [] });
  let noc = fresh('services/nocService.js');
  let list = noc.getNocRouters();
  eq(list.map(r => r.id).join(','), '1,2', 'entri settings fiktif disaring, PPPoE Rumahan pertama');
  eq(list[0].role, 'pppoe', 'Rumahan peran PPPoE');
  eq(list[1].role, 'voucher', 'Voucher peran voucher');
  eq(noc.getRoleRouterId('pppoe'), 1, 'default PPPoE = Rumahan');
  eq(noc.getRoleRouterId('voucher'), 2, 'default Voucher = router voucher');
  let data = await noc.getNocData(null);
  eq(data.router.id, 1, 'getNocData() default Rumahan');
  eq(data.router.connected, true, 'Rumahan connected');
  data = await noc.getNocData('settings_json');
  eq(data.router.id, 1, "permintaan lama 'settings_json' diarahkan ke Rumahan");
  data = await noc.getNocData(2);
  eq(data.router.id, 2, 'pilihan eksplisit Voucher dihormati');

  // Hanya router Voucher di DB + settings PPPoE nyata: settings mengisi PPPoE.
  routersFixture = [{ id: 2, name: 'Voucher', host: '10.0.0.2', is_active: 1 }];
  settings = { mikrotik_host: '10.0.0.1', mikrotik_name: 'Rumahan', genieacs_url: '' };
  noc = fresh('services/nocService.js');
  list = noc.getNocRouters();
  eq(list[0].id, 'settings_json', 'settings PPPoE nyata tetap tampil bila DB hanya voucher');
  eq(noc.getRoleRouterId('voucher'), 2, 'voucher tetap router DB');

  // ─── (4a) Status ACS selaras: sumber basi 404 + ACS nyata 227 ───────────
  const diag = fresh('services/diagnosticsService.js');
  axiosBehavior = async (url) => (String(url).includes('basi')
    ? { status: 404, data: 'not found' }
    : { status: 200, data: Array.from({ length: 227 }, (_, i) => ({ _id: String(i) })) });
  let acs = await diag.checkAcsStatus({
    builtinEnabled: false,
    sources: [
      { name: 'Default ACS lama', url: 'http://basi.local:7557' },
      { name: 'GobesNet ACS', url: 'http://acs.local:7557/' }
    ]
  });
  eq(acs.status, 'online', 'ACS nyata online walau sumber lama 404 (bukan WARNING)');
  ok(acs.message.includes('227'), 'pesan menyebut 227 perangkat');
  acs = await diag.checkAcsStatus({ builtinEnabled: false, sources: [] });
  eq(acs.status, 'warning', 'tanpa konfigurasi = warning jujur, bukan localhost karangan');
  axiosBehavior = async () => { const e = new Error('refused'); e.code = 'ECONNREFUSED'; throw e; };
  acs = await diag.checkAcsStatus({
    builtinEnabled: false, sources: [{ name: 'ACS', url: 'http://acs.local:7557' }]
  });
  eq(acs.status, 'offline', 'semua sumber gagal = offline');

  // ─── (4b) Anti-spam: hotspot gagal tidak log/bertanya berulang ──────────
  useRealMikrotik = true;
  const mt = fresh('services/mikrotikService.js');
  useRealMikrotik = false;
  logLines.length = 0;
  await assert.rejects(() => mt.getHotspotActive(2));
  await assert.rejects(() => mt.getHotspotActive(2));
  await assert.rejects(() => mt.getHotspotActive(2));
  const hotspotLogs = logLines.filter(([, m]) => m.includes('active Hotspot sessions'));
  eq(hotspotLogs.length, 1, 'error hotspot sessions dicatat sekali, bukan tiap poll');

  console.log(`OK ${checks} checks`);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
