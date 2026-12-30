/**
 * Monitoring Teknisi GobesNet (v144)
 * - Multi-MikroTik berapa pun: user online/offline/terisolir, traffic tiap
 *   router + total, PPPoE/voucher terpisah, CPU/RAM/uptime, suhu/voltase
 *   dan UPS hanya bila terbaca dari RouterOS (jujur, tidak dikarang).
 * - OLT/ONU + RX terlemah + kapasitas/prediksi PON (asumsi diberi label).
 * - Presence pelanggan PPPoE: offline >5 menit baru event, pulih event,
 *   anti-dobel (dedupe_key), anti-flapping, massal = satu event.
 * - Router mati/pulih event. Riwayat event tersimpan untuk APK.
 * - Grafik traffic 1 jam dari sampel nyata (sampler latar 60 detik +
 *   setiap snapshot dashboard).
 * Semua angka dari perangkat/database asli; yang tidak terbaca = null.
 */
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const mikrotikService = require('./mikrotikService');
const apVoucherService = require('./apVoucherService');
const interfaceRoles = require('../utils/mikrotikInterfaceRoles');
const { mergeNocCacheFallback } = require('../utils/nocCacheFallback');
const { customerStatusGroup, customerPresenceState } =
  require('../utils/moneyStatus');

const OFFLINE_NOTIFY_MS = 5 * 60 * 1000;      // offline >5 menit baru notifikasi
const MASS_THRESHOLD = 5;                      // >=5 user offline bersamaan = massal
const MASS_WINDOW_MS = 10 * 60 * 1000;
const FLAP_WINDOW_MS = 24 * 60 * 60 * 1000;
const SAMPLE_INTERVAL_MS = 30 * 1000; // Imam 2026-12-25: data MikroTik diperbarui tiap 30 detik di server
const HISTORY_MS = 60 * 60 * 1000;             // grafik 1 jam
const PRUNE_MS = 48 * 60 * 60 * 1000;

let tablesReady = false;
// Baseline scan pertama sesudah start/restart: state diselaraskan
// diam-diam, tidak ada event offline/pulih/router massal dari kabar
// lama. Event PPPoE/router: Telegram + notifikasi aplikasi
// Admin/Teknisi, tidak pernah WhatsApp (WA internal hanya
// brute-force + briefing pagi 07.30).
let presenceBaselineDone = false;
let routerBaselineDone = false;
// Baseline PERSISTEN (audit 14): restart server bukan baseline baru.
// Baseline hanya scan pertama yang pernah ada (belum ada penanda di
// DB dan tabel presence/router masih kosong); insiden yang menyeberang
// restart tetap diumumkan, bukan ditandai ternotifikasi diam-diam.
function baselineAlreadyDone(key, table) {
  ensureTables();
  try {
    const row = db.prepare('SELECT value FROM tech_monitor_state WHERE key = ?').get(key);
    // Hanya penanda 'done' yang sah (audit 15). Tabel tidak kosong
    // TANPA penanda = baseline sebelumnya belum selesai (crash di
    // tengah), bukan bukti baseline beres: scan ini baseline ulang
    // diam-diam, penanda ditulis atomik bersama state.
    return Boolean(row && row.value === 'done');
  } catch (_) { return false; }
}
function markBaselineDone(key) {
  try {
    db.prepare(`INSERT OR IGNORE INTO tech_monitor_state (key, value, updated_ts)
      VALUES (?, 'done', ?)`).run(key, Date.now());
  } catch (_) {}
}
function ensureTables() {
  if (tablesReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS tech_monitor_presence (
      customer_id INTEGER PRIMARY KEY,
      username TEXT DEFAULT '',
      state TEXT NOT NULL DEFAULT 'unknown', -- online|offline|isolated|unknown
      since_ts INTEGER NOT NULL DEFAULT 0,
      last_seen_ts INTEGER NOT NULL DEFAULT 0,
      offline_since_ts INTEGER NOT NULL DEFAULT 0,
      notified_offline_ts INTEGER NOT NULL DEFAULT 0,
      router_key TEXT DEFAULT '',
      updated_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tech_monitor_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      from_state TEXT DEFAULT '',
      to_state TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tech_mon_trans_cust ON tech_monitor_transitions(customer_id, ts);
    CREATE TABLE IF NOT EXISTS tech_monitor_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL, -- user_offline|user_online|mass_offline|mass_online|router_down|router_up|pon_full|emergency_mass
      customer_id INTEGER,
      router_key TEXT DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      severity TEXT NOT NULL DEFAULT 'info', -- info|warning|critical
      is_mass INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tech_mon_events_ts ON tech_monitor_events(created_ts);
    CREATE TABLE IF NOT EXISTS tech_monitor_router_state (
      router_key TEXT PRIMARY KEY,
      name TEXT DEFAULT '',
      state TEXT NOT NULL DEFAULT 'unknown', -- up|down|unknown
      since_ts INTEGER NOT NULL DEFAULT 0,
      last_seen_ts INTEGER NOT NULL DEFAULT 0,
      notified_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tech_monitor_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tech_traffic_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      router_key TEXT NOT NULL,
      rx_bps REAL, tx_bps REAL,
      pppoe_rx_bps REAL, pppoe_tx_bps REAL,
      voucher_rx_bps REAL, voucher_tx_bps REAL
    );
    CREATE INDEX IF NOT EXISTS idx_tech_traffic_ts ON tech_traffic_samples(ts, router_key);
  `);
  tablesReady = true;
}

function num(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}
// Teks bersih untuk label/uptime: null/undefined/-/N/A = kosong.
// WAJIB di tingkat modul: fetchRouter memakainya untuk sesi PPPoE/
// hotspot. Dulu hanya didefinisikan di dalam fetchOlt sehingga
// pemetaan sesi melempar ReferenceError begitu ada >=1 sesi, sesi
// kosong, semua user tampil offline, trafik+sampel tidak pernah
// dihitung (CPU tetap terbaca karena dibaca sebelum sesi).
function cleanText(v) {
  const t = String(v ?? '').trim();
  return t && !['null', 'undefined', '-', 'N/A', 'NaN'].includes(t) ? t : '';
}
function boolVal(v) {
  if (v === true || v === 1) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms))
  ]);
}
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} hari ${h} jam`;
  if (h > 0) return `${h} jam ${m} menit`;
  if (m > 0) return `${m} menit`;
  return `${s} detik`;
}

// ─── Router list: semua MikroTik aktif, berapa pun jumlahnya ────────────────
function listRouters() {
  let rows = [];
  try {
    rows = db.prepare('SELECT id, name, host, description, is_active FROM routers ORDER BY id ASC').all() || [];
  } catch (_) { rows = []; }
  // Selaras voucherRouterGuard/NOC: 'true'/true/1/'1' aktif;
  // 0/'0'/false = memang dimatikan admin, tidak ditampilkan.
  const active = rows.filter(r => r.is_active === 1 || r.is_active === true
    || String(r.is_active).trim().toLowerCase() === '1'
    || String(r.is_active).trim().toLowerCase() === 'true');
  const list = active.map(r => ({
    key: String(r.id), id: r.id, name: r.name || `MikroTik ${r.id}`,
    host: r.host || '', description: r.description || ''
  }));
  // Peran resmi PPPoE/Voucher dari klasifikasi yang sama dengan
  // NOC/penjaga voucher (pengaturan eksplisit, nama, bukti DB),
  // bukan tebakan sesi sesaat. Router bernama generik tetap benar.
  try {
    const info = mikrotikService.voucherRouterInfo();
    const pppoeIds = new Set((info.pppoeRouters || []).map(r => String(r.id)));
    const voucherIds = new Set((info.voucherRouters || []).map(r => String(r.id)));
    for (const r of list) {
      const isP = pppoeIds.has(String(r.id));
      const isV = voucherIds.has(String(r.id));
      r.roleHint = isP && isV ? 'dual' : isP ? 'pppoe' : isV ? 'voucher' : null;
    }
  } catch (_) {}
  if (!list.length) {
    try {
      const s = getSettingsWithCache() || {};
      if (String(s.mikrotik_host || '').trim()) {
        list.push({ key: 'settings_json', id: 'settings_json', name: s.mikrotik_name || 'MikroTik PPPoE', host: String(s.mikrotik_host), description: '' });
      }
    } catch (_) {}
  }
  return list;
}
function routerRole(router, pppoeActive, hotspotActive) {
  const text = `${router.name} ${router.description}`.toLowerCase();
  const isVoucher = /voucher|hotspot/.test(text);
  const isPppoe = /pppoe|rumahan|pelanggan/.test(text);
  if (isVoucher && isPppoe) return 'dual';
  if (isVoucher) return 'voucher';
  if (isPppoe) return 'pppoe';
  if (hotspotActive > 0 && pppoeActive === 0) return 'voucher';
  if (pppoeActive > 0 && hotspotActive === 0) return 'pppoe';
  return 'campuran';
}

// ─── Traffic rate dari delta counter interface ───────────────────────────────
const ifacePrev = new Map(); // routerKey|iface -> {rx,tx,ts}
const uplinkEvidenceCache = new Map(); // routerKey -> {ts,data}
const wanNameCache = new Map(); // routerKey -> {name,source,ts}
function rateBps(routerKey, ifaceName, rxBytes, txBytes, now) {
  const k = `${routerKey}|${ifaceName}`;
  const prev = ifacePrev.get(k);
  if (!prev || rxBytes === null || txBytes === null || prev.rx === null || prev.tx === null) {
    ifacePrev.set(k, { rx: rxBytes, tx: txBytes, ts: now });
    return { rxBps: null, txBps: null, rateKnown: false };
  }
  const dt = (now - prev.ts) / 1000;
  // Poll terlalu rapat: JANGAN timpa prev, delta berikutnya tetap
  // terhitung dari sampel lama (dulu rate null "mengukur" berulang).
  if (dt < 1) return { rxBps: null, txBps: null, rateKnown: false, tooSoon: true };
  ifacePrev.set(k, { rx: rxBytes, tx: txBytes, ts: now });
  if (dt > 3600) return { rxBps: null, txBps: null, rateKnown: false };
  let drx = rxBytes - prev.rx, dtx = txBytes - prev.tx;
  if (drx < 0 || dtx < 0) return { rxBps: null, txBps: null, rateKnown: false }; // counter reset
  return { rxBps: Math.round(drx * 8 / dt), txBps: Math.round(dtx * 8 / dt), rateKnown: true };
}
function sumRates(list) {
  const rows = Array.isArray(list) ? list : [];
  const known = rows.filter(r => r && r.rateKnown);
  if (!known.length) {
    return { rxBps: null, txBps: null, rateKnown: false, complete: false, partial: rows.length > 0 };
  }
  return {
    rxBps: known.reduce((a, r) => a + (r.rxBps || 0), 0),
    txBps: known.reduce((a, r) => a + (r.txBps || 0), 0),
    rateKnown: known.length === rows.length,
    complete: known.length === rows.length,
    partial: known.length !== rows.length,
    knownCount: known.length,
    sourceCount: rows.length
  };
}
function clientDirection(rate) {
  // Interface sesi/hotspot: TX router = download ke klien,
  // RX router = upload dari klien. Samakan dengan NOC/web.
  if (!rate) return { rxBps: null, txBps: null, rateKnown: false, complete: false, partial: false };
  return {
    ...rate,
    rxBps: rate.txBps,
    txBps: rate.rxBps
  };
}

function parseHealth(rows) {
  const out = { temperatureC: null, voltageV: null, available: false };
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    // ROS6: {name:'temperature', value:'45'} ; ROS7: {temperature:'45', voltage:'24.1'}
    const name = String(row.name || '').toLowerCase();
    const value = row.value !== undefined ? row.value : null;
    const pick = (keys) => {
      for (const k of keys) if (row[k] !== undefined) return num(row[k]);
      return null;
    };
    if (name.includes('temp')) out.temperatureC = num(value);
    else if (name.includes('voltage')) out.voltageV = num(value);
    if (out.temperatureC === null) out.temperatureC = pick(['temperature', 'cpu-temperature', 'board-temperature']);
    if (out.voltageV === null) out.voltageV = pick(['voltage', 'psu-voltage']);
  }
  out.available = out.temperatureC !== null || out.voltageV !== null;
  return out;
}
function parseUps(rows) {
  if (!Array.isArray(rows) || !rows.length) {
    return { available: false, reason: 'UPS tidak terbaca dari MikroTik (belum ada UPS terhubung/terdaftar di RouterOS).' };
  }
  const r = rows[0] || {};
  return {
    available: true,
    name: r.name || 'UPS',
    online: r['on-line'] !== undefined ? boolVal(r['on-line']) : (r.online !== undefined ? boolVal(r.online) : null),
    batteryChargePercent: num(r['battery-charge'] !== undefined ? r['battery-charge'] : r.batteryCharge),
    loadPercent: num(r['load'] !== undefined ? r['load'] : r.load),
    runtimeLeft: r['runtime-left'] || r.runtimeLeft || null,
    batteryVoltageV: num(r['battery-voltage'] !== undefined ? r['battery-voltage'] : r.batteryVoltage),
    inputVoltageV: num(r['input-voltage'] !== undefined ? r['input-voltage'] : r.inputVoltage),
    outputVoltageV: num(r['output-voltage'] !== undefined ? r['output-voltage'] : r.outputVoltage)
  };
}

// ─── Ambil data satu router (satu koneksi, semua menu) ──────────────────────
async function fetchRouter(router, now) {
  const base = {
    key: router.key, id: router.id, name: router.name, host: router.host,
    connected: false, pppoeQueryOk: false, hotspotQueryOk: false, error: null, role: router.roleHint || 'campuran',
    identity: null, boardName: null, version: null, uptime: null,
    cpuLoadPercent: null, memoryUsedPercent: null, memoryTotalBytes: null, memoryFreeBytes: null,
    health: { temperatureC: null, voltageV: null, available: false },
    ups: { available: false, reason: 'UPS belum terbaca.' },
    // Belum terbaca = null, bukan 0 palsu (0 hanya bila query berhasil
    // dan memang tidak ada sesi).
    pppoeActive: null, hotspotActive: null, hotspotUsersOnline: null,
    pppoeSessions: [], hotspotSessions: [], pppSecrets: [], pppSecretsQueryOk: false,
    traffic: {
      wanInterface: null,
      wan: { rxBps: null, txBps: null, rateKnown: false },
      pppoe: { rxBps: null, txBps: null, rateKnown: false },
      voucher: { rxBps: null, txBps: null, rateKnown: false }
    }
  };
  let conn = null;
  try {
    conn = await withTimeout(mikrotikService.getConnection(router.id), 8000, `koneksi ${router.name}`);
    // Proplist: hanya kolom yang dipakai. Tanpa ini /interface +
    // /ppp/secret penuh (ratusan baris) membuat menu berikutnya
    // timeout berurutan -> sesi/trafik null padahal CPU terbaca.
    const PROPLISTS = {
      '/interface': 'name,type,running,disabled,comment,rx-byte,tx-byte',
      '/ppp/active': 'name,user,address,uptime,caller-id,service',
      '/ip/hotspot/active': 'user,name,address,mac-address,uptime',
      '/ip/hotspot': 'name,interface,disabled',
      '/ppp/secret': 'name,profile,service,disabled,comment,caller-id,remote-address,last-logged-out',
      '/ip/route': 'dst-address,gateway,active,distance,routing-table',
      '/ip/address': 'address,interface,disabled',
      '/ip/dhcp-client': 'interface,status,disabled',
      '/interface/pppoe-client': 'name,interface,running,disabled',
      '/ip/firewall/nat': 'chain,action,out-interface,disabled',
      '/interface/list/member': 'list,interface,disabled'
    };
    const menu = (path) => {
      const proplist = PROPLISTS[path];
      const req = (proplist && conn.api && typeof conn.api.send === 'function')
        ? conn.api.send([`${path}/print`, `=.proplist=${proplist}`])
        : conn.client.menu(path).get();
      return withTimeout(req, 8000, `${router.name} ${path}`).catch(() => null);
    };
    // Menu penting DULU (sesi + trafik), pelengkap belakangan.
    const identity = await menu('/system/identity');
    const resource = await menu('/system/resource');
    let ifaces = await menu('/interface');
    const pppActive = await menu('/ppp/active');
    const hsActive = await menu('/ip/hotspot/active');
    const hsServers = await menu('/ip/hotspot');
    const pppSecrets = await menu('/ppp/secret');
    const health = await menu('/system/health');
    const ups = await menu('/system/ups');
    // Bukti uplink (route/NAT/dhcp) jarang berubah: cache 10 menit,
    // tidak ditanya ulang tiap poll.
    const evKey = String(router.key);
    const evCached = uplinkEvidenceCache.get(evKey);
    let routes = null, ipAddresses = null, dhcpClients = null,
      pppoeClients = null, natRules = null, interfaceListMembers = null;
    if (evCached && now - evCached.ts < 10 * 60 * 1000) {
      ({ routes, ipAddresses, dhcpClients, pppoeClients, natRules, interfaceListMembers } = evCached.data);
    } else {
      routes = await menu('/ip/route');
      ipAddresses = await menu('/ip/address');
      dhcpClients = await menu('/ip/dhcp-client');
      pppoeClients = await menu('/interface/pppoe-client');
      natRules = await menu('/ip/firewall/nat');
      interfaceListMembers = await menu('/interface/list/member');
      if (routes || ipAddresses) {
        uplinkEvidenceCache.set(evKey, { ts: now, data: { routes, ipAddresses, dhcpClients, pppoeClients, natRules, interfaceListMembers } });
      }
    }
    base.connected = Boolean((Array.isArray(identity) && identity[0]) || (Array.isArray(resource) && resource[0]));
    base.pppoeQueryOk = Array.isArray(pppActive);
    base.hotspotQueryOk = Array.isArray(hsActive);
    base.pppSecretsQueryOk = Array.isArray(pppSecrets);
    base.pppSecrets = Array.isArray(pppSecrets) ? pppSecrets : [];
    if (Array.isArray(identity) && identity[0]) base.identity = identity[0].name || null;
    const res = Array.isArray(resource) && resource[0] ? resource[0] : null;
    if (res) {
      base.boardName = res['board-name'] || res.boardName || null;
      base.version = res.version || null;
      base.uptime = res.uptime || null;
      const _cpu = num(res['cpu-load'] !== undefined ? res['cpu-load'] : res.cpuLoad);
      base.cpuLoadPercent = (_cpu !== null && _cpu >= 0 && _cpu <= 100) ? _cpu : null;
      base.memoryTotalBytes = num(res['total-memory'] !== undefined ? res['total-memory'] : res.totalMemory);
      base.memoryFreeBytes = num(res['free-memory'] !== undefined ? res['free-memory'] : res.freeMemory);
      if (base.memoryTotalBytes > 0 && base.memoryFreeBytes !== null) {
        base.memoryUsedPercent = Math.round(((base.memoryTotalBytes - base.memoryFreeBytes) / base.memoryTotalBytes) * 1000) / 10;
      }
    }
    base.health = parseHealth(health);
    base.ups = parseUps(ups);
    base.pppoeSessions = (Array.isArray(pppActive) ? pppActive : []).map(s => ({
      username: String((s && (s.name || s.user)) || '').trim(),
      address: (s && s.address) || null, uptime: cleanText(s && s.uptime) || null,
      callerId: (s && (s['caller-id'] || s.callerId)) || null
    })).filter(s => s.username);
    base.hotspotSessions = (Array.isArray(hsActive) ? hsActive : []).map(s => ({
      username: String((s && (s.user || s.name)) || '').trim(),
      address: (s && s.address) || null, uptime: cleanText(s && s.uptime) || null,
      macAddress: (s && (s['mac-address'] || s.macAddress)) || null
    })).filter(s => s.username);
    base.pppoeActive = base.pppoeQueryOk ? base.pppoeSessions.length : null;
    base.hotspotActive = base.hotspotQueryOk ? base.hotspotSessions.length : null;
    base.hotspotUsersOnline = base.hotspotQueryOk
      ? new Set(base.hotspotSessions.map(x => x.username.toLowerCase())).size : null;
    base.role = router.roleHint || routerRole(router, base.pppoeActive || 0, base.hotspotActive || 0);

    // Traffic: WAN dari default route; PPPoE dari interface dinamis pppoe;
    // voucher dari interface server hotspot. Terpisah, tidak dicampur.
    let settings = {};
    try { settings = getSettingsWithCache() || {}; } catch (_) {}
    const buildByName = (rows) => {
      const map = new Map();
      for (const f of (Array.isArray(rows) ? rows : [])) {
        const name = String(f.name || '').trim();
        if (!name) continue;
        map.set(name.toLowerCase(), {
          name,
          rx: num(f['rx-byte'] !== undefined ? f['rx-byte'] : (f['rx-bytes'] !== undefined ? f['rx-bytes'] : f.rxByte)),
          tx: num(f['tx-byte'] !== undefined ? f['tx-byte'] : (f['tx-bytes'] !== undefined ? f['tx-bytes'] : f.txByte)),
          type: String(f.type || '').toLowerCase(),
          running: boolVal(f.running),
          comment: String(f.comment || ''),
          disabled: boolVal(f.disabled)
        });
      }
      return map;
    };
    const applyTraffic = (byName, at) => {
      const evidence = interfaceRoles.detectUplinkEvidence({
        routes, ipAddresses, dhcpClients, pppoeClients, natRules,
        interfaceListMembers,
        interfaces: [...byName.values()]
      });
      // Pilihan manual/bukti rute utama; tanpa keduanya fallback
      // pola upstream (nama ISP/WAN, lalu ether1/port fisik pertama)
      // berlabel wanSource agar traffic tetap terbaca, bukan --.
      const wanChoice = interfaceRoles.chooseUplinkWithSource(
        [...byName.values()], settings, router.id,
        evidence.definite ? evidence.name : null);
      const wanName = wanChoice.name;
      base.traffic.wanInterface = wanName;
      if (wanName) wanNameCache.set(String(router.key), { name: wanName, source: wanChoice.source, ts: Date.now() });
      base.traffic.wanSource = wanChoice.source;
      base.traffic.wanEvidence = evidence.definite ? evidence.reason : null;
      if (wanName && byName.has(wanName.toLowerCase())) {
        const f = byName.get(wanName.toLowerCase());
        base.traffic.wan = rateBps(router.key, f.name, f.rx, f.tx, at);
      } else {
        base.traffic.wan = { rxBps: null, txBps: null, rateKnown: false };
      }
      const pppoeIfaces = [...byName.values()].filter(f => /^<?pppoe-/i.test(f.name) || f.type === 'pppoe-in');
      base.traffic.pppoe = clientDirection(sumRates(pppoeIfaces.map(f => rateBps(router.key, f.name, f.rx, f.tx, at))));
      const hsIfaceNames = new Set((Array.isArray(hsServers) ? hsServers : [])
        .map(s => String(s.interface || '').trim().toLowerCase()).filter(Boolean));
      let voucherIfaces = [...byName.values()].filter(f =>
        hsIfaceNames.has(f.name.toLowerCase()) && f.name.toLowerCase() !== String(wanName || '').toLowerCase());
      const voucherBridges = voucherIfaces.filter(f => /bridge/i.test(f.type || f.name));
      if (voucherBridges.length && voucherBridges.length < voucherIfaces.length) {
        voucherIfaces = voucherBridges;
      }
      base.traffic.voucher = clientDirection(sumRates(voucherIfaces.map(f => rateBps(router.key, f.name, f.rx, f.tx, at))));
    };
    applyTraffic(buildByName(ifaces), now);
    const trafficUnknown = !base.traffic.wan.rateKnown ||
      (base.pppoeActive > 0 && !base.traffic.pppoe.rateKnown) ||
      (base.hotspotActive > 0 && !base.traffic.voucher.rateKnown);
    if (base.connected && trafficUnknown) {
      // Sampel pertama sesudah restart belum punya delta. Ambil sampel
      // kedua 1,1 detik kemudian agar dashboard menampilkan traffic real,
      // bukan 0 palsu atau menunggu sampler menit berikutnya.
      await new Promise(resolve => setTimeout(resolve, 1100));
      const second = await menu('/interface');
      if (Array.isArray(second) && second.length) {
        ifaces = second;
        applyTraffic(buildByName(ifaces), Date.now());
      }
    }
    // Sesi ada tetapi rate belum terbaca = sebagian/belum terbaca,
    // bukan traffic 0 yang lengkap.
    if (base.pppoeActive > 0 && !base.traffic.pppoe.rateKnown) base.traffic.pppoe.partial = true;
    if (base.hotspotActive > 0 && !base.traffic.voucher.rateKnown) base.traffic.voucher.partial = true;
    if (base.connected && !base.traffic.wan.rateKnown) base.traffic.wan.partial = true;
    return base;
  } catch (e) {
    base.error = String(e && e.message || e || 'tidak terjangkau');
    return base;
  } finally {
    if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
  }
}

// ─── Event + presence ────────────────────────────────────────────────────────
function notifyUserEvent(ev) {
  try {
    require('./adminNotifyService').notify({
      dedupeKey: 'monitor-user:' + ev.dedupeKey,
      telegramDedupeKey: 'tech-monitor:' + ev.dedupeKey,
      type: ev.type, severity: ev.severity || 'info',
      title: ev.title || '', body: ev.body || '',
      speech: ev.type === 'user_offline'
        ? 'Pelanggan PPPoE offline lebih dari lima menit.'
        : 'Pelanggan PPPoE pulih online kembali.',
      payload: { ...(ev.payload || {}), monitorDedupeKey: ev.dedupeKey },
      telegramText: [ev.title, ev.body].filter(Boolean).join('\n')
    });
  } catch (e) {
    logger.warn('[TechMonitor] antre Telegram+aplikasi gagal (tanpa fallback WA): ' + e.message);
  }
}
function insertEvent(ev, opts = {}) {
  ensureTables();
  if (!ev || !String(ev.dedupeKey || '').trim() || !String(ev.type || '').trim()) return false;
  let payloadJson = '{}';
  try { payloadJson = JSON.stringify(ev.payload || {}).slice(0, 20000); } catch (_) {}
  const info = db.prepare(`
    INSERT OR IGNORE INTO tech_monitor_events
      (dedupe_key, type, customer_id, router_key, title, body, severity, is_mass, payload_json, created_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(String(ev.dedupeKey).slice(0, 300), String(ev.type).slice(0, 80),
    Number.isSafeInteger(ev.customerId) && ev.customerId > 0 ? ev.customerId : null,
    String(ev.routerKey || '').slice(0, 120), String(ev.title || '').slice(0, 500),
    String(ev.body || '').slice(0, 4000), String(ev.severity || 'info').slice(0, 30),
    ev.isMass ? 1 : 0, payloadJson,
    Number.isSafeInteger(ev.ts) && ev.ts > 0 ? ev.ts : Date.now());
  const created = info.changes > 0;
  if (opts.notify !== false && (ev.type === 'user_offline' || ev.type === 'user_online')) {
    notifyUserEvent(ev);
  }
  return created;
}

// Presence + kelompok status satu definisi dashboard
// (utils/moneyStatus): aktif=online/offline, terisolir alias
// lengkap, ditangguhkan/paused presence 'isolated' (tanpa alert
// offline) tetapi hitungan terpisah dari suspended, status
// kosong/asing/nonaktif=unknown (dulu kosong ditebak aktif,
// aktif/terisolir/paused jatuh unknown, dan counts.isolated
// mencampur ditangguhkan sehingga != custStats.suspended web/APK
// dan != fallback NOC yang memakai billing.suspended).
function customerState(customer, onlineUsernames) {
  return customerPresenceState(customer, onlineUsernames);
}
function isPresenceIsolatedStatus(status) {
  const g = customerStatusGroup(status);
  return g === 'suspended' || g === 'deferred';
}
function statusGroupCounts(list) {
  const out = { active: 0, suspended: 0, deferred: 0, inactive: 0, other: 0 };
  for (const u of list || []) out[customerStatusGroup(u && u.status)]++;
  return out;
}

/**
 * Proses presence satu snapshot. Murni terhadap DB monitor (fixture bisa
 * memanggil langsung dengan now buatan). Mengembalikan event baru.
 * - Router semua mati => presence tidak diubah (tidak mengarang offline massal
 *   pelanggan; event router_down yang bicara).
 * - Offline event hanya sesudah >5 menit offline terus-menerus.
 * - >=MASS_THRESHOLD offline baru dalam jendela => satu event massal,
 *   event per-user pada jendela yang sama ditekan.
 */
function processPresence(customers, onlineUsernames, opts = {}) {
  ensureTables();
  const now = Number(opts.now) || Date.now();
  const anyRouterUp = opts.anyRouterUp !== false;
  const verifiedRouterIds = opts.verifiedRouterIds
    ? new Set([...opts.verifiedRouterIds].map(String)) : null;
  const allRoutersVerified = opts.allRoutersVerified !== undefined
    ? Boolean(opts.allRoutersVerified) : verifiedRouterIds === null;
  const created = [];
  if (!anyRouterUp) return created;
  const isBaselineScan = !presenceBaselineDone &&
    !baselineAlreadyDone('presence_baseline', 'tech_monitor_presence');
  // Username PPPoE duplikat = ambigu: satu sesi tidak membuktikan
  // pelanggan yang mana yang online. Keadaan tidak ditebak.
  const usernameCounts = new Map();
  for (const c of customers) {
    const u = String(c.pppoe_username || '').trim().toLowerCase();
    if (u) usernameCounts.set(u, (usernameCounts.get(u) || 0) + 1);
  }
  const ambiguousUsernames = new Set(
    [...usernameCounts.entries()].filter(([, n]) => n > 1).map(([u]) => u));
  const customerVerified = (customer, onlineUsernames) => {
    const uname = String(customer.pppoe_username || '').trim().toLowerCase();
    if (uname && onlineUsernames.has(uname)) return true;
    if (customer.router_id !== null && customer.router_id !== undefined && customer.router_id !== '') {
      return verifiedRouterIds ? verifiedRouterIds.has(String(customer.router_id)) : anyRouterUp;
    }
    return allRoutersVerified;
  };

  const rows = db.prepare('SELECT * FROM tech_monitor_presence').all();
  const prevById = new Map(rows.map(r => [r.customer_id, r]));
  const newlyOffline = [];
  const recovered = [];

  const upsert = db.prepare(`
    INSERT INTO tech_monitor_presence
      (customer_id, username, state, since_ts, last_seen_ts, offline_since_ts, notified_offline_ts, router_key, updated_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(customer_id) DO UPDATE SET
      username=excluded.username, state=excluded.state, since_ts=excluded.since_ts,
      last_seen_ts=excluded.last_seen_ts, offline_since_ts=excluded.offline_since_ts,
      notified_offline_ts=excluded.notified_offline_ts, router_key=excluded.router_key,
      updated_ts=excluded.updated_ts
  `);
  const addTransition = db.prepare(
    'INSERT INTO tech_monitor_transitions (customer_id, from_state, to_state, ts) VALUES (?, ?, ?, ?)');

  const tx = db.transaction(() => {
    for (const c of customers) {
      const prev = prevById.get(c.id);
      if (!customerVerified(c, onlineUsernames)) {
        // Router penugasan gagal dibaca: status pelanggan belum
        // terverifikasi. Presence lama dipertahankan, tidak diubah
        // menjadi offline dan tidak memicu notifikasi palsu.
        continue;
      }
      const uname = String(c.pppoe_username || '').trim();
      if (ambiguousUsernames.has(uname.toLowerCase()) &&
          !isPresenceIsolatedStatus(c.status)) {
        // Ambigu: presence lama dipertahankan apa adanya (timer
        // offline/notified tidak direset), tidak ada event tebakan.
        continue;
      }
      const state = customerState(c, onlineUsernames);
      if (!prev) {
        // Baseline pertama: catat tanpa event (bukan perubahan nyata).
        upsert.run(c.id, uname, state, now, state === 'online' ? now : 0,
          state === 'offline' ? now : 0, 0, '', now);
        continue;
      }
      const changed = prev.state !== state;
      if (changed) addTransition.run(c.id, prev.state, state, now);
      let offlineSince = prev.offline_since_ts || 0;
      let notified = prev.notified_offline_ts || 0;
      let lastSeen = prev.last_seen_ts || 0;
      if (state === 'online') {
        lastSeen = now;
        if (!isBaselineScan && prev.state === 'offline' && notified) recovered.push({ customer: c, offlineSince, notified });
        offlineSince = 0; notified = 0;
      } else if (state === 'offline') {
        if (prev.state !== 'offline' || !offlineSince) offlineSince = now;
        if (isBaselineScan && now - offlineSince >= OFFLINE_NOTIFY_MS) {
          notified = notified || now; // diketahui sejak baseline, bukan kabar baru
        } else if (!notified && now - offlineSince >= OFFLINE_NOTIFY_MS) newlyOffline.push({ customer: c, offlineSince });
      } else {
        offlineSince = 0; notified = 0;
      }
      upsert.run(c.id, uname, state, changed ? now : (prev.since_ts || now), lastSeen,
        offlineSince, notified, '', now);
    }
  // Event + notified + penanda baseline SATU transaksi dengan
  // presence (audit 15): crash di tengah tidak menghilangkan
  // event pulih/offline dan tidak menandai baseline setengah jadi.

  // Massal: banyak offline baru bersamaan => satu notifikasi.
  const recentMass = db.prepare(
    "SELECT COUNT(*) AS c FROM tech_monitor_events WHERE type='mass_offline' AND created_ts >= ?"
  ).get(now - MASS_WINDOW_MS).c;
  if (newlyOffline.length >= MASS_THRESHOLD) {
    const names = newlyOffline.slice(0, 10).map(x => x.customer.name).join(', ');
    // Dedupe per DAFTAR insiden (audit 14): insiden massal kedua
    // dalam jendela yang sama dengan daftar berbeda bukan duplikat.
    const incidentKey = require('crypto').createHash('sha256')
      .update(newlyOffline.map(x => `${x.customer.id}:${x.offlineSince}`).sort().join('|'))
      .digest('hex').slice(0, 16);
    const ev = {
      dedupeKey: `mass_offline:${incidentKey}`,
      type: 'mass_offline', isMass: true, severity: 'critical', ts: now,
      title: `🚨 Gangguan massal: ${newlyOffline.length} user offline`,
      body: `${newlyOffline.length} pelanggan offline lebih dari 5 menit bersamaan: ${names}${newlyOffline.length > 10 ? ', …' : ''}`,
      payload: { count: newlyOffline.length, customerIds: newlyOffline.map(x => x.customer.id) }
    };
    const inserted = insertEvent(ev, { notify: false });
    if (inserted) created.push(ev);
    // notified HANYA sesudah event massal terbukti tercatat (baru
    // dibuat atau duplikat daftar yang sama persis).
    const mark = db.prepare('UPDATE tech_monitor_presence SET notified_offline_ts = ? WHERE customer_id = ?');
    for (const x of newlyOffline) mark.run(now, x.customer.id);
  } else if (!recentMass) {
    for (const x of newlyOffline) {
      const dur = fmtDuration(now - x.offlineSince);
      const ev = {
        dedupeKey: `user_offline:${x.customer.id}:${x.offlineSince}`,
        type: 'user_offline', customerId: x.customer.id, severity: 'warning', ts: now,
        title: `🔴 ${x.customer.name} offline`,
        body: `Pelanggan ${x.customer.name} (${x.customer.pppoe_username || '-'}) offline ${dur || ''}. Area: ${x.customer.area || '-'}.`,
        payload: { customerId: x.customer.id, name: x.customer.name, area: x.customer.area || null, offlineSince: x.offlineSince }
      };
      if (insertEvent(ev, { notify: false })) created.push(ev);
      db.prepare('UPDATE tech_monitor_presence SET notified_offline_ts = ? WHERE customer_id = ?').run(now, x.customer.id);
    }
  } else {
    // Dalam jendela massal tetapi BUKAN bagian daftar event massal
    // itu: jangan ditandai ternotifikasi (insidennya belum
    // diumumkan). Scan berikutnya membentuk eventnya sendiri
    // (massal bila cukup banyak, per-user sesudah jendela lewat).
  }

  if (recovered.length >= MASS_THRESHOLD) {
    const incidentKey = require('crypto').createHash('sha256')
      .update(recovered.map(x => `${x.customer.id}:${x.offlineSince}`).sort().join('|'))
      .digest('hex').slice(0, 16);
    const ev = {
      dedupeKey: `mass_online:${incidentKey}`,
      type: 'mass_online', isMass: true, severity: 'info', ts: now,
      title: `🟢 ${recovered.length} user pulih online`,
      body: `${recovered.length} pelanggan yang sempat offline kini online kembali.`,
      payload: { count: recovered.length, customerIds: recovered.map(x => x.customer.id) }
    };
    if (insertEvent(ev, { notify: false })) created.push(ev);
  } else {
    for (const x of recovered) {
      const dur = x.offlineSince ? fmtDuration(now - x.offlineSince) : null;
      const ev = {
        dedupeKey: `user_online:${x.customer.id}:${x.offlineSince}`,
        type: 'user_online', customerId: x.customer.id, severity: 'info', ts: now,
        title: `🟢 ${x.customer.name} online kembali`,
        body: `Pelanggan ${x.customer.name} pulih online${dur ? ` sesudah offline ${dur}` : ''}.`,
        payload: { customerId: x.customer.id, name: x.customer.name, offlineSince: x.offlineSince }
      };
      if (insertEvent(ev, { notify: false })) created.push(ev);
    }
  }
  markBaselineDone('presence_baseline');
  });
  tx();
  presenceBaselineDone = true;
  // Notify sesudah commit; scanner adminNotify (wm_monitor) adalah
  // pemulihan bila proses mati sebelum baris ini (dedupe sama).
  for (const ev of created) {
    if (ev.type === 'user_offline' || ev.type === 'user_online') notifyUserEvent(ev);
  }
  return created;
}

// Kandidat transisi router PERSISTEN (audit 15): restart tidak
// menghilangkan scan pertama down/up dan firstAt tetap sama
// sehingga dedupe event tidak dobel.
function loadRouterCandidate(key) {
  try {
    const row = db.prepare('SELECT value FROM tech_monitor_state WHERE key = ?')
      .get('router_candidate:' + key);
    if (!row) return null;
    const c = JSON.parse(row.value);
    if (!c || (c.state !== 'up' && c.state !== 'down') ||
        !Number.isSafeInteger(c.firstAt) || !Number.isSafeInteger(c.lastAt) ||
        !Number.isSafeInteger(c.scans)) return null;
    return c;
  } catch (_) { return null; }
}
function saveRouterCandidate(key, candidate) {
  db.prepare(`INSERT INTO tech_monitor_state (key, value, updated_ts) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_ts=excluded.updated_ts`)
    .run('router_candidate:' + key, JSON.stringify(candidate), Date.now());
}
function deleteRouterCandidate(key) {
  db.prepare('DELETE FROM tech_monitor_state WHERE key = ?').run('router_candidate:' + key);
}
function processRouterStates(routers, now) {
  ensureTables();
  const created = [];
  const isBaselineScan = !routerBaselineDone &&
    !baselineAlreadyDone('router_baseline', 'tech_monitor_router_state');
  const rows = db.prepare('SELECT * FROM tech_monitor_router_state').all();
  const prevByKey = new Map(rows.map(r => [r.router_key, r]));
  // State + kandidat + event + penanda baseline satu transaksi.
  const tx = db.transaction(() => {
  for (const r of routers) {
    const observed = r.connected ? 'up' : 'down';
    const prev = prevByKey.get(r.key);
    if (isBaselineScan) {
      // Scan pertama sesudah restart: catat keadaan apa adanya
      // (up maupun down) tanpa event mati/pulih dari kabar lama.
      deleteRouterCandidate(r.key);
      if (prev) {
        db.prepare(`UPDATE tech_monitor_router_state SET name=?, state=?, since_ts=?, last_seen_ts=?, notified_ts=?
          WHERE router_key=?`).run(r.name, observed,
          prev.state === observed ? (prev.since_ts || now) : now,
          r.connected ? now : (prev.last_seen_ts || 0), now, r.key);
      } else {
        db.prepare(`INSERT INTO tech_monitor_router_state (router_key, name, state, since_ts, last_seen_ts, notified_ts)
          VALUES (?, ?, ?, ?, ?, ?)`).run(r.key, r.name, observed, now, r.connected ? now : 0, now);
      }
      continue;
    }
    if (!prev) {
      // Baseline pertama tidak langsung alarm, termasuk bila down.
      db.prepare(`INSERT INTO tech_monitor_router_state (router_key, name, state, since_ts, last_seen_ts, notified_ts)
        VALUES (?, ?, ?, ?, ?, 0)`).run(
        r.key, r.name, observed === 'up' ? 'up' : 'unknown', now, r.connected ? now : 0);
      if (observed === 'down') {
        saveRouterCandidate(r.key, { state: 'down', firstAt: now, lastAt: now, scans: 1 });
      }
      continue;
    }
    if (prev.state === observed) {
      deleteRouterCandidate(r.key);
      if (r.connected) {
        db.prepare('UPDATE tech_monitor_router_state SET name=?, last_seen_ts=? WHERE router_key=?')
          .run(r.name, now, r.key);
      }
      continue;
    }
    // Satu scan gagal/pulih belum cukup: wajib 2 scan berjarak >=60 detik
    // agar flapping sesaat tidak menjadi notifikasi spam.
    let candidate = loadRouterCandidate(r.key);
    if (!candidate || candidate.state !== observed || now - candidate.lastAt > 10 * 60 * 1000) {
      candidate = { state: observed, firstAt: now, lastAt: now, scans: 1 };
    } else {
      candidate.scans += 1;
      candidate.lastAt = now;
    }
    saveRouterCandidate(r.key, candidate);
    if (candidate.scans < 2 || now - candidate.firstAt < 60 * 1000) continue;
    // Kandidat dihapus SESUDAH event+state di bawah, masih dalam
    // transaksi yang sama: crash tidak membuat kandidat baru
    // ber-firstAt beda yang mengulang event.

    if (observed === 'down') {
      const ev = {
        dedupeKey: `router_down:${r.key}:${candidate.firstAt}`, type: 'router_down', routerKey: r.key,
        severity: 'critical', isMass: true, ts: now,
        title: `🚨 MikroTik ${r.name} mati/tidak terjangkau terverifikasi`,
        body: `Router ${r.name} tidak merespons pada scan berulang.`,
        payload: { routerKey: r.key, name: r.name, verified: true }
      };
      if (insertEvent(ev, { notify: false })) created.push(ev);
    } else if (prev.state === 'down') {
      const dur = prev.since_ts ? fmtDuration(now - prev.since_ts) : null;
      const ev = {
        dedupeKey: `router_up:${r.key}:${prev.since_ts}`, type: 'router_up', routerKey: r.key,
        severity: 'info', isMass: true, ts: now,
        title: `🟢 MikroTik ${r.name} pulih terverifikasi`,
        body: `Router ${r.name} kembali terhubung pada scan berulang${dur ? ` sesudah mati ${dur}` : ''}.`,
        payload: { routerKey: r.key, name: r.name, verified: true }
      };
      if (insertEvent(ev, { notify: false })) created.push(ev);
    }
    db.prepare(`UPDATE tech_monitor_router_state SET name=?, state=?, since_ts=?, last_seen_ts=?, notified_ts=?
      WHERE router_key=?`).run(
      r.name, observed, candidate.firstAt, r.connected ? now : (prev.last_seen_ts || 0), now, r.key);
    deleteRouterCandidate(r.key);
  }
  markBaselineDone('router_baseline');
  });
  tx();
  routerBaselineDone = true;
  return created;
}

// ─── OLT / PON ───────────────────────────────────────────────────────────────
// Kondisi modem/ONT dari ONU OLT: lemah -27<RX<=-25, kritis RX<=-27
// (ambang sama NOC/oltService). RX tidak terbaca = rxUnknown, bukan
// dianggap bagus. Murni terhadap input agar fixture bisa menguji.
function classifyModem(onus) {
  const rows = Array.isArray(onus) ? onus : [];
  const out = {
    total: rows.length, online: 0, offline: 0,
    weak: 0, critical: 0, weakOrCritical: 0, rxUnknown: 0,
    weakThresholdDbm: -25, criticalThresholdDbm: -27,
    weakList: [], criticalList: [], offlineList: []
  };
  for (const o of rows) {
    if (!o) continue;
    const rx = (o.rxDbm === null || o.rxDbm === undefined || !Number.isFinite(Number(o.rxDbm)))
      ? null : Number(o.rxDbm);
    if (o.online) out.online++; else { out.offline++; out.offlineList.push(o); }
    if (rx === null) { out.rxUnknown++; continue; }
    if (rx <= -27) { out.critical++; out.weakOrCritical++; out.criticalList.push(o); }
    else if (rx <= -25) { out.weak++; out.weakOrCritical++; out.weakList.push(o); }
  }
  const byRx = (a, b) => Number(a.rxDbm) - Number(b.rxDbm);
  out.weakList.sort(byRx); out.criticalList.sort(byRx);
  out.weakList = out.weakList.slice(0, 20);
  out.criticalList = out.criticalList.slice(0, 20);
  out.offlineList = out.offlineList.slice(0, 20);
  return out;
}
let oltCache = { ts: 0, data: null };
let oltInFlight = null;
async function fetchOltCached(now) {
  // Segar <60 detik: pakai cache. Basi: kembalikan cache lama dan
  // segarkan di latar (snapshot trafik/sesi tidak menunggu SNMP).
  // Umur cache SELALU disebut (fetchedAt/ageMs/stale), tidak pernah
  // tampil seolah data sekarang (audit 14).
  if (oltCache.data && now - oltCache.ts < 30000) {
    return { ...oltCache.data, fetchedAt: oltCache.ts,
      ageMs: Math.max(0, now - oltCache.ts), stale: false };
  }
  if (!oltInFlight) {
    oltInFlight = fetchOlt(Date.now()).then(d => {
      if (d && d.available !== false) oltCache = { ts: Date.now(), data: d };
      else if (!oltCache.data) oltCache = { ts: Date.now(), data: d };
      return oltCache.data;
    }).catch(() => oltCache.data).finally(() => { oltInFlight = null; });
  }
  if (oltCache.data) return { ...oltCache.data, stale: true,
    fetchedAt: oltCache.ts, ageMs: Math.max(0, now - oltCache.ts) };
  const fresh = await oltInFlight;
  return fresh ? { ...fresh, fetchedAt: oltCache.ts,
    ageMs: Math.max(0, Date.now() - oltCache.ts), stale: false } : fresh;
}
async function fetchOlt(now) {
  let oltService;
  try { oltService = require('./oltService'); } catch (_) { return { available: false, reason: 'Layanan OLT tidak tersedia.' }; }
  let stats = null;
  try {
    stats = await withTimeout(oltService.getAllOltsStats(true), 25000, 'OLT');
  } catch (e) {
    return { available: false, reason: `OLT belum terbaca: ${e.message}` };
  }
  if (!stats || stats.error && !(stats.olts_summary || []).length) {
    return { available: false, reason: (stats && stats.error) || 'Tidak ada OLT aktif.' };
  }
  const onus = Array.isArray(stats.onus) ? stats.onus : [];
  const rxOf = (o) => {
    const v = o.rx_dbm !== undefined && o.rx_dbm !== null ? Number(o.rx_dbm)
      : parseFloat(o.rxPower || o.rx || '');
    return Number.isFinite(v) && v < 0 && v > -60 ? v : null;
  };
  const mappedOnus = onus.map(o => {
    const secret = cleanText(o.secret || o.pppoe_username || o.name);
    const customerName = cleanText(o.customer_name);
    const apLocation = cleanText(o.ap_location);
    const displayLabel = customerName && secret ? `${customerName} • ${secret}`
      : apLocation && secret ? `AP ${apLocation} • ${secret}`
      : secret ? `AP Voucher • ${secret}` : 'Belum cocok akun PPPoE';
    return {
      name: displayLabel, displayLabel,
      customerId: o.customer_id || null, customerName: customerName || null,
      secret: secret || null, apLocation: apLocation || null,
      oltName: cleanText(o.olt_name) || null, ponPort: o.pon_port !== undefined ? o.pon_port : null,
      rxDbm: rxOf(o), online: Boolean(o.online)
    };
  });
  const weakest = mappedOnus.filter(o => o.rxDbm !== null)
    .sort((a, b) => a.rxDbm - b.rxDbm).slice(0, 10);
  const modem = classifyModem(mappedOnus);

  // Kapasitas PON: hitung ONU per (OLT, PON). Kapasitas asumsi EPON 64 /
  // GPON 128 diberi label; tipe tidak diketahui => kapasitas null jujur.
  const summaryById = new Map((stats.olts_summary || []).map(s => [String(s.id), s]));
  const ponMap = new Map();
  for (const o of onus) {
    const pon = o.pon_port;
    if (pon === null || pon === undefined || pon === '') continue;
    const k = `${o.olt_id || ''}|${pon}`;
    if (!ponMap.has(k)) {
      const sum = summaryById.get(String(o.olt_id || ''));
      const ponType = String((sum && (sum.pon_type || sum.detected_pon_type)) || '').toLowerCase();
      const capacity = ponType.includes('gpon') ? 128 : ponType.includes('epon') ? 64 : null;
      ponMap.set(k, {
        oltId: o.olt_id || null, oltName: o.olt_name || (sum && sum.name) || null,
        ponPort: pon, ponType: ponType || null, onuCount: 0, online: 0,
        offline: 0, weak: 0, critical: 0,
        capacity, capacityAssumed: capacity !== null
      });
    }
    const p = ponMap.get(k);
    p.onuCount++;
    if (o.online) p.online++; else p.offline++;
    const rx = rxOf(o);
    if (rx !== null && rx <= -27) p.critical++;
    else if (rx !== null && rx <= -25) p.weak++;
  }
  // Prediksi penuh: laju penambahan pelanggan per OLT/PON 30 hari dari
  // install_date/created_at pelanggan yang terpetakan olt_id+pon_port.
  const growth = new Map();
  try {
    const rows = db.prepare(`
      SELECT olt_id, pon_port, COUNT(*) AS c FROM customers
      WHERE olt_id IS NOT NULL AND pon_port IS NOT NULL AND pon_port != ''
        AND date(COALESCE(install_date, created_at)) >= date('now', '-30 day')
      GROUP BY olt_id, pon_port`).all();
    for (const r of rows) growth.set(`${r.olt_id}|${r.pon_port}`, r.c);
  } catch (_) {}
  const pons = [...ponMap.values()].map(p => {
    const added30 = growth.get(`${p.oltId}|${p.ponPort}`) || 0;
    const free = p.capacity !== null ? Math.max(0, p.capacity - p.onuCount) : null;
    const usedPercent = p.capacity ? Math.round(p.onuCount / p.capacity * 1000) / 10 : null;
    let prediction = null;
    if (free !== null && added30 > 0) {
      const days = Math.round(free / (added30 / 30));
      prediction = { addedLast30Days: added30, estimatedDaysToFull: days,
        estimatedFullDate: new Date(now + days * 86400000).toISOString().slice(0, 10) };
    } else if (free !== null) {
      prediction = { addedLast30Days: added30, estimatedDaysToFull: null,
        note: 'Prediksi belum ada data penambahan.' };
    }
    return { ...p, freePorts: free, usedPercent, full: free === 0, nearFull: usedPercent !== null && usedPercent >= 85, prediction };
  }).sort((a, b) => String(a.oltName || '').localeCompare(String(b.oltName || '')) || (Number(a.ponPort) || 999) - (Number(b.ponPort) || 999));

  // Event PON penuh/hampir penuh (sekali per hari per PON).
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(now)); // tanggal WIB
  for (const p of pons) {
    if (p.full || p.nearFull) {
      insertEvent({
        dedupeKey: `pon_full:${p.oltId}:${p.ponPort}:${day}`, type: 'pon_full',
        severity: p.full ? 'critical' : 'warning', isMass: false, ts: now,
        title: p.full ? `🚨 PON ${p.ponPort} ${p.oltName || ''} penuh` : `⚠️ PON ${p.ponPort} ${p.oltName || ''} hampir penuh`,
        body: `PON ${p.ponPort} terisi ${p.onuCount}/${p.capacity} ONU (${p.usedPercent}%).`,
        payload: { oltId: p.oltId, ponPort: p.ponPort, onuCount: p.onuCount, capacity: p.capacity }
      });
    }
  }

  return {
    available: true,
    total: stats.onus_total || 0, online: stats.onus_online || 0,
    offline: stats.onus_offline || 0, weak: stats.onus_weak ?? null,
    temp: cleanText(stats.temp) || null, cpu: cleanText(stats.cpu) || null, ram: cleanText(stats.ram) || null,
    uptime: cleanText(stats.uptime) || null,
    olts: (stats.olts_summary || []).map(s => ({
      id: s.id, name: s.name, brand: s.brand, status: s.status,
      total: s.onus_total, online: s.onus_online, offline: s.onus_offline, weak: s.onus_weak,
      temp: cleanText(s.temp) || null, cpu: cleanText(s.cpu) || null, ram: cleanText(s.ram) || null, uptime: cleanText(s.uptime) || null,
      error: s.error || null
    })),
    weakestRx: weakest,
    modem,
    pons
  };
}

/**
 * Hotspot/voucher hanya dari MikroTik Voucher. Dulu hotspotVerified
 * cukup dari router mana pun: query hotspot MikroTik PPPoE yang
 * berhasil kosong membuat voucherActive/voucherUsersOnline tampil 0
 * terverifikasi padahal MikroTik Voucher-nya gagal dibaca. Sekarang
 * router Voucher belum teridentifikasi atau satu saja gagal query
 * hotspot = null + partial berlabel, bukan 0 dan bukan jumlah
 * sebagian dari router Voucher lain yang kebetulan terbaca.
 */
function summarizeVoucherHotspot(routers, voucherRouterIds) {
  const ids = new Set((voucherRouterIds || []).map(String));
  const voucherRouters = (Array.isArray(routers) ? routers : [])
    .filter(r => ids.has(String(r.id)));
  const hotspotVerified = voucherRouters.length > 0
    && voucherRouters.every(r => r.hotspotQueryOk);
  return {
    voucherRouterIds: [...ids],
    voucherRouters,
    hotspotVerified,
    partial: !hotspotVerified,
    partialLabel: hotspotVerified ? null
      : 'user voucher MikroTik Voucher belum terbaca',
    voucherActive: hotspotVerified
      ? voucherRouters.reduce((a, r) => a + (r.hotspotActive || 0), 0)
      : null,
    voucherUsersOnline: hotspotVerified
      ? new Set(voucherRouters.flatMap(r => (r.hotspotSessions || [])
          .map(x => String(x.username || '').toLowerCase())
          .filter(Boolean))).size
      : null
  };
}

function readTrafficHistory(now = Date.now()) {
  ensureTables();
  try {
    return db.prepare(`
      SELECT ts, router_key, rx_bps, tx_bps, pppoe_rx_bps, pppoe_tx_bps, voucher_rx_bps, voucher_tx_bps
      FROM tech_traffic_samples WHERE ts >= ? ORDER BY ts ASC LIMIT 2000`).all(now - HISTORY_MS)
      .map(r => ({ ts: r.ts, routerKey: r.router_key, rxBps: r.rx_bps, txBps: r.tx_bps,
        pppoeRxBps: r.pppoe_rx_bps, pppoeTxBps: r.pppoe_tx_bps,
        voucherRxBps: r.voucher_rx_bps, voucherTxBps: r.voucher_tx_bps }));
  } catch (_) { return []; }
}
let lastTrafficSampleAt = 0;
function storeTrafficSamples(now, routers, totalWan, totalPppoe, totalVoucher, minGapMs = 0) {
  // Sampel nyata tersimpan walau total masih sebagian (satu router
  // uplinknya belum teridentifikasi): dulu syarat rateKnown penuh
  // membuat grafik tidak pernah nyala. Nilai null tetap tidak
  // disimpan sebagai 0.
  if (minGapMs && now - lastTrafficSampleAt < minGapMs) return false;
  ensureTables();
  let stored = false;
  try {
    const ins = db.prepare(`INSERT INTO tech_traffic_samples
      (ts, router_key, rx_bps, tx_bps, pppoe_rx_bps, pppoe_tx_bps, voucher_rx_bps, voucher_tx_bps)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of routers || []) {
      if (r.connected && r.traffic && r.traffic.wan
        && r.traffic.wan.rxBps !== null && r.traffic.wan.rxBps !== undefined
        && r.traffic.wan.txBps !== null && r.traffic.wan.txBps !== undefined) {
        ins.run(now, r.key, r.traffic.wan.rxBps, r.traffic.wan.txBps,
          r.traffic.pppoe.rxBps, r.traffic.pppoe.txBps,
          r.traffic.voucher.rxBps, r.traffic.voucher.txBps);
        stored = true;
      }
    }
    if (totalWan && totalWan.rxBps !== null && totalWan.rxBps !== undefined
      && totalWan.txBps !== null && totalWan.txBps !== undefined) {
      ins.run(now, 'total', totalWan.rxBps, totalWan.txBps,
        totalPppoe && totalPppoe.rxBps, totalPppoe && totalPppoe.txBps,
        totalVoucher && totalVoucher.rxBps, totalVoucher && totalVoucher.txBps);
      stored = true;
    }
    if (stored) {
      lastTrafficSampleAt = now;
      db.prepare('DELETE FROM tech_traffic_samples WHERE ts < ?').run(now - PRUNE_MS);
    }
  } catch (_) {}
  return stored;
}

// ─── Snapshot dashboard ──────────────────────────────────────────────────────
let snapshotCache = { ts: 0, data: null };
let snapshotInFlight = null;

async function collectSnapshot(now = Date.now(), opts = {}) {
  ensureTables();
  const routersCfg = listRouters();
  const routers = await Promise.all(routersCfg.map(r => fetchRouter(r, now)));
  const anyUp = routers.some(r => r.connected);

  const onlineUsernames = new Set();
  const sessionByUser = new Map();
  for (const r of routers) {
    for (const s of r.pppoeSessions) {
      const u = s.username.toLowerCase();
      onlineUsernames.add(u);
      if (!sessionByUser.has(u)) sessionByUser.set(u, { ...s, routerKey: r.key, routerName: r.name });
    }
  }

  let customers = [];
  try {
    customers = db.prepare(`
      SELECT c.id, c.name, c.phone, c.address, c.area, c.status, c.pppoe_username,
             c.router_id, c.olt_id, c.odp_id, c.pon_port, c.lat, c.lng,
             odp.name AS odp_name, odp.lat AS odp_lat, odp.lng AS odp_lng
      FROM customers c LEFT JOIN odps odp ON odp.id = c.odp_id
      ORDER BY c.name ASC`).all() || [];
  } catch (_) { customers = []; }

  const verifiedRouterIds = new Set(
    routers.filter(r => r.pppoeQueryOk).map(r => String(r.id)));
  const allRoutersVerified = routers.length > 0 &&
    routers.every(r => r.pppoeQueryOk);
  const events = [
    ...processRouterStates(routers, now),
    ...processPresence(customers, onlineUsernames, {
      now, anyRouterUp: anyUp, verifiedRouterIds, allRoutersVerified
    })
  ];

  const presenceRows = db.prepare('SELECT * FROM tech_monitor_presence').all();
  const presenceById = new Map(presenceRows.map(r => [r.customer_id, r]));
  const dupUsernames = new Set();
  {
    const seenU = new Map();
    for (const c of customers) {
      const u = String(c.pppoe_username || '').trim().toLowerCase();
      if (u) seenU.set(u, (seenU.get(u) || 0) + 1);
    }
    for (const [u, n] of seenU) if (n > 1) dupUsernames.add(u);
  }
  const users = customers.map(c => {
    const uname = String(c.pppoe_username || '').trim().toLowerCase();
    const verified = Boolean(uname && onlineUsernames.has(uname)) ||
      (c.router_id !== null && c.router_id !== undefined && c.router_id !== ''
        ? verifiedRouterIds.has(String(c.router_id)) : allRoutersVerified);
    const ambiguous = dupUsernames.has(uname) &&
      !isPresenceIsolatedStatus(c.status);
    const state = ambiguous ? 'unknown'
      : verified ? customerState(c, onlineUsernames)
      : (presenceById.get(c.id) ? presenceById.get(c.id).state : 'unknown');
    const p = presenceById.get(c.id);
    const sess = sessionByUser.get(String(c.pppoe_username || '').trim().toLowerCase());
    return {
      id: c.id, name: c.name, phone: c.phone || null, address: c.address || null,
      area: c.area || null, status: c.status, pppoeUsername: c.pppoe_username || null,
      routerId: c.router_id || null, oltId: c.olt_id || null, odpId: c.odp_id || null,
      odpName: c.odp_name || null, ponPort: c.pon_port || null,
      lat: num(c.lat), lng: num(c.lng), odpLat: num(c.odp_lat), odpLng: num(c.odp_lng),
      statusGroup: customerStatusGroup(c.status),
      state,
      sinceTs: p ? p.since_ts : null,
      offlineSinceTs: state === 'offline' && p ? (p.offline_since_ts || null) : null,
      offlineDuration: state === 'offline' && p && p.offline_since_ts ? fmtDuration(now - p.offline_since_ts) : null,
      lastSeenTs: p ? (p.last_seen_ts || null) : null,
      session: sess ? { address: sess.address, uptime: sess.uptime, routerName: sess.routerName } : null
    };
  });
  // Query PPPoE tidak ada yang berhasil = belum terbaca (null),
  // bukan 0 online / semua offline dari presence basi. Hotspot
  // hanya terverifikasi dari MikroTik Voucher (lihat
  // summarizeVoucherHotspot), bukan dari hotspot kosong PPPoE.
  const pppoeVerified = routers.some(r => r.pppoeQueryOk);
  let voucherRouterIds = [];
  try {
    voucherRouterIds = (mikrotikService.voucherRouterInfo().voucherRouters || [])
      .map(r => r.id);
  } catch (_) { voucherRouterIds = []; }
  const hotspot = summarizeVoucherHotspot(routers, voucherRouterIds);
  const hotspotVerified = hotspot.hotspotVerified;
  const counts = {
    total: users.length,
    online: pppoeVerified ? users.filter(u => u.state === 'online').length : null,
    offline: pppoeVerified ? users.filter(u => u.state === 'offline').length : null,
    // isolated = kelompok suspended dashboard (sama custStats),
    // deferred terpisah; state presence keduanya 'isolated'.
    isolated: users.filter(u => u.statusGroup === 'suspended').length,
    deferred: users.filter(u => u.statusGroup === 'deferred').length,
    unknown: users.filter(u => u.state === 'unknown').length,
    pppoeActive: pppoeVerified
      ? routers.filter(r => r.pppoeQueryOk).reduce((a, r) => a + (r.pppoeActive || 0), 0) : null,
    voucherActive: hotspot.voucherActive,
    hotspotVerified,
    hotspotPartial: hotspot.partial,
    hotspotPartialLabel: hotspot.partialLabel,
    voucherPartial: hotspot.partial,
    voucherPartialLabel: hotspot.partialLabel,
    voucherRouterIds: hotspot.voucherRouterIds,
    available: pppoeVerified || hotspotVerified,
    partial: !(routers.length > 0
      && routers.every(r => r.pppoeQueryOk) && hotspotVerified),
    source: 'techMonitoring',
    snapshotTs: now,
    ageMs: 0
  };
  // AP Voucher: secret PPPoE tidak diinput Billing. Ambil router dengan
  // secret terbaca terbanyak (MikroTik PPPoE), nominal penjualan dibuang
  // untuk APK teknisi; admin web melihat nominal di menu AP Voucher.
  let apVoucher = { available: false, total: null, enabled: null, online: null, offline: null, disabled: null, items: [] };
  const apRouter = routers.filter(r => r.pppSecretsQueryOk && r.pppoeQueryOk)
    .sort((a, b) => b.pppSecrets.length - a.pppSecrets.length)[0];
  if (apRouter) {
    apVoucher = apVoucherService.stripSales(apVoucherService.summarizeFromNoc({
      routerKey: apRouter.id, routerName: apRouter.name,
      secrets: apRouter.pppSecrets,
      active: apRouter.pppoeSessions.map(x => ({ name: x.username, address: x.address, uptime: x.uptime, 'caller-id': x.callerId, service: 'pppoe' })),
      interfaces: [], customers, now, available: true,
      processPresence: true, dispatch: true
    }));
  }
  counts.billingCustomers = {
    total: counts.total, ...statusGroupCounts(customers),
    isolated: counts.isolated, online: counts.online, offline: counts.offline
  };
  counts.apVoucher = apVoucherService.publicSummary(apVoucher);
  counts.voucherUsersOnline = hotspot.voucherUsersOnline;
  counts.pppoeSecrets = apVoucher.available ? {
    total: apVoucher.secretTotal, enabled: apVoucher.secretEnabled,
    online: apVoucher.secretOnline, offline: apVoucher.secretOffline,
    disabled: apVoucher.disabledSecretTotal,
    billingSecretTotal: apVoucher.billingSecretTotal,
    billingSecretOnline: apVoucher.billingSecretOnline
  } : { total: null, enabled: null, online: null, offline: null, disabled: null };
  const offlineLongest = users.filter(u => u.state === 'offline')
    .sort((a, b) => (a.offlineSinceTs || now) - (b.offlineSinceTs || now)).slice(0, 20);

  // Sering putus-nyambung: transisi 24 jam.
  let flapping = [];
  try {
    flapping = db.prepare(`
      SELECT customer_id, COUNT(*) AS transitions FROM tech_monitor_transitions
      WHERE ts >= ? AND to_state IN ('online','offline')
      GROUP BY customer_id HAVING transitions >= 4 ORDER BY transitions DESC LIMIT 20
    `).all(now - FLAP_WINDOW_MS).map(r => {
      const u = users.find(x => x.id === r.customer_id);
      return { customerId: r.customer_id, name: u ? u.name : `Pelanggan ${r.customer_id}`,
        area: u ? u.area : null, state: u ? u.state : 'unknown', transitions24h: r.transitions };
    });
  } catch (_) {}

  // Peta gangguan per area/ODP.
  const areaMap = new Map(), odpMap = new Map();
  for (const u of users) {
    const ak = u.area || 'Tanpa Area';
    if (!areaMap.has(ak)) areaMap.set(ak, { area: ak, total: 0, online: 0, offline: 0, isolated: 0, deferred: 0, lat: null, lng: null });
    const a = areaMap.get(ak);
    a.total++;
    if (u.state === 'online' || u.state === 'offline') a[u.state]++;
    if (u.statusGroup === 'suspended') a.isolated++;
    if (u.statusGroup === 'deferred') a.deferred++;
    if (a.lat === null && u.lat !== null && u.lng !== null) { a.lat = u.lat; a.lng = u.lng; }
    if (u.odpId) {
      if (!odpMap.has(u.odpId)) odpMap.set(u.odpId, { odpId: u.odpId, name: u.odpName || `ODP ${u.odpId}`,
        total: 0, online: 0, offline: 0, isolated: 0, deferred: 0, lat: u.odpLat, lng: u.odpLng });
      const o = odpMap.get(u.odpId);
      o.total++;
      if (u.state === 'online' || u.state === 'offline') o[u.state]++;
      if (u.statusGroup === 'suspended') o.isolated++;
      if (u.statusGroup === 'deferred') o.deferred++;
    }
  }
  const outageMap = {
    areas: [...areaMap.values()].sort((a, b) => b.offline - a.offline),
    odps: [...odpMap.values()].sort((a, b) => b.offline - a.offline)
  };

  // Ringkasan per-router: SEMUA router tampil dengan peran, sesi
  // user online, pelanggan tagihan online/offline/isolir di router
  // itu, secret/AP, dan user voucher. Angka belum terbaca = null.
  const roleLabelOf = (role) => role === 'pppoe' ? 'PPPoE'
    : role === 'voucher' ? 'Voucher'
    : role === 'dual' ? 'PPPoE + Voucher' : 'Campuran';
  for (const r of routers) {
    r.roleLabel = roleLabelOf(r.role);
    const mine = users.filter(u => String(u.routerId ?? '') === String(r.id));
    r.billing = {
      total: mine.length,
      online: r.pppoeQueryOk ? mine.filter(u => u.state === 'online').length : null,
      offline: r.pppoeQueryOk ? mine.filter(u => u.state === 'offline').length : null,
      isolated: mine.filter(u => u.statusGroup === 'suspended').length,
      deferred: mine.filter(u => u.statusGroup === 'deferred').length,
      unknown: mine.filter(u => u.state === 'unknown').length
    };
    r.sessions = {
      pppoeOnline: r.pppoeActive,
      hotspotOnline: r.hotspotActive,
      hotspotUsersOnline: r.hotspotUsersOnline ?? null
    };
    if (r.pppSecretsQueryOk) {
      const sessionNames = new Set((r.pppoeSessions || []).map(x => x.username.toLowerCase()));
      const secrets = (r.pppSecrets || []).filter(x => cleanText(x && x.name));
      const enabled = secrets.filter(x => !boolVal(x.disabled));
      r.secrets = {
        total: secrets.length, enabled: enabled.length,
        disabled: secrets.length - enabled.length,
        online: r.pppoeQueryOk
          ? enabled.filter(x => sessionNames.has(cleanText(x.name).toLowerCase())).length : null,
        offline: r.pppoeQueryOk
          ? enabled.filter(x => !sessionNames.has(cleanText(x.name).toLowerCase())).length : null
      };
    } else {
      r.secrets = { total: null, enabled: null, disabled: null, online: null, offline: null };
    }
    r.apVoucher = (apRouter && String(apRouter.id) === String(r.id) && apVoucher.available)
      ? apVoucherService.publicSummary(apVoucher) : null;
  }
  const unassigned = users.filter(u => u.routerId === null || u.routerId === undefined || u.routerId === '');
  counts.unassignedBilling = {
    total: unassigned.length,
    online: unassigned.filter(u => u.state === 'online').length,
    offline: unassigned.filter(u => u.state === 'offline').length,
    isolated: unassigned.filter(u => u.statusGroup === 'suspended').length,
    deferred: unassigned.filter(u => u.statusGroup === 'deferred').length
  };

  // Traffic total + simpan sampel grafik.
  const connectedRouters = routers.filter(r => r.connected);
  const totalWan = sumRates(connectedRouters.map(r => r.traffic.wan));
  if (connectedRouters.length !== routers.length || connectedRouters.some(r => !r.traffic.wanInterface)) {
    totalWan.complete = false;
    totalWan.partial = true;
    totalWan.rateKnown = false;
  }
  totalWan.uplinkInterfaces = connectedRouters
    .map(r => r.traffic.wanInterface ? `${r.name}: ${r.traffic.wanInterface}` : `${r.name}: Jalur Internet belum teridentifikasi — pilih di Pengaturan → MikroTik`);
  const totalPppoe = sumRates(connectedRouters.map(r => r.traffic.pppoe));
  const totalVoucher = sumRates(connectedRouters.map(r => r.traffic.voucher));
  if (!connectedRouters.length) {
    for (const t of [totalWan, totalPppoe, totalVoucher]) {
      t.rxBps = null; t.txBps = null; t.rateKnown = false; t.complete = false; t.partial = true;
    }
  }
  apVoucher.source = apVoucher.available ? 'techMonitoring' : null;
  apVoucher.snapshotTs = apVoucher.available ? now : null;
  apVoucher.ageMs = apVoucher.available ? 0 : null;
  storeTrafficSamples(now, routers, totalWan, totalPppoe, totalVoucher);
  try { db.prepare('DELETE FROM tech_monitor_transitions WHERE ts < ?').run(now - 7 * 86400000); } catch (_) {}
  const trafficHistory = readTrafficHistory(now);

  const olt = opts.skipOlt
    ? (oltCache.data
      ? { ...oltCache.data, stale: true, skipped: true,
          fetchedAt: oltCache.ts, ageMs: Math.max(0, now - oltCache.ts) }
      : { available: false, skipped: true, fetchedAt: null, ageMs: null,
          reason: 'OLT dilewati pada sampel latar dan belum ada cache.' })
    : await fetchOltCached(now);

  const data = {
    serverTime: now,
    routersConfigured: routersCfg.length,
    anyRouterUp: anyUp,
    counts,
    routers: routers.map(({ pppoeSessions, hotspotSessions, pppSecrets, ...r }) => r),
    apVoucher,
    trafficTotal: { wan: totalWan, combined: totalWan, pppoe: totalPppoe, voucher: totalVoucher, complete: Boolean(totalWan.complete), partial: Boolean(totalWan.partial) },
    trafficHistory,
    users,
    offlineLongest,
    flapping,
    outageMap,
    olt,
    modem: (olt && olt.modem) || null,
    newEvents: events.length
  };
  snapshotCache = { ts: now, data };
  return data;
}

const SNAPSHOT_TTL_MS = 30000;
const SNAPSHOT_FORCE_MIN_INTERVAL_MS = 5000;
async function getSnapshot(opts = {}) {
  const now = Date.now();
  // Baca dalam TTL 30 detik = snapshot sampler yang sama; Refresh
  // paksa beruntun <5 detik memakai snapshot terakhir (label umur
  // jujur), bukan query MikroTik baru tiap klik. Build bersamaan
  // tetap satu (snapshotInFlight di bawah).
  if (snapshotCache.data && now - snapshotCache.ts <
      (opts.force ? SNAPSHOT_FORCE_MIN_INTERVAL_MS : SNAPSHOT_TTL_MS)) {
    const ageMs = Math.max(0, now - snapshotCache.ts);
    return { ...snapshotCache.data, snapshotAgeMs: ageMs,
      counts: { ...snapshotCache.data.counts, ageMs },
      apVoucher: snapshotCache.data.apVoucher
        ? { ...snapshotCache.data.apVoucher, ageMs } : snapshotCache.data.apVoucher };
  }
  if (snapshotInFlight) return snapshotInFlight;
  snapshotInFlight = collectSnapshot(now, opts).finally(() => { snapshotInFlight = null; });
  return snapshotInFlight;
}

/**
 * Laporan darurat gangguan massal dari tombol teknisi: SATU event kritis
 * untuk semua APK teknisi/admin (is_mass=1 menembus jam tenang), bukan
 * satu notifikasi per tiket pelanggan. Dedupe per grup darurat.
 */
function notifyEmergencyMass({ groupId, title, message, area, cause, created, targetCustomers, techName, latitude, longitude }) {
  if (!groupId) return false;
  const body = [
    cause ? `Penyebab: ${cause}` : null,
    area ? `Area: ${area}` : null,
    message || null,
    `Tiket darurat dibuat: ${created || 0} dari ${targetCustomers || 0} pelanggan sasaran`,
    techName ? `Dilaporkan: ${techName}` : null,
    (latitude !== null && latitude !== undefined && longitude !== null && longitude !== undefined)
      ? `GPS pelapor: ${latitude}, ${longitude}` : null
  ].filter(Boolean).join('\n');
  return insertEvent({
    dedupeKey: `emergency_mass:${groupId}`,
    type: 'emergency_mass',
    title: `🚨 ${title || 'Darurat gangguan massal'}`,
    body,
    severity: 'critical',
    isMass: true,
    payload: {
      groupId, area: area || '', cause: cause || '',
      count: Number(created) || 0, targetCustomers: Number(targetCustomers) || 0,
      name: area || cause || 'gangguan massal'
    },
    ts: Date.now()
  });
}

function listEvents(afterId = 0, limit = 100, opts = {}) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  // Baseline APK (audit putaran 12): cek kritis TERBARU, bukan
  // event tertua. order='latest' mengambil ekor terbaru lalu
  // mengembalikan urutan naik; pagination normal tidak berubah.
  if (opts && (opts.order === 'latest' || opts.latest === true)) {
    const rows = db.prepare(
      'SELECT * FROM tech_monitor_events ORDER BY id DESC LIMIT ?'
    ).all(lim).reverse();
    return rows.map(r => ({
      id: r.id, type: r.type, dedupeKey: r.dedupe_key,
      customerId: r.customer_id, routerKey: r.router_key,
      title: r.title, body: r.body, severity: r.severity, isMass: Boolean(r.is_mass),
      payload: (() => { try { return JSON.parse(r.payload_json || '{}'); } catch (_) { return {}; } })(),
      createdTs: r.created_ts
    }));
  }
  const rows = db.prepare(
    'SELECT * FROM tech_monitor_events WHERE id > ? ORDER BY id ASC LIMIT ?'
  ).all(Number(afterId) || 0, lim);
  return rows.map(r => ({
    id: r.id, type: r.type, dedupeKey: r.dedupe_key,
    customerId: r.customer_id, routerKey: r.router_key,
    title: r.title, body: r.body, severity: r.severity, isMass: Boolean(r.is_mass),
    payload: (() => { try { return JSON.parse(r.payload_json || '{}'); } catch (_) { return {}; } })(),
    createdTs: r.created_ts
  }));
}
function listEventHistory(limit = 100, beforeId = 0) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  // Audit 19 #6: paginasi riwayat mundur (beforeId) agar
  // baseline kritis APK memindai sampai umur segar habis,
  // bukan berhenti di 200 baris terbaru.
  const before = Number.isSafeInteger(Number(beforeId)) && Number(beforeId) > 0
    ? Number(beforeId) : 0;
  const rows = before > 0
    ? db.prepare('SELECT * FROM tech_monitor_events WHERE id < ? ORDER BY id DESC LIMIT ?').all(before, lim)
    : db.prepare('SELECT * FROM tech_monitor_events ORDER BY id DESC LIMIT ?').all(lim);
  return rows.map(r => ({
    id: r.id, type: r.type, dedupeKey: r.dedupe_key,
    customerId: r.customer_id, routerKey: r.router_key,
    title: r.title, body: r.body, severity: r.severity, isMass: Boolean(r.is_mass),
    payload: (() => { try { return JSON.parse(r.payload_json || '{}'); } catch (_) { return {}; } })(),
    createdTs: r.created_ts
  }));
}
function latestEventId() {
  ensureTables();
  const r = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM tech_monitor_events').get();
  return r ? r.id : 0;
}

// Sampler latar: presence/traffic tetap jalan walau APK tertutup,
// supaya offline >5 menit dan grafik 1 jam nyata.
let samplerStarted = false;
function start() {
  if (samplerStarted) return;
  samplerStarted = true;
  const tick = async () => {
    try {
      if (!listRouters().length) return;
      await getSnapshot({ force: true, skipOlt: true });
    } catch (e) {
      try { logger.warn(`[TechMonitor] sampler: ${e.message}`); } catch (_) {}
    }
  };
  const first = setTimeout(tick, 20000);
  if (first.unref) first.unref();
  const timer = setInterval(tick, SAMPLE_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

// Trafik ringan untuk poll APK 3-5 detik: hanya /interface proplist
// + server hotspot per router, paralel antar-router. Tanpa OLT,
// tanpa secret, tanpa presence.
async function fetchRouterTraffic(router, now) {
  const out = { key: router.key, id: router.id, name: router.name, role: router.roleHint || 'campuran', connected: false,
    traffic: { wanInterface: null, wan: { rxBps: null, txBps: null, rateKnown: false },
      pppoe: { rxBps: null, txBps: null, rateKnown: false },
      voucher: { rxBps: null, txBps: null, rateKnown: false } } };
  let conn = null;
  try {
    conn = await withTimeout(mikrotikService.getConnection(router.id), 5000, `koneksi ${router.name}`);
    const send = (path, proplist) => withTimeout(
      conn.api.send([`${path}/print`, `=.proplist=${proplist}`]), 5000, path).catch(() => null);
    const ifaces = await send('/interface', 'name,type,running,disabled,comment,rx-byte,tx-byte');
    if (!Array.isArray(ifaces)) return out;
    out.connected = true;
    const hsServers = await send('/ip/hotspot', 'name,interface,disabled');
    const at = Date.now();
    const byName = new Map();
    for (const f of ifaces) {
      const name = String(f.name || '').trim();
      if (!name) continue;
      byName.set(name.toLowerCase(), { name,
        rx: num(f['rx-byte'] !== undefined ? f['rx-byte'] : f.rxByte),
        tx: num(f['tx-byte'] !== undefined ? f['tx-byte'] : f.txByte),
        type: String(f.type || '').toLowerCase() });
    }
    let settings = {};
    try { settings = getSettingsWithCache() || {}; } catch (_) {}
    const cachedWan = wanNameCache.get(String(router.key));
    const wanChoice = interfaceRoles.chooseUplinkWithSource(
      [...byName.values()], settings, router.id,
      cachedWan && Date.now() - cachedWan.ts < 10 * 60 * 1000 ? cachedWan.name : null);
    // Cache WAN lama hanya boleh hidup bila ia sendiri LAN1/ether1;
    // cache interface distribusi tidak mengalahkan kunci ether1.
    const wanName = wanChoice.name ||
      (cachedWan && interfaceRoles.isLan1Interface({ name: cachedWan.name })
        ? cachedWan.name : null);
    out.traffic.wanInterface = wanName;
    out.traffic.wanSource = wanChoice.source;
    if (wanName && byName.has(wanName.toLowerCase())) {
      const f = byName.get(wanName.toLowerCase());
      out.traffic.wan = rateBps(router.key, f.name, f.rx, f.tx, at);
    }
    const pppoeIfaces = [...byName.values()].filter(f => /^<?pppoe-/i.test(f.name) || f.type === 'pppoe-in');
    out.traffic.pppoe = clientDirection(sumRates(pppoeIfaces.map(f => rateBps(router.key, f.name, f.rx, f.tx, at))));
    const hsNames = new Set((Array.isArray(hsServers) ? hsServers : [])
      .map(x => String(x.interface || '').trim().toLowerCase()).filter(Boolean));
    let voucherIfaces = [...byName.values()].filter(f =>
      hsNames.has(f.name.toLowerCase()) && f.name.toLowerCase() !== String(wanName || '').toLowerCase());
    const bridges = voucherIfaces.filter(f => /bridge/i.test(f.type || f.name));
    if (bridges.length && bridges.length < voucherIfaces.length) voucherIfaces = bridges;
    out.traffic.voucher = clientDirection(sumRates(voucherIfaces.map(f => rateBps(router.key, f.name, f.rx, f.tx, at))));
    return out;
  } catch (_) { return out; }
  finally { if (conn && conn.api) { try { conn.api.close(); } catch (_) {} } }
}
async function getTrafficSnapshot() {
  const now = Date.now();
  const routers = await Promise.all(listRouters().map(r => fetchRouterTraffic(r, now)));
  const connected = routers.filter(r => r.connected);
  const totalWan = sumRates(connected.map(r => r.traffic.wan));
  const totalPppoe = sumRates(connected.map(r => r.traffic.pppoe));
  const totalVoucher = sumRates(connected.map(r => r.traffic.voucher));
  if (!connected.length) for (const t of [totalWan, totalPppoe, totalVoucher]) {
    t.rxBps = null; t.txBps = null; t.rateKnown = false; t.complete = false; t.partial = true;
  }
  // Poll trafik ringan APK (4 detik) ikut mengisi sampel grafik
  // nyata, dibatasi 20 detik sekali agar DB tidak dibanjiri.
  storeTrafficSamples(now, routers, totalWan, totalPppoe, totalVoucher, 20000);
  return { serverTime: now, routers,
    trafficTotal: { wan: totalWan, combined: totalWan, pppoe: totalPppoe, voucher: totalVoucher,
      complete: Boolean(totalWan.complete), partial: Boolean(totalWan.partial) },
    trafficHistory: readTrafficHistory(now) };
}


/**
 * Saring snapshot Pemantauan ke wilayah teknisi (sama peta):
 * teknisi berwilayah hanya melihat pelanggan/angka wilayahnya,
 * teknisi tanpa wilayah melihat semua. Angka pelanggan dihitung
 * ulang dari daftar tersaring; traffic/router global tetap
 * (infrastruktur bersama), hitungan secret global yang tidak
 * bisa diturunkan per wilayah menjadi null lewat recount AP.
 */
function filterSnapshotForAreas(snapshot, areas) {
  const data = snapshot || {};
  const norm = (v) => String(v || '').trim().toLowerCase()
    .replace(/[\s_\-.\/\\–—()\[\]:;]+/g, ' ').trim();
  const wanted = new Set((areas || []).map(norm).filter(Boolean));
  if (!wanted.size) {
    return { ...data, areaScope: { restricted: false, areas: [] } };
  }
  const users = (data.users || []).filter(u => u && wanted.has(norm(u.area)));
  const userIds = new Set(users.map(u => Number(u.id)));
  const counts = { ...(data.counts || {}) };
  counts.total = users.length;
  counts.online = data.counts && data.counts.online === null
    ? null : users.filter(u => u.state === 'online').length;
  counts.offline = data.counts && data.counts.offline === null
    ? null : users.filter(u => u.state === 'offline').length;
  counts.isolated = users.filter(u => u.statusGroup === 'suspended').length;
  counts.deferred = users.filter(u => u.statusGroup === 'deferred').length;
  counts.unknown = users.filter(u => u.state === 'unknown').length;
  counts.pppoeActive = counts.online;
  counts.billingCustomers = {
    total: users.length,
    isolated: counts.isolated, deferred: counts.deferred,
    online: counts.online, offline: counts.offline,
    unknown: counts.unknown
  };
  counts.unassignedBilling = {
    total: users.filter(u => u.routerId === null || u.routerId === undefined || u.routerId === '').length,
    online: users.filter(u => (u.routerId === null || u.routerId === undefined || u.routerId === '') && u.state === 'online').length,
    offline: users.filter(u => (u.routerId === null || u.routerId === undefined || u.routerId === '') && u.state === 'offline').length,
    isolated: users.filter(u => (u.routerId === null || u.routerId === undefined || u.routerId === '') && u.statusGroup === 'suspended').length,
    deferred: users.filter(u => (u.routerId === null || u.routerId === undefined || u.routerId === '') && u.statusGroup === 'deferred').length
  };
  const areaMap = new Map(); const odpMap = new Map();
  for (const u of users) {
    const ak = u.area || 'Tanpa Area';
    if (!areaMap.has(ak)) areaMap.set(ak, { area: ak, total: 0, online: 0, offline: 0, isolated: 0, deferred: 0, lat: null, lng: null });
    const a = areaMap.get(ak);
    a.total++;
    if (u.state === 'online' || u.state === 'offline') a[u.state]++;
    if (u.statusGroup === 'suspended') a.isolated++;
    if (u.statusGroup === 'deferred') a.deferred++;
    if (a.lat === null && u.lat !== null && u.lat !== undefined &&
        u.lng !== null && u.lng !== undefined) { a.lat = u.lat; a.lng = u.lng; }
    if (u.odpId) {
      if (!odpMap.has(u.odpId)) odpMap.set(u.odpId, { odpId: u.odpId, name: u.odpName || `ODP ${u.odpId}`, total: 0, online: 0, offline: 0, isolated: 0, deferred: 0, lat: u.odpLat ?? null, lng: u.odpLng ?? null });
      const o = odpMap.get(u.odpId);
      o.total++;
      if (u.state === 'online' || u.state === 'offline') o[u.state]++;
      if (u.statusGroup === 'suspended') o.isolated++;
      if (u.statusGroup === 'deferred') o.deferred++;
    }
  }
  let apVoucher = data.apVoucher;
  if (apVoucher && Array.isArray(apVoucher.items)) {
    const odpInArea = new Set(users.map(u => Number(u.odpId)).filter(Boolean));
    const items = apVoucher.items.filter(item => item &&
      (wanted.has(norm(item.area)) ||
       odpInArea.has(Number(item.odpId ?? item.odp_id))));
    try {
      apVoucher = require('../utils/techMapPrivacy')
        .recountTechApSummary(apVoucher, items);
    } catch (_) { apVoucher = { ...apVoucher, items, total: items.length }; }
    counts.apVoucher = apVoucherService.publicSummary
      ? apVoucherService.publicSummary(apVoucher) : counts.apVoucher;
    counts.pppoeSecrets = { total: null, enabled: null, online: null,
      offline: null, disabled: null };
  }
  const routers = (data.routers || []).map(r => {
    const mine = users.filter(u => String(u.routerId ?? '') === String(r.id));
    return { ...r, billing: {
      total: mine.length,
      online: r.pppoeQueryOk ? mine.filter(u => u.state === 'online').length : null,
      offline: r.pppoeQueryOk ? mine.filter(u => u.state === 'offline').length : null,
      isolated: mine.filter(u => u.statusGroup === 'suspended').length,
      deferred: mine.filter(u => u.statusGroup === 'deferred').length,
      unknown: mine.filter(u => u.state === 'unknown').length
    } };
  });
  return {
    ...data, counts, users, routers, apVoucher,
    offlineLongest: (data.offlineLongest || [])
      .filter(u => u && userIds.has(Number(u.id))),
    flapping: (data.flapping || [])
      .filter(f => f && userIds.has(Number(f.customerId))),
    outageMap: {
      areas: [...areaMap.values()].sort((a, b) => b.offline - a.offline),
      odps: [...odpMap.values()].sort((a, b) => b.offline - a.offline)
    },
    areaScope: { restricted: true, areas: [...wanted] }
  };
}

/**
 * Umur inform ACS untuk payload modem: inform basi (>15 menit)
 * diberi label data lama WALAUPUN sesi PPPoE aktif (modem bisa
 * online di MikroTik tetapi ACS belum inform lagi, RX/SSID
 * yang tampil adalah data inform terakhir).
 */
const ACS_INFORM_STALE_MS = 15 * 60 * 1000;
function acsInformAge(lastInform, nowMs = Date.now(), pppoeActive = null) {
  const raw = lastInform === null || lastInform === undefined
    ? '' : String(lastInform).trim();
  if (!raw || raw === '-') {
    return { lastInform: null, ageSeconds: null, ageLabel: null,
      stale: null, label: 'Umur inform ACS belum terbaca' };
  }
  let ms = null;
  if (/^\d{10,13}$/.test(raw)) {
    ms = Number(raw); if (ms < 1e12) ms *= 1000;
  } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
    ms = Date.parse(raw.replace(' ', 'T') + '+07:00');
  } else {
    ms = Date.parse(raw);
  }
  if (!Number.isFinite(ms)) {
    return { lastInform: raw, ageSeconds: null, ageLabel: null,
      stale: null, label: 'Umur inform ACS belum terbaca' };
  }
  const ageMs = Math.max(0, nowMs - ms);
  const ageSeconds = Math.round(ageMs / 1000);
  const stale = ageMs > ACS_INFORM_STALE_MS;
  const ageLabel = ageSeconds < 60 ? `${ageSeconds} detik`
    : ageSeconds < 3600 ? `${Math.round(ageSeconds / 60)} menit`
    : `${Math.floor(ageSeconds / 3600)} jam ${Math.round((ageSeconds % 3600) / 60)} menit`;
  return {
    lastInform: raw, ageSeconds, ageLabel, stale,
    label: stale
      ? `Data ACS lama: inform terakhir ${ageLabel} lalu${pppoeActive ? ' (sesi PPPoE tetap aktif)' : ''}`
      : `Inform ACS ${ageLabel} lalu`
  };
}

module.exports = {
  getSnapshot, filterSnapshotForAreas, acsInformAge, ACS_INFORM_STALE_MS, getTrafficSnapshot, mergeNocCacheFallback, listEvents, listEventHistory, latestEventId, start, notifyEmergencyMass,
  SAMPLE_INTERVAL_MS, SNAPSHOT_TTL_MS, SNAPSHOT_FORCE_MIN_INTERVAL_MS,
  listLatestEvents: (limit = 1) => listEvents(0, limit, { order: 'latest' }),
  _internals: {
    ensureTables, processPresence, processRouterStates, insertEvent,
    customerState, parseHealth, parseUps, rateBps, sumRates, fmtDuration,
    summarizeVoucherHotspot, cleanText, classifyModem, listRouters, fetchRouter,
    readTrafficHistory, storeTrafficSamples,
    loadRouterCandidate, saveRouterCandidate, deleteRouterCandidate, mergeNocCacheFallback,
    resetBaselines: () => { presenceBaselineDone = false; routerBaselineDone = false;
      try { ensureTables();
        db.prepare("DELETE FROM tech_monitor_state WHERE key IN ('presence_baseline','router_baseline') OR key LIKE 'router_candidate:%'").run();
      } catch (_) {} },
    baselineAlreadyDone,
    OFFLINE_NOTIFY_MS, MASS_THRESHOLD
  }
};
