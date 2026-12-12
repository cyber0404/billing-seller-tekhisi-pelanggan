'use strict';

/**
 * Service: NOC Wallboard & Monitoring Telemetry
 * Provides high-performance, cached, real-time aggregated data for NOC display screens.
 *
 * Topologi dua MikroTik (GobesNet):
 *  - MikroTik PPPoE  : sesi/secret PPPoE + traffic PPPoE + WAN utama.
 *  - MikroTik Voucher: user/sesi hotspot (voucher) + traffic voucher.
 * Keduanya TIDAK PERNAH dicampur. Bila MikroTik Voucher belum
 * terkonfigurasi / tidak terjangkau, angka hotspot dijawab null
 * (tampil "-- / belum terhubung"), bukan angka hotspot dari
 * MikroTik PPPoE (akar masalah tampilan "Hotspot Vouchers 0/1").
 *
 * Peran router ditentukan dari konfigurasi yang sudah ada di upstream
 * (tabel `routers` + settings), urutan bukti:
 *  1. settings eksplisit: noc_pppoe_router_id / noc_voucher_router_id
 *     (juga menerima voucher_router_id / mikrotik_voucher_router_id).
 *  2. Nama/deskripsi router mengandung kata PPPoE / Voucher / Hotspot.
 *  3. Bukti pemakaian di database billing: voucher_batches / vouchers /
 *     voucher_packages / pelanggan hotspot -> Voucher; pelanggan PPPoE
 *     -> PPPoE.
 *  4. Tepat dua router aktif dan satu sudah jelas PPPoE -> satunya Voucher.
 * Tanpa bukti apa pun, Voucher dianggap belum terkonfigurasi.
 */

const os = require('os');
const axios = require('axios');
const db = require('../config/database');
const mikrotikService = require('./mikrotikService');
const { getSetting, getSettings } = require('../config/settingsManager');
const { logger } = require('../config/logger');

// Cache to prevent hammering MikroTik when multiple screens/tabs are open
let cachedData = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 1000; // 1 second cache

let cachedBlockedCount = 0;
let lastBlockedCountCheck = 0;
let lastClientActivityTime = 0;

// Multi-server TR-069 ACS cache (Built-in ACS, GenieACS API 7557 & Multi-servers)
let cachedAcsStats = { total: 0, online: 0, critical: 0, staleCritical: 0, servers: [] };
let lastAcsFetchTime = 0;
let isAcsFetching = false;
const ACS_CACHE_TTL_MS = 15000; // 15 seconds cache so HTTP requests never block real-time graphs
const ONT_FRESH_MS = 15 * 60 * 1000; // last_inform segar <= 15 menit

// ---------------------------------------------------------------------------
// Helper murni (diuji fixture; tidak menyentuh jaringan/database)
// ---------------------------------------------------------------------------

/** Boolean RouterOS: true / 'true' / 'yes' / 1 / '1' (case-insensitive). */
function toBool(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === 'true' || s === 'yes' || s === '1';
  }
  return false;
}

/** Bongkar nilai GenieACS {_value: ...} (bisa bersarang). */
function unwrapValue(v) {
  let cur = v;
  let guard = 0;
  while (cur && typeof cur === 'object' && '_value' in cur && guard < 5) {
    cur = cur._value;
    guard++;
  }
  return cur;
}

/**
 * Parse angka dari number/string bersatuan: "24.1V", "45 °C", "-28.5 dBm",
 * "24100mV" (-> 24.1). Mengembalikan null bila tidak ada angka.
 */
function parseNumeric(v) {
  const raw = unwrapValue(v);
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  const m = s.match(/-?\d+(?:[.,]\d+)?/);
  if (!m) return null;
  let num = parseFloat(m[0].replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  if (/mv\b/i.test(s) && Math.abs(num) >= 1000) num = num / 1000;
  return num;
}

function firstDefined(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function toCount(v) {
  const n = parseNumeric(v);
  return n === null ? 0 : n;
}

/**
 * Parse /system/health dua format:
 *  - RouterOS 6: satu baris { voltage: '24.1', temperature: '45', ... }
 *    (juga varian kunci psu1-voltage / board-temperature / cpu-temperature).
 *  - RouterOS 7: banyak baris { name: 'voltage', value: '24.1', type: 'V' },
 *    { name: 'psu1-voltage', ... }, { name: 'cpu-temperature', ... }.
 * Nilai di luar rentang masuk akal dibuang (sensor tidak ada / sentinel),
 * sehingga null ("--") hanya bila sensor memang tidak ada.
 */
function parseHealth(healthRaw) {
  const rows = Array.isArray(healthRaw) ? healthRaw : (healthRaw ? [healthRaw] : []);
  // kandidat: { value, priority, source }
  const voltageCandidates = [];
  const temperatureCandidates = [];

  const consider = (rawName, rawValue) => {
    const name = String(rawName || '').trim().toLowerCase().replace(/_/g, '-');
    const value = parseNumeric(rawValue);
    if (value === null) return;
    if (name === 'voltage' || /^psu\d*-voltage$/.test(name)) {
      // Tegangan suplai MikroTik masuk akal 3..60 V (5V USB s.d. 57V PoE).
      if (value >= 3 && value <= 60) {
        voltageCandidates.push({ value, priority: name === 'voltage' ? 0 : 1, source: name });
      }
    } else if (name === 'temperature' || name === 'board-temperature' || name === 'cpu-temperature') {
      // Suhu board/CPU router yang berjalan: >0..125 C. 0/-127 = sentinel.
      if (value > 0 && value <= 125) {
        const priority = name === 'temperature' ? 0 : (name === 'board-temperature' ? 1 : 2);
        temperatureCandidates.push({ value, priority, source: name });
      }
    }
  };

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.name !== undefined && row.value !== undefined) {
      // RouterOS 7: { name, value, type }
      consider(row.name, row.value);
    } else {
      // RouterOS 6: kunci langsung di satu baris
      for (const [k, v] of Object.entries(row)) consider(k, v);
    }
  }

  const pick = (list) => (list.length
    ? list.slice().sort((a, b) => a.priority - b.priority)[0]
    : null);
  const v = pick(voltageCandidates);
  const t = pick(temperatureCandidates);
  return {
    voltage: v ? Number(v.value.toFixed(1)) : null,
    temperature: t ? Math.round(t.value) : null,
    voltageSource: v ? v.source : null,
    temperatureSource: t ? t.source : null
  };
}

/** Interface dinamis sesi PPPoE klien (bukan pppoe-out WAN). */
function isPppoeSessionInterface(raw) {
  const type = String((raw && raw.type) || '').toLowerCase();
  const name = String((raw && raw.name) || '');
  return type === 'pppoe-in' || /^<pppoe[- >]/i.test(name);
}

const ROLE_KEYWORDS = [
  'wan', 'isp', 'uplink', 'pppoe', 'hotspot', 'voucher', 'olt', 'lan',
  'server', 'distribusi', 'backbone', 'trunk', 'bridge', 'internet',
  'gateway', 'modem', 'fiber', 'pon', 'onu', 'ont', 'client', 'klien',
  'pelanggan', 'local', 'lokal', 'management', 'mgmt'
];

function hasRoleKeyword(name, comment) {
  const text = `${String(name || '')} ${String(comment || '')}`.toLowerCase();
  return ROLE_KEYWORDS.some(k => text.includes(k));
}

/**
 * Klasifikasi interface: up | down | unused | disabled.
 * Port down yang tidak pernah link, byte/paket nol, tanpa peran
 * nama/komentar, bukan WAN -> "unused" (netral, tanpa alarm/ticker/suara,
 * tetap tampil di matrix). Port down yang terbukti terpakai -> "down"
 * + alarm. Bukti terpakai: running/pernah running, last-link-up-time,
 * link-downs > 0, byte/paket > 0, peran nama/komentar, WAN, sesi PPPoE.
 */
function classifyInterface(raw, opts = {}) {
  const running = toBool(raw && raw.running);
  const disabled = toBool(raw && raw.disabled);
  const bytesIn = toCount(firstDefined(raw, ['rx-byte', 'rx-bytes', 'bytes-in', 'rxByte', 'bytesIn']));
  const bytesOut = toCount(firstDefined(raw, ['tx-byte', 'tx-bytes', 'bytes-out', 'txByte', 'bytesOut']));
  const packetsIn = toCount(firstDefined(raw, ['rx-packet', 'rx-packets', 'rxPacket']));
  const packetsOut = toCount(firstDefined(raw, ['tx-packet', 'tx-packets', 'txPacket']));
  const lastLinkUp = firstDefined(raw, ['last-link-up-time', 'lastLinkUpTime']);
  const lastLinkDown = firstDefined(raw, ['last-link-down-time', 'lastLinkDownTime']);
  const linkDowns = toCount(firstDefined(raw, ['link-downs', 'linkDowns']));
  const dynamic = isPppoeSessionInterface(raw);

  const everLinked = Boolean(
    (lastLinkUp && String(lastLinkUp).trim() && !/never/i.test(String(lastLinkUp))) ||
    (lastLinkDown && String(lastLinkDown).trim() && !/never/i.test(String(lastLinkDown))) ||
    linkDowns > 0
  );
  const inUse = Boolean(
    running || opts.previouslyRunning || everLinked ||
    bytesIn > 0 || bytesOut > 0 || packetsIn > 0 || packetsOut > 0 ||
    opts.isWan || dynamic ||
    hasRoleKeyword(raw && raw.name, raw && raw.comment)
  );

  let status;
  let statusLabel;
  if (disabled) { status = 'disabled'; statusLabel = 'Nonaktif'; }
  else if (running) { status = 'up'; statusLabel = 'UP'; }
  else if (inUse) { status = 'down'; statusLabel = 'LINK DOWN'; }
  else { status = 'unused'; statusLabel = 'Tidak dipakai'; }

  return {
    status,
    statusLabel,
    inUse,
    // Sesi PPPoE dinamis yang down bersifat sesaat; alarm hanya fisik/logis.
    alarm: status === 'down' && !dynamic,
    running,
    disabled,
    isDynamic: dynamic,
    bytesIn,
    bytesOut,
    packetsIn,
    packetsOut,
    linkDowns,
    lastLinkUpTime: lastLinkUp ? String(lastLinkUp) : null
  };
}

/**
 * Deteksi WAN: utamakan default-route (0.0.0.0/0) yang aktif.
 * RouterOS 7: immediate-gw "1.2.3.4%ether1-ISP".
 * RouterOS 6: gateway-status "1.2.3.4 reachable via ether1",
 * atau gateway langsung nama interface (mis. pppoe-out1).
 * Fallback: nama/komentar mengandung ISP/WAN/uplink.
 * Tanpa bukti -> null (jangan menebak interface pertama sebagai WAN).
 */
function detectWanInterface(routesRaw, interfacesRaw) {
  const ifaces = Array.isArray(interfacesRaw) ? interfacesRaw : [];
  const names = new Set(ifaces.map(i => String(i.name || '')));
  const routes = Array.isArray(routesRaw) ? routesRaw : [];

  const ifaceFromRoute = (r) => {
    const immediate = String(firstDefined(r, ['immediate-gw', 'immediateGw']) || '');
    const pct = immediate.match(/%([^%\s]+)/);
    if (pct && names.has(pct[1])) return pct[1];
    const gwStatus = String(firstDefined(r, ['gateway-status', 'gatewayStatus']) || '');
    const via = gwStatus.match(/via\s+(\S+)/i);
    if (via && names.has(via[1])) return via[1];
    const gw = String(r.gateway || '').trim();
    if (gw && names.has(gw)) return gw;
    const gwPct = gw.match(/%([^%\s]+)/);
    if (gwPct && names.has(gwPct[1])) return gwPct[1];
    return null;
  };

  const defaults = routes
    .filter(r => String(r['dst-address'] || r.dstAddress || '').trim() === '0.0.0.0/0')
    .filter(r => !toBool(r.disabled))
    .sort((a, b) => {
      const activeA = toBool(a.active) ? 0 : 1;
      const activeB = toBool(b.active) ? 0 : 1;
      if (activeA !== activeB) return activeA - activeB;
      return toCount(a.distance) - toCount(b.distance);
    });
  for (const r of defaults) {
    // Route tidak aktif hanya dipakai bila tidak ada yang aktif sama sekali;
    // urutan sort di atas sudah menaruh yang aktif duluan.
    const found = ifaceFromRoute(r);
    if (found) return found;
  }

  for (const i of ifaces) {
    const name = String(i.name || '').toLowerCase();
    const comment = String(i.comment || '').toLowerCase();
    if (name.includes('isp') || name.includes('wan') || name.includes('uplink') ||
        comment.includes('isp') || comment.includes('wan') || comment.includes('uplink')) {
      return i.name;
    }
  }
  return null;
}

/** Hasil fetch yang jujur: kegagalan tidak ditelan menjadi []. */
function settle(promise) {
  return Promise.resolve(promise).then(
    data => ({ ok: true, data: Array.isArray(data) ? data : (data ? [data] : []), error: null }),
    err => ({ ok: false, data: null, error: err && err.message ? err.message : String(err) })
  );
}

/**
 * Ringkasan PPPoE dari MikroTik PPPoE.
 * active = user unik yang cocok secret; sessions = baris sesi service=pppoe
 * (termasuk dobel); orphanActive = user aktif tanpa secret.
 * Fetch gagal -> field terkait null, bukan 0.
 */
function summarizePppoe(activeRes, secretsRes, meta = {}) {
  const base = {
    available: Boolean(activeRes && activeRes.ok && secretsRes && secretsRes.ok),
    configured: meta.configured !== false,
    connected: meta.connected !== false,
    routerId: meta.routerId !== undefined ? meta.routerId : null,
    routerName: meta.routerName || null,
    active: null, activeUsers: null, sessions: null, orphanActive: null,
    offline: null, disabled: null, enabled: null, total: null, activePercent: null
  };
  if (meta.configured === false || meta.connected === false) return base;

  let secretNames = null;
  if (secretsRes && secretsRes.ok) {
    const secrets = (secretsRes.data || []).filter(s => {
      const svc = String(s.service || '').trim().toLowerCase();
      return svc === 'pppoe' || svc === 'any' || svc === '';
    });
    secretNames = new Set();
    let disabled = 0;
    for (const s of secrets) {
      const name = String(s.name || '').trim();
      if (name) secretNames.add(name);
      if (toBool(s.disabled)) disabled++;
    }
    base.total = secrets.length;
    base.disabled = disabled;
    base.enabled = secrets.length - disabled;
  }

  if (activeRes && activeRes.ok) {
    const sessions = (activeRes.data || []).filter(s => {
      const svc = String(s.service || '').trim().toLowerCase();
      return svc === 'pppoe' || svc === '';
    });
    base.sessions = sessions.length;
    const users = new Set(sessions.map(s => String(s.name || s.user || '').trim()).filter(Boolean));
    base.activeUsers = users.size;
    if (secretNames) {
      let matched = 0;
      let orphan = 0;
      for (const u of users) {
        if (secretNames.has(u)) matched++; else orphan++;
      }
      base.active = matched;
      base.orphanActive = orphan;
      // Offline = secret aktif (tidak disabled) yang tidak sedang online.
      const secrets = (secretsRes.data || []).filter(s => {
        const svc = String(s.service || '').trim().toLowerCase();
        return svc === 'pppoe' || svc === 'any' || svc === '';
      });
      let offline = 0;
      for (const s of secrets) {
        if (!toBool(s.disabled) && !users.has(String(s.name || '').trim())) offline++;
      }
      base.offline = offline;
      base.activePercent = base.total > 0
        ? Number(((base.active / base.total) * 100).toFixed(1)) : 0;
    }
  }
  return base;
}

/**
 * Ringkasan Hotspot/Voucher dari MikroTik Voucher (bukan PPPoE).
 * active/activeSessions = sesi /ip/hotspot/active; total = user hotspot
 * terdaftar. Fetch gagal / router belum terkonfigurasi -> null, bukan 0.
 */
function summarizeHotspot(activeRes, usersRes, meta = {}) {
  const base = {
    available: Boolean(activeRes && activeRes.ok && usersRes && usersRes.ok),
    configured: meta.configured !== false,
    connected: meta.connected !== false,
    routerId: meta.routerId !== undefined ? meta.routerId : null,
    routerName: meta.routerName || null,
    active: null, activeSessions: null, activeUsers: null,
    total: null, enabled: null, disabled: null
  };
  if (meta.configured === false || meta.connected === false) {
    base.available = false;
    return base;
  }
  if (activeRes && activeRes.ok) {
    const rows = activeRes.data || [];
    base.activeSessions = rows.length;
    base.active = rows.length;
    base.activeUsers = new Set(
      rows.map(r => String(r.user || r.name || '').trim()).filter(Boolean)
    ).size;
  }
  if (usersRes && usersRes.ok) {
    const rows = usersRes.data || [];
    const disabled = rows.filter(r => toBool(r.disabled)).length;
    base.total = rows.length;
    base.disabled = disabled;
    base.enabled = rows.length - disabled;
  }
  return base;
}

/** RX optik ONT (dBm): hanya rentang masuk akal -50..0 (0/positif ditolak). */
function parseOpticalRx(v) {
  const num = parseNumeric(v);
  if (num === null) return null;
  if (num <= -50 || num >= 0) return null;
  return num;
}

/**
 * Alarm ONT kritis hanya bila RX terparse, <= -27 dBm, dan last_inform
 * segar <= 15 menit. Kritis basi -> staleCritical (tanpa ticker/suara).
 */
function evaluateOnt(rxRaw, lastInform, now = Date.now()) {
  const rx = parseOpticalRx(rxRaw);
  const informMs = lastInform ? new Date(lastInform).getTime() : NaN;
  const fresh = Number.isFinite(informMs) && (now - informMs) <= ONT_FRESH_MS && (now - informMs) >= -5 * 60 * 1000;
  const criticalRx = rx !== null && rx <= -27;
  return {
    rx,
    fresh,
    online: fresh,
    critical: criticalRx && fresh,
    staleCritical: criticalRx && !fresh
  };
}

function routerRoleKeyword(router) {
  const text = `${String(router.name || '')} ${String(router.description || '')}`.toLowerCase();
  const isVoucher = /voucher|hotspot/.test(text);
  const isPppoe = /pppoe/.test(text);
  if (isVoucher && !isPppoe) return 'voucher';
  if (isPppoe && !isVoucher) return 'pppoe';
  return null;
}

/**
 * Tentukan MikroTik PPPoE & MikroTik Voucher dari konfigurasi yang ada.
 * routers: baris tabel routers; settings: settings.json;
 * selectedId: router yang dipilih di wallboard (tampilan utama);
 * usage: { voucherRouterIds:Set, pppoeRouterIds:Set } bukti dari DB.
 */
function resolveRouterRoles(routers, settings, selectedId, usage = {}) {
  const list = (Array.isArray(routers) ? routers : [])
    .filter(r => r && r.id !== undefined && r.id !== null);
  const active = list.filter(r => r.is_active === undefined || toBool(r.is_active) || r.is_active === 1);
  const pool = active.length ? active : list;
  const byId = (id) => pool.find(r => String(r.id) === String(id)) || null;
  const s = settings || {};

  const explicitPppoe = byId(s.noc_pppoe_router_id ?? s.pppoe_router_id);
  const explicitVoucher = byId(
    s.noc_voucher_router_id ?? s.voucher_router_id ?? s.mikrotik_voucher_router_id
  );

  const keywordPppoe = pool.find(r => routerRoleKeyword(r) === 'pppoe') || null;
  const keywordVoucher = pool.find(r => routerRoleKeyword(r) === 'voucher') || null;

  const voucherUsage = usage.voucherRouterIds || new Set();
  const pppoeUsage = usage.pppoeRouterIds || new Set();
  const usageVoucher = pool.find(r =>
    voucherUsage.has(String(r.id)) && !pppoeUsage.has(String(r.id))) || null;
  const usagePppoe = pool.find(r =>
    pppoeUsage.has(String(r.id)) && !voucherUsage.has(String(r.id))) || null;

  const selected = byId(selectedId);
  let pppoe = explicitPppoe || keywordPppoe || usagePppoe || null;
  let voucher = explicitVoucher || keywordVoucher || usageVoucher || null;
  let pppoeSource = explicitPppoe ? 'settings' : keywordPppoe ? 'nama-router' : usagePppoe ? 'data-billing' : null;
  let voucherSource = explicitVoucher ? 'settings' : keywordVoucher ? 'nama-router' : usageVoucher ? 'data-billing' : null;

  if (pppoe && voucher && String(pppoe.id) === String(voucher.id) &&
      !(explicitPppoe && explicitVoucher)) {
    // Bukti bertabrakan pada router yang sama: jangan mengarang peran ganda.
    voucher = null;
    voucherSource = null;
  }

  if (!pppoe) {
    // Router terpilih / settings adalah tampilan utama = PPPoE secara bawaan,
    // kecuali router terpilih itu sendiri jelas MikroTik Voucher.
    if (selected && (!voucher || String(selected.id) !== String(voucher.id))) {
      pppoe = selected;
      pppoeSource = 'router-terpilih';
    } else if (!selected || String(selectedId) === 'settings_json') {
      pppoe = { id: 'settings_json', name: s.mikrotik_name || 'MikroTik PPPoE' };
      pppoeSource = 'settings';
    } else if (pool.length) {
      pppoe = pool.find(r => !voucher || String(r.id) !== String(voucher.id)) || pool[0];
      pppoeSource = 'router-aktif';
    } else {
      pppoe = { id: 'settings_json', name: s.mikrotik_name || 'MikroTik PPPoE' };
      pppoeSource = 'settings';
    }
  }

  if (!voucher && pool.length === 2 && pppoe && String(pppoe.id) !== 'settings_json') {
    const other = pool.find(r => String(r.id) !== String(pppoe.id));
    if (other && routerRoleKeyword(other) !== 'pppoe') {
      voucher = other;
      voucherSource = 'router-kedua';
    }
  }

  const shape = (r, source) => (r ? { id: r.id, name: r.name || null, source } : null);
  return { pppoe: shape(pppoe, pppoeSource), voucher: shape(voucher, voucherSource) };
}

// ---------------------------------------------------------------------------
// ACS / ONT
// ---------------------------------------------------------------------------

const RX_KEYS = ['RXPower', 'redaman', 'rx_power', 'RxPower', 'optical_rx_power', 'rxPower', 'rx'];

function extractRxFromParams(params) {
  if (!params || typeof params !== 'object') return null;
  for (const k of RX_KEYS) {
    if (params[k] !== undefined && params[k] !== null) {
      const rx = parseOpticalRx(params[k]);
      if (rx !== null) return rx;
    }
  }
  return null;
}

/**
 * Gabung perangkat antar-server ACS per serial: status kritis dinilai dari
 * last_inform TERBARU, supaya data kritis basi dari satu server tidak
 * menjadi alarm segar hanya karena server lain baru inform.
 */
function mergeOntDevice(map, key, entry) {
  if (!key) return;
  const existing = map.get(key);
  if (!existing) { map.set(key, entry); return; }
  const existingMs = existing.lastInformMs || 0;
  const entryMs = entry.lastInformMs || 0;
  if (entryMs >= existingMs) {
    map.set(key, { ...entry, online: existing.online || entry.online });
  } else {
    existing.online = existing.online || entry.online;
  }
}

function tallyOntDevices(devices, now = Date.now()) {
  let online = 0, critical = 0, staleCritical = 0;
  for (const d of devices) {
    const ev = evaluateOnt(d.rx, d.lastInformMs ? new Date(d.lastInformMs) : null, now);
    if (d.online || ev.online) online++;
    if (ev.critical) critical++;
    else if (ev.staleCritical) staleCritical++;
  }
  return { online, critical, staleCritical };
}

/**
 * Fetch and aggregate TR-069 device statistics across:
 * 1. Local Built-in ACS (acs_devices table)
 * 2. Default GenieACS (API 7557 via genieacs_url)
 * 3. Active multi-servers from genieacs_servers table
 */
async function fetchMultiServerAcsStats() {
  const now = Date.now();
  const deviceMap = new Map();
  const serversStats = [];
  const settings = getSettings();

  // 1. Built-in ACS (Local SQLite acs_devices)
  try {
    const rows = db.prepare('SELECT id, serial_number, last_inform, params FROM acs_devices').all();
    const devices = [];
    for (const r of rows) {
      let rx = null;
      try { rx = extractRxFromParams(JSON.parse(r.params || '{}')); } catch (_) {}
      const informMs = r.last_inform ? new Date(r.last_inform).getTime() : NaN;
      const entry = {
        rx,
        lastInformMs: Number.isFinite(informMs) ? informMs : null,
        online: Number.isFinite(informMs) && (now - informMs) <= ONT_FRESH_MS
      };
      devices.push(entry);
      mergeOntDevice(deviceMap, String(r.serial_number || r.id || '').trim().toLowerCase(), entry);
    }
    const t = tallyOntDevices(devices, now);
    serversStats.push({ name: 'Built-in ACS', total: rows.length, ...t });
  } catch (e) {
    logger.debug(`[NOC Service] Built-in ACS stats error: ${e.message}`);
  }

  const fetchGenie = async (baseUrlRaw, auth, projection) => {
    const baseUrl = String(baseUrlRaw).replace(/\/+$/, '');
    const res = await axios.get(`${baseUrl}/devices`, { params: { projection }, auth, timeout: 4500 });
    return Array.isArray(res.data) ? res.data : [];
  };

  const ingestGenie = (rows, serverName) => {
    const devices = [];
    for (const d of rows) {
      const rx = extractRxFromParams(d.VirtualParameters || {});
      const informMs = d._lastInform ? new Date(d._lastInform).getTime() : NaN;
      const entry = {
        rx,
        lastInformMs: Number.isFinite(informMs) ? informMs : null,
        online: Number.isFinite(informMs) && (now - informMs) <= ONT_FRESH_MS
      };
      devices.push(entry);
      const sn = (d._deviceId && d._deviceId._SerialNumber) ? d._deviceId._SerialNumber : d._id;
      mergeOntDevice(deviceMap, String(sn || d._id || '').trim().toLowerCase(), entry);
    }
    const t = tallyOntDevices(devices, now);
    serversStats.push({ name: serverName, total: rows.length, ...t });
  };

  // 2. Default GenieACS (API 7557 via genieacs_url)
  const genieUrl = settings.genieacs_url || '';
  if (genieUrl) {
    try {
      const auth = (settings.genieacs_username && settings.genieacs_password) ? {
        username: settings.genieacs_username,
        password: settings.genieacs_password
      } : undefined;
      const rows = await fetchGenie(genieUrl, auth,
        '_id,_lastInform,_deviceId._SerialNumber,VirtualParameters.RXPower,VirtualParameters.redaman,VirtualParameters.rx_power,VirtualParameters.RxPower,VirtualParameters.optical_rx_power');
      ingestGenie(rows, 'GenieACS (7557)');
    } catch (e) {
      logger.debug(`[NOC Service] GenieACS 7557 error: ${e.message}`);
      serversStats.push({ name: 'GenieACS (7557)', total: 0, online: 0, critical: 0, staleCritical: 0, error: e.message });
    }
  }

  // 3. Multi-server from genieacs_servers table
  try {
    const extraServers = db.prepare('SELECT * FROM genieacs_servers WHERE status = ?').all('active');
    for (const s of extraServers) {
      if (!s.url || s.url === 'local' ||
          s.url.replace(/\/+$/, '') === (genieUrl || '').replace(/\/+$/, '')) {
        continue;
      }
      try {
        const auth = (s.username && s.password)
          ? { username: s.username, password: s.password } : undefined;
        const rows = await fetchGenie(s.url, auth,
          '_id,_lastInform,_deviceId._SerialNumber,VirtualParameters');
        ingestGenie(rows, s.name);
      } catch (err) {
        serversStats.push({ name: s.name, total: 0, online: 0, critical: 0, staleCritical: 0, error: err.message });
      }
    }
  } catch (e) {
    logger.debug(`[NOC Service] Multi-server query error: ${e.message}`);
  }

  const totals = tallyOntDevices([...deviceMap.values()], now);
  cachedAcsStats = {
    total: deviceMap.size,
    online: totals.online,
    critical: totals.critical,
    staleCritical: totals.staleCritical,
    servers: serversStats,
    lastUpdated: Date.now()
  };
  lastAcsFetchTime = Date.now();
  return cachedAcsStats;
}

async function getAggregatedAcsStats() {
  const now = Date.now();
  if (now - lastAcsFetchTime > ACS_CACHE_TTL_MS && !isAcsFetching) {
    isAcsFetching = true;
    fetchMultiServerAcsStats().catch(() => {}).finally(() => { isAcsFetching = false; });
  }
  if (lastAcsFetchTime === 0) {
    try { await fetchMultiServerAcsStats(); } catch (_) {}
  }
  return cachedAcsStats;
}

// In-memory traffic rate tracking per router and interface
// previousTrafficSamples: routerId -> Map(ifaceName -> { bytesIn, bytesOut, running, time })
const previousTrafficSamples = new Map();

// In-memory rolling history of REAL WAN samples only (no dummy/random points)
// trafficWaveHistory: routerId -> Array of { time, label, rxMbps, txMbps }
const trafficWaveHistory = new Map();
const MAX_HISTORY_POINTS = 30;

/**
 * Format interface + hitung rate dari delta byte counter.
 * rateKnown=false pada sampel pertama / counter reset / jeda terlalu lama,
 * supaya 0 tidak diklaim sebagai traffic nyata.
 */
function formatInterfaces(interfacesRaw, prevSamples, now, wanName) {
  const list = Array.isArray(interfacesRaw) ? interfacesRaw : [];
  const formatted = list.map(i => {
    const prev = prevSamples.get(i.name);
    const cls = classifyInterface(i, {
      isWan: wanName !== null && i.name === wanName,
      previouslyRunning: Boolean(prev && (prev.running || prev.runningEver))
    });

    let rxSpeedBps = 0;
    let txSpeedBps = 0;
    let rateKnown = false;
    if (prev && prev.time < now) {
      const deltaSec = (now - prev.time) / 1000;
      if (deltaSec > 0.3 && deltaSec < 20 &&
          cls.bytesIn >= prev.bytesIn && cls.bytesOut >= prev.bytesOut) {
        rxSpeedBps = Math.round(((cls.bytesIn - prev.bytesIn) * 8) / deltaSec);
        txSpeedBps = Math.round(((cls.bytesOut - prev.bytesOut) * 8) / deltaSec);
        rateKnown = true;
      }
    }
    prevSamples.set(i.name, {
      bytesIn: cls.bytesIn, bytesOut: cls.bytesOut, running: cls.running,
      runningEver: Boolean(cls.running || (prev && prev.runningEver)), time: now
    });

    return {
      name: i.name,
      type: i.type || 'ether',
      running: cls.running,
      disabled: cls.disabled,
      status: cls.status,
      statusLabel: cls.statusLabel,
      inUse: cls.inUse,
      alarm: cls.alarm,
      comment: i.comment || '',
      mac: i['mac-address'] || i.macAddress || '',
      isWan: wanName !== null && i.name === wanName,
      isDynamic: cls.isDynamic,
      bytesIn: cls.bytesIn,
      bytesOut: cls.bytesOut,
      rxSpeedBps,
      txSpeedBps,
      rateKnown,
      packetsIn: cls.packetsIn,
      packetsOut: cls.packetsOut,
      errorsIn: toCount(firstDefined(i, ['rx-error', 'rx-errors', 'rxError'])),
      errorsOut: toCount(firstDefined(i, ['tx-error', 'tx-errors', 'txError'])),
      dropsIn: toCount(firstDefined(i, ['rx-drop', 'rx-drops', 'rxDrop'])),
      dropsOut: toCount(firstDefined(i, ['tx-drop', 'tx-drops', 'txDrop'])),
      linkDowns: cls.linkDowns,
      lastLinkUpTime: cls.lastLinkUpTime
    };
  });

  formatted.sort((a, b) => {
    if (a.isWan) return -1;
    if (b.isWan) return 1;
    if (!a.isDynamic && b.isDynamic) return -1;
    if (a.isDynamic && !b.isDynamic) return 1;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  return formatted;
}

function trafficShape(ifaceName, rxBps, txBps, extra = {}) {
  return {
    interface: ifaceName,
    rxBps,
    txBps,
    rxMbps: Number((rxBps / 1e6).toFixed(2)),
    txMbps: Number((txBps / 1e6).toFixed(2)),
    ...extra
  };
}

/**
 * Traffic PPPoE: jumlah interface sesi pppoe-in di MikroTik PPPoE.
 * rx = download ke klien (tx interface sesi), tx = upload dari klien.
 * Bila tidak ada sesi, traffic 0 itu jujur. Bila sesi ada tetapi
 * interface sesi tidak terbaca, null (tidak mengarang dari WAN/LAN).
 */
function pppoeTraffic(formattedIfaces, sessions) {
  const dynamic = (formattedIfaces || []).filter(i => i.isDynamic);
  if (dynamic.length === 0) {
    if (sessions === 0) return trafficShape('pppoe-in', 0, 0, { sessions: 0, rateKnown: true });
    return null;
  }
  const rxBps = dynamic.reduce((sum, i) => sum + (i.txSpeedBps || 0), 0);
  const txBps = dynamic.reduce((sum, i) => sum + (i.rxSpeedBps || 0), 0);
  return trafficShape('pppoe-in', rxBps, txBps, {
    sessions: dynamic.length,
    rateKnown: dynamic.some(i => i.rateKnown)
  });
}

/**
 * Traffic voucher/hotspot: interface server hotspot di MikroTik Voucher
 * (/ip/hotspot -> interface). Fallback identifikasi nama/komentar
 * hotspot/voucher. Tidak teridentifikasi -> null.
 * rx = download ke klien voucher (tx interface), tx = upload dari klien.
 */
function hotspotTraffic(formattedIfaces, hotspotServersRaw) {
  const ifaces = formattedIfaces || [];
  const serverIfaces = [];
  for (const s of (Array.isArray(hotspotServersRaw) ? hotspotServersRaw : [])) {
    if (toBool(s.disabled)) continue;
    const name = String(s.interface || '').trim();
    if (name && ifaces.some(i => i.name === name) && !serverIfaces.includes(name)) {
      serverIfaces.push(name);
    }
  }
  let names = serverIfaces;
  if (names.length === 0) {
    names = ifaces
      .filter(i => !i.isDynamic && /hotspot|voucher/i.test(`${i.name} ${i.comment || ''}`))
      .map(i => i.name);
  }
  if (names.length === 0) return null;
  const matched = ifaces.filter(i => names.includes(i.name));
  const rxBps = matched.reduce((sum, i) => sum + (i.txSpeedBps || 0), 0);
  const txBps = matched.reduce((sum, i) => sum + (i.rxSpeedBps || 0), 0);
  return trafficShape(names.join(', '), rxBps, txBps, {
    rateKnown: matched.some(i => i.rateKnown)
  });
}

/**
 * Get all available routers for NOC display
 */
function getNocRouters() {
  // Jangan pernah melempar error: halaman /noc harus tetap tampil (200)
  // walaupun database/router belum siap. Fallback ke router settings.json.
  let dbRouters = [];
  try {
    dbRouters = mikrotikService.getAllRouters() || [];
  } catch (e) {
    logger.error(`[NOC Service] getAllRouters error: ${e.message}`);
  }
  let settings = {};
  try {
    settings = getSettings() || {};
  } catch (e) {
    logger.error(`[NOC Service] getSettings error: ${e.message}`);
  }
  const defaultRouter = {
    id: 'settings_json',
    name: settings.mikrotik_name || 'MikroTik Utama',
    host: settings.mikrotik_host || '192.168.8.1',
    user: settings.mikrotik_user || 'admin',
    port: settings.mikrotik_port || 8728,
    is_active: true
  };

  const routers = (Array.isArray(dbRouters) ? dbRouters : [])
    .filter(r => r && r.id !== undefined && r.id !== null)
    .map(r => ({ ...r, name: r.name || defaultRouter.name }));
  const list = routers.length > 0 ? routers : [defaultRouter];

  // Tandai peran PPPoE/Voucher untuk label dropdown (tanpa kredensial).
  try {
    const roles = resolveRouterRoles(list, settings, list[0].id, getRouterUsageHints());
    for (const r of list) {
      r.role = roles.pppoe && String(roles.pppoe.id) === String(r.id) ? 'pppoe'
        : roles.voucher && String(roles.voucher.id) === String(r.id) ? 'voucher' : null;
    }
  } catch (_) {}
  return list;
}

/** Bukti pemakaian router dari data billing yang sudah ada. */
function getRouterUsageHints() {
  const voucherRouterIds = new Set();
  const pppoeRouterIds = new Set();
  const collect = (sql, set) => {
    try {
      for (const row of db.prepare(sql).all()) {
        if (row.router_id !== null && row.router_id !== undefined) {
          set.add(String(row.router_id));
        }
      }
    } catch (_) {}
  };
  collect('SELECT DISTINCT router_id FROM voucher_batches WHERE router_id IS NOT NULL', voucherRouterIds);
  collect('SELECT DISTINCT router_id FROM vouchers WHERE router_id IS NOT NULL', voucherRouterIds);
  collect('SELECT DISTINCT router_id FROM voucher_packages WHERE router_id IS NOT NULL', voucherRouterIds);
  collect("SELECT DISTINCT router_id FROM customers WHERE router_id IS NOT NULL AND connection_type = 'hotspot'", voucherRouterIds);
  collect("SELECT DISTINCT router_id FROM customers WHERE router_id IS NOT NULL AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''", pppoeRouterIds);
  return { voucherRouterIds, pppoeRouterIds };
}

const MENU_PROPLISTS = {
  resource: null,
  health: null,
  interfaces: null,
  routes: 'dst-address,gateway,immediate-gw,gateway-status,active,disabled,distance,dynamic',
  pppActive: 'name,service,interface,address,uptime',
  pppSecrets: 'name,service,disabled,profile',
  hotspotActive: 'user,address,mac-address,server,uptime',
  hotspotUsers: 'name,disabled,profile',
  hotspotServers: 'name,interface,disabled'
};
const MENU_PATHS = {
  resource: '/system/resource',
  health: '/system/health',
  interfaces: '/interface',
  routes: '/ip/route',
  pppActive: '/ppp/active',
  pppSecrets: '/ppp/secret',
  hotspotActive: '/ip/hotspot/active',
  hotspotUsers: '/ip/hotspot/user',
  hotspotServers: '/ip/hotspot'
};

async function fetchMenu(conn, key) {
  const path = MENU_PATHS[key];
  const proplist = MENU_PROPLISTS[key];
  if (proplist && conn.api && typeof conn.api.send === 'function') {
    return conn.api.send([`${path}/print`, `=.proplist=${proplist}`]);
  }
  return conn.client.menu(path).get();
}

/**
 * Ambil bundle data satu router. Query berurutan pada satu koneksi API
 * (RouterOS API tidak aman untuk banyak perintah bersamaan di satu koneksi),
 * tiap query di-settle sendiri: satu menu gagal tidak menjatuhkan lainnya
 * dan tidak ditelan menjadi [].
 */
async function fetchRouterBundle(routerId, needs) {
  let conn;
  try {
    conn = await mikrotikService.getConnection(routerId);
  } catch (err) {
    return { routerId, connected: false, error: err && err.message ? err.message : String(err), results: {} };
  }
  if (!conn) {
    return { routerId, connected: false, error: 'Gagal terhubung ke router MikroTik', results: {} };
  }
  const results = {};
  try {
    for (const key of needs) {
      results[key] = await settle(fetchMenu(conn, key));
      if (!results[key].ok) {
        logger.debug(`[NOC Service] ${key} router ${routerId} error: ${results[key].error}`);
      }
    }
  } finally {
    // Jangan bocorkan sesi API MikroTik tiap poll.
    try { if (conn.api && typeof conn.api.close === 'function') await conn.api.close(); } catch (_) {}
  }
  return { routerId, connected: true, error: null, results };
}

function bundleInterfaces(bundle, now) {
  if (!bundle || !bundle.connected) return { formatted: [], wanName: null };
  const ifaceRes = bundle.results.interfaces;
  const raw = ifaceRes && ifaceRes.ok ? ifaceRes.data : [];
  const routeRes = bundle.results.routes;
  const wanName = detectWanInterface(routeRes && routeRes.ok ? routeRes.data : [], raw);
  const key = String(bundle.routerId);
  let prev = previousTrafficSamples.get(key);
  if (!prev) {
    prev = new Map();
    previousTrafficSamples.set(key, prev);
  }
  return { formatted: formatInterfaces(raw, prev, now, wanName), wanName };
}

async function buildOfflinePayload(effectiveRouterId, err, roles) {
  const now = Date.now();
  const warning = `MikroTik belum terhubung: ${err && err.message ? err.message : 'router tidak terjangkau'}`;

  let routerName = 'MikroTik';
  try {
    const match = getNocRouters().find(r => String(r.id) === String(effectiveRouterId));
    if (match && match.name) routerName = String(match.name);
  } catch (_) {}

  let customerStats = { total: 0, active: 0, suspended: 0 };
  try {
    const cRows = db.prepare('SELECT status, COUNT(*) as c FROM customers GROUP BY status').all();
    for (const r of cRows) {
      customerStats.total += r.c;
      if (r.status === 'active') customerStats.active += r.c;
      if (r.status === 'suspended' || r.status === 'isolated') customerStats.suspended += r.c;
    }
  } catch (_) {}

  let acsStats = cachedAcsStats;
  try {
    acsStats = await Promise.race([
      getAggregatedAcsStats(),
      new Promise(resolve => setTimeout(() => resolve(cachedAcsStats), 1000))
    ]);
  } catch (_) {}

  const hostTotalMem = os.totalmem();
  const hostFreeMem = os.freemem();
  const hostUsedMem = hostTotalMem - hostFreeMem;
  const pppoe = summarizePppoe(null, null, {
    connected: false,
    routerId: roles && roles.pppoe ? roles.pppoe.id : effectiveRouterId,
    routerName: roles && roles.pppoe ? roles.pppoe.name : routerName
  });
  const hotspot = summarizeHotspot(null, null, {
    configured: Boolean(roles && roles.voucher),
    connected: false,
    routerId: roles && roles.voucher ? roles.voucher.id : null,
    routerName: roles && roles.voucher ? roles.voucher.name : null
  });

  return {
    ok: false,
    success: false,
    offline: true,
    warning,
    timestamp: now,
    routers: roles || { pppoe: null, voucher: null },
    router: {
      id: effectiveRouterId,
      boardName: routerName,
      model: 'RouterBOARD',
      version: '-',
      architecture: '-',
      cpuType: 'CPU',
      cpuCount: 1,
      cpuFrequency: 0,
      cpuLoad: 0,
      totalMemory: 0,
      freeMemory: 0,
      usedMemory: 0,
      memoryPercent: 0,
      totalHdd: 0,
      freeHdd: 0,
      usedHdd: 0,
      hddPercent: 0,
      uptime: '-',
      voltage: null,
      temperature: null
    },
    traffic: {
      wanInterface: null,
      wanRxBps: 0,
      wanTxBps: 0,
      wanRxMbps: 0,
      wanTxMbps: 0,
      totalRxBps: 0,
      totalTxBps: 0,
      totalRxMbps: 0,
      totalTxMbps: 0,
      wan: null,
      pppoe: null,
      hotspot: null,
      voucher: null,
      total: null,
      history: []
    },
    interfaces: [],
    clients: {
      pppoe,
      hotspot,
      voucher: hotspot,
      billing: customerStats
    },
    acs: acsStats,
    security: { blockedCount: cachedBlockedCount || 0 },
    server: {
      nodeVersion: process.version,
      hostUptime: Math.round(os.uptime()),
      hostMemPercent: Number(((hostUsedMem / hostTotalMem) * 100).toFixed(1)),
      hostMemoryUsedMb: Math.round(hostUsedMem / (1024 * 1024)),
      hostMemoryTotalMb: Math.round(hostTotalMem / (1024 * 1024)),
      loadAvg: os.loadavg().map(n => Number(n.toFixed(2)))
    }
  };
}

/**
 * Gather complete real-time NOC metrics.
 * Tampilan utama (board/health/interface/WAN) mengikuti router terpilih;
 * angka PPPoE selalu dari MikroTik PPPoE dan angka Voucher/Hotspot selalu
 * dari MikroTik Voucher, apa pun router yang sedang dipilih/dirotasi.
 */
async function getNocData(routerId = null, isUserRequest = true) {
  if (isUserRequest) lastClientActivityTime = Date.now();
  const effectiveRouterId = (routerId && routerId !== 'null' && routerId !== 'settings' && routerId !== 'settings_json')
    ? (isNaN(Number(routerId)) ? routerId : Number(routerId))
    : 'settings_json';

  const now = Date.now();
  if (cachedData && cachedData._routerId === String(effectiveRouterId) &&
      (now - lastFetchTime < CACHE_TTL_MS)) {
    return cachedData.payload;
  }

  let settings = {};
  try { settings = getSettings() || {}; } catch (_) {}
  const allRouters = getNocRouters();
  const roles = resolveRouterRoles(allRouters, settings, effectiveRouterId, getRouterUsageHints());
  const pppoeId = roles.pppoe ? roles.pppoe.id : effectiveRouterId;
  const voucherId = roles.voucher ? roles.voucher.id : null;

  // Kebutuhan query per router (digabung bila router yang sama).
  const needsByRouter = new Map();
  const addNeeds = (id, keys) => {
    if (id === null || id === undefined) return;
    const k = String(id);
    if (!needsByRouter.has(k)) needsByRouter.set(k, { id, needs: new Set() });
    for (const key of keys) needsByRouter.get(k).needs.add(key);
  };
  addNeeds(effectiveRouterId, ['resource', 'health', 'interfaces', 'routes']);
  addNeeds(pppoeId, ['interfaces', 'routes', 'pppActive', 'pppSecrets']);
  addNeeds(voucherId, ['interfaces', 'hotspotActive', 'hotspotUsers', 'hotspotServers']);

  const bundles = new Map();
  await Promise.all([...needsByRouter.values()].map(async ({ id, needs }) => {
    bundles.set(String(id), await fetchRouterBundle(id, [...needs]));
  }));
  const mainBundle = bundles.get(String(effectiveRouterId));
  const pppoeBundle = bundles.get(String(pppoeId));
  const voucherBundle = voucherId !== null ? bundles.get(String(voucherId)) : null;

  const anyConnected = [...bundles.values()].some(b => b.connected);
  if (!anyConnected) {
    const errMsg = (mainBundle && mainBundle.error) || 'router tidak terjangkau';
    logger.error(`[NOC Service] Failed to fetch data: ${errMsg}`);
    if (cachedData && cachedData.payload && cachedData.payload.ok !== false &&
        cachedData._routerId === String(effectiveRouterId)) {
      return {
        ...cachedData.payload,
        ok: false,
        offline: true,
        cached: true,
        warning: `Koneksi MikroTik terputus: ${errMsg}`
      };
    }
    const offlinePayload = await buildOfflinePayload(
      effectiveRouterId, new Error(errMsg), roles);
    cachedData = { _routerId: String(effectiveRouterId), payload: offlinePayload };
    lastFetchTime = Date.now();
    return offlinePayload;
  }

  const warnings = [];
  if (mainBundle && !mainBundle.connected) {
    warnings.push(`Router utama belum terhubung: ${mainBundle.error}`);
  }
  if (pppoeBundle && !pppoeBundle.connected && String(pppoeId) !== String(effectiveRouterId)) {
    warnings.push(`MikroTik PPPoE belum terhubung: ${pppoeBundle.error}`);
  }
  if (!roles.voucher) {
    warnings.push('MikroTik Voucher belum terkonfigurasi');
  } else if (voucherBundle && !voucherBundle.connected) {
    warnings.push(`MikroTik Voucher belum terhubung: ${voucherBundle.error}`);
  }

  // --- Router utama: resource + health ---
  const resourceRes = mainBundle && mainBundle.results.resource;
  const res = resourceRes && resourceRes.ok && resourceRes.data.length
    ? resourceRes.data[0] : null;
  const cpuLoad = res ? toCount(firstDefined(res, ['cpu-load', 'cpuLoad', 'cpu'])) : 0;
  const totalMem = res ? toCount(firstDefined(res, ['total-memory', 'totalMemory'])) : 0;
  const freeMem = res ? toCount(firstDefined(res, ['free-memory', 'freeMemory'])) : 0;
  const usedMem = Math.max(0, totalMem - freeMem);
  const memPercent = totalMem > 0 ? Number(((usedMem / totalMem) * 100).toFixed(1)) : 0;
  const totalHdd = res ? toCount(firstDefined(res, ['total-hdd-space', 'totalHddSpace'])) : 0;
  const freeHdd = res ? toCount(firstDefined(res, ['free-hdd-space', 'freeHddSpace'])) : 0;
  const usedHdd = Math.max(0, totalHdd - freeHdd);
  const hddPercent = totalHdd > 0 ? Number(((usedHdd / totalHdd) * 100).toFixed(1)) : 0;

  const healthRes = mainBundle && mainBundle.results.health;
  const health = parseHealth(healthRes && healthRes.ok ? healthRes.data : []);

  // --- Interface per router (rate dihitung per router, tidak dicampur) ---
  const mainIfaces = bundleInterfaces(mainBundle, now);
  const pppoeIfaces = String(pppoeId) === String(effectiveRouterId)
    ? mainIfaces : bundleInterfaces(pppoeBundle, now);
  const voucherIfaces = voucherBundle ? bundleInterfaces(voucherBundle, now)
    : { formatted: [], wanName: null };

  // WAN dari MikroTik PPPoE (uplink utama); bila router utama adalah
  // MikroTik PPPoE, sama dengan interface matrix yang ditampilkan.
  const wanIface = pppoeIfaces.wanName
    ? pppoeIfaces.formatted.find(i => i.name === pppoeIfaces.wanName) : null;
  const wanTraffic = wanIface
    ? trafficShape(wanIface.name, wanIface.rxSpeedBps, wanIface.txSpeedBps,
        { rateKnown: wanIface.rateKnown })
    : null;

  // History hanya sampel WAN nyata (rate terhitung dari delta counter).
  const historyKey = String(pppoeId);
  let history = trafficWaveHistory.get(historyKey);
  if (!history) {
    history = [];
    trafficWaveHistory.set(historyKey, history);
  }
  if (wanTraffic && wanTraffic.rateKnown) {
    const lastPoint = history[history.length - 1];
    if (!lastPoint || (now - lastPoint.time >= 1500)) {
      history.push({
        time: now,
        label: new Date(now).toTimeString().slice(0, 8),
        rxMbps: wanTraffic.rxMbps,
        txMbps: wanTraffic.txMbps
      });
      if (history.length > MAX_HISTORY_POINTS) history.shift();
    }
  }

  // --- Klien: PPPoE dari MikroTik PPPoE, Voucher dari MikroTik Voucher ---
  const pppoeClients = summarizePppoe(
    pppoeBundle ? pppoeBundle.results.pppActive : null,
    pppoeBundle ? pppoeBundle.results.pppSecrets : null,
    {
      connected: Boolean(pppoeBundle && pppoeBundle.connected),
      routerId: pppoeId,
      routerName: roles.pppoe ? roles.pppoe.name : null
    }
  );
  const hotspotClients = summarizeHotspot(
    voucherBundle ? voucherBundle.results.hotspotActive : null,
    voucherBundle ? voucherBundle.results.hotspotUsers : null,
    {
      configured: Boolean(roles.voucher),
      connected: Boolean(voucherBundle && voucherBundle.connected),
      routerId: voucherId,
      routerName: roles.voucher ? roles.voucher.name : null
    }
  );

  // --- Traffic terpisah: WAN / PPPoE / Voucher (total = WAN, bukan
  // penjumlahan semua interface yang mencampur arah dan peran) ---
  const pppoeTr = pppoeBundle && pppoeBundle.connected
    ? pppoeTraffic(pppoeIfaces.formatted, pppoeClients.sessions) : null;
  const hotspotServersRes = voucherBundle && voucherBundle.results.hotspotServers;
  const voucherTr = voucherBundle && voucherBundle.connected
    ? hotspotTraffic(voucherIfaces.formatted,
        hotspotServersRes && hotspotServersRes.ok ? hotspotServersRes.data : [])
    : null;

  const acsStats = await getAggregatedAcsStats();

  let customerStats = { total: 0, active: 0, suspended: 0 };
  let securityStats = { blockedCount: 0 };
  try {
    const cRows = db.prepare('SELECT status, COUNT(*) as c FROM customers GROUP BY status').all();
    for (const r of cRows) {
      customerStats.total += r.c;
      if (r.status === 'active') customerStats.active += r.c;
      if (r.status === 'suspended' || r.status === 'isolated') customerStats.suspended += r.c;
    }
    try {
      if (now - lastBlockedCountCheck > 30000) {
        const secRow = db.prepare("SELECT COUNT(*) as c FROM audit_trail WHERE action LIKE '%BLOCK%' OR action LIKE '%BRUTE%'").get();
        if (secRow) cachedBlockedCount = secRow.c;
        lastBlockedCountCheck = now;
      }
      securityStats.blockedCount = cachedBlockedCount;
    } catch (_) {}
  } catch (dbErr) {
    logger.debug(`[NOC Service] DB query error: ${dbErr.message}`);
  }

  const hostTotalMem = os.totalmem();
  const hostFreeMem = os.freemem();
  const hostUsedMem = hostTotalMem - hostFreeMem;

  const mainRouterName = (allRouters.find(r => String(r.id) === String(effectiveRouterId)) || {}).name;
  const payload = {
    ok: Boolean(mainBundle && mainBundle.connected),
    offline: !(mainBundle && mainBundle.connected),
    warning: warnings.length ? warnings.join(' • ') : null,
    timestamp: now,
    routers: roles,
    router: {
      id: effectiveRouterId,
      name: mainRouterName || null,
      boardName: res ? String(res['board-name'] || res.boardName || mainRouterName || 'MikroTik')
        : (mainRouterName || 'MikroTik'),
      model: res ? String(res['model'] || res.model || res['board-name'] || 'RouterBOARD') : 'RouterBOARD',
      version: res ? String(res['version'] || res.version || 'RouterOS') : 'RouterOS',
      architecture: res ? String(res['architecture-name'] || res.architectureName || '-') : '-',
      cpuType: res ? String(res['cpu'] || res.cpu || 'CPU') : 'CPU',
      cpuCount: res ? toCount(firstDefined(res, ['cpu-count', 'cpuCount'])) || 1 : 1,
      cpuFrequency: res ? toCount(firstDefined(res, ['cpu-frequency', 'cpuFrequency'])) : 0,
      cpuLoad,
      totalMemory: totalMem,
      freeMemory: freeMem,
      usedMemory: usedMem,
      memoryPercent: memPercent,
      totalHdd,
      freeHdd,
      usedHdd,
      hddPercent,
      uptime: res ? String(res['uptime'] || res.uptime || '00:00:00') : '00:00:00',
      voltage: health.voltage,
      temperature: health.temperature,
      voltageSource: health.voltageSource,
      temperatureSource: health.temperatureSource
    },
    traffic: {
      wanInterface: wanTraffic ? wanTraffic.interface : null,
      wanRxBps: wanTraffic ? wanTraffic.rxBps : 0,
      wanTxBps: wanTraffic ? wanTraffic.txBps : 0,
      wanRxMbps: wanTraffic ? wanTraffic.rxMbps : 0,
      wanTxMbps: wanTraffic ? wanTraffic.txMbps : 0,
      // Total internet = WAN. Penjumlahan semua interface mencampur
      // WAN+LAN+sesi PPPoE+hotspot dan menghitung byte yang sama berkali-kali.
      totalRxBps: wanTraffic ? wanTraffic.rxBps : 0,
      totalTxBps: wanTraffic ? wanTraffic.txBps : 0,
      totalRxMbps: wanTraffic ? wanTraffic.rxMbps : 0,
      totalTxMbps: wanTraffic ? wanTraffic.txMbps : 0,
      wan: wanTraffic,
      pppoe: pppoeTr,
      hotspot: voucherTr,
      voucher: voucherTr,
      total: wanTraffic,
      history: history.slice()
    },
    interfaces: mainIfaces.formatted,
    clients: {
      pppoe: pppoeClients,
      hotspot: hotspotClients,
      voucher: hotspotClients,
      billing: customerStats
    },
    acs: acsStats,
    security: securityStats,
    server: {
      nodeVersion: process.version,
      hostUptime: Math.round(os.uptime()),
      hostMemPercent: Number(((hostUsedMem / hostTotalMem) * 100).toFixed(1)),
      hostMemoryUsedMb: Math.round(hostUsedMem / (1024 * 1024)),
      hostMemoryTotalMb: Math.round(hostTotalMem / (1024 * 1024)),
      loadAvg: os.loadavg().map(n => Number(n.toFixed(2)))
    }
  };

  cachedData = { _routerId: String(effectiveRouterId), payload };
  lastFetchTime = now;
  return payload;
}

// Background sampler so traffic history is always warm and accurate while NOC is active
let backgroundSamplerStarted = false;
function ensureBackgroundSampler() {
  if (backgroundSamplerStarted) return;
  backgroundSamplerStarted = true;
  setInterval(async () => {
    const now = Date.now();
    if (now - lastClientActivityTime > 2 * 60 * 1000) return;
    try {
      await getNocData('settings_json', false);
    } catch (_) {}
  }, 2500);
}
ensureBackgroundSampler();

module.exports = {
  getNocRouters,
  getNocData,
  // Diekspor untuk uji fixture lokal (fungsi murni, tanpa jaringan).
  _internals: {
    toBool,
    parseNumeric,
    parseHealth,
    classifyInterface,
    detectWanInterface,
    summarizePppoe,
    summarizeHotspot,
    parseOpticalRx,
    evaluateOnt,
    resolveRouterRoles,
    formatInterfaces,
    pppoeTraffic,
    hotspotTraffic,
    settle
  }
};
