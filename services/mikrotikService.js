const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { RouterOSClient } = require('routeros-client');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const db = require('../config/database');
const { normalizeHotspotUser, normalizeHotspotActive } = require('../utils/hotspotUserList');
const { resolveVoucherRouterId, resolveVoucherPppoeRouters } = require('../utils/voucherRouterGuard');

// Runtime patches for node-routeros under RouterOS v7, termasuk
// balasan "!empty" (hasil kosong) yang dulu ditolak sebagai
// unknown reply dan menggagalkan Hapus Permanen pelanggan.
// Rincian + fixture: utils/mikrotikChannelPatch.js,
// tests/hapus-permanen-empty-reply-20261228.test.js.
try {
  const { Channel } = require('node-routeros/dist/Channel');
  const { Receiver } = require('node-routeros/dist/connector/Receiver');
  const { RosException } = require('node-routeros/dist/RosException');
  const { applyMikrotikChannelPatches } = require('../utils/mikrotikChannelPatch');
  applyMikrotikChannelPatches({ Channel, Receiver, RosException, logger });
} catch (e) {
  logger.error(`[MikroTik Patch] Failed to apply runtime patches: ${e.message}`);
}

const connectionProbeCache = new Map();
const listCache = new Map();
// Daftar hotspot user bisa ribuan (5100+): cache 10 detik + satu fetch
// bersama untuk poll bersamaan, supaya halaman/auto-refresh tidak
// menanya MikroTik Voucher berulang-ulang sampai macet. Mutasi user
// menghapus cache ini (invalidateHotspotUsersCache).
const hotspotUsersCache = new Map(); // key -> { ts, data }
const hotspotUsersPending = new Map(); // key -> Promise
const hotspotSummaryCache = new Map();
const hotspotSummaryPending = new Map();
const mikhmonReportCache = new Map();
const mikhmonReportPending = new Map();
const HOTSPOT_USERS_CACHE_MS = 10000;
function invalidateHotspotUsersCache(routerId) {
  hotspotUsersCache.delete(cacheKey(routerId, 'hotspotUsers'));
}

// CACHE DISABLED untuk data yang selalu akurat
const CACHE_ENABLED = false; // Set false untuk disable cache

function cacheKey(routerId, name) {
  const rid = routerId == null || String(routerId).trim() === '' ? 'default' : String(routerId).trim();
  return `${name}:${rid}`;
}

/**
 * Penjaga MikroTik Voucher (Imam): voucher bisa dipilih ke MikroTik
 * Voucher mana pun, default aman Voucher utama, dan MikroTik PPPoE
 * hanya terpilih sesudah peringatan + konfirmasi jelas.
 */
function voucherRouterContext() {
  let routers = [];
  try { routers = db.prepare('SELECT id, name, description, is_active FROM routers').all() || []; } catch (_) {}
  let settings = {};
  try { settings = getSettingsWithCache() || {}; } catch (_) {}
  const voucherRouterIds = new Set();
  const pppoeRouterIds = new Set();
  const collect = (sql, set) => {
    try {
      for (const row of db.prepare(sql).all()) {
        if (row.router_id !== null && row.router_id !== undefined) set.add(String(row.router_id));
      }
    } catch (_) {}
  };
  collect('SELECT DISTINCT router_id FROM voucher_packages WHERE router_id IS NOT NULL', voucherRouterIds);
  collect('SELECT DISTINCT router_id FROM voucher_batches WHERE router_id IS NOT NULL', voucherRouterIds);
  collect('SELECT DISTINCT router_id FROM vouchers WHERE router_id IS NOT NULL', voucherRouterIds);
  collect("SELECT DISTINCT router_id FROM customers WHERE router_id IS NOT NULL AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''", pppoeRouterIds);
  return { routers, settings, usage: { voucherRouterIds, pppoeRouterIds } };
}
function lockedVoucherRouterId(requestedId, opts) {
  return resolveVoucherRouterId(requestedId, voucherRouterContext(), opts);
}
function voucherRouterInfo() {
  const ctx = voucherRouterContext();
  const r = resolveVoucherPppoeRouters(ctx.routers, ctx.settings, ctx.usage);
  return {
    voucherRouter: r.voucher, pppoeRouter: r.pppoe,
    voucherRouters: r.voucherRouters, pppoeRouters: r.pppoeRouters,
    unknownRouters: r.unknownRouters
  };
}

function getCachedList(key, ttlMs) {
  if (!CACHE_ENABLED) return null; // Skip cache jika disabled
  const hit = listCache.get(key);
  if (!hit) return null;
  const age = Date.now() - Number(hit.ts || 0);
  if (age >= Math.max(0, Number(ttlMs) || 0)) return null;
  return hit.data;
}

function setCachedList(key, data) {
  if (!CACHE_ENABLED) return; // Skip cache jika disabled
  listCache.set(key, { ts: Date.now(), data });
}

function clearCachedByPrefix(prefix) {
  for (const k of listCache.keys()) {
    if (String(k).startsWith(prefix)) listCache.delete(k);
  }
}

// Cache peta sesi aktif untuk halaman Pelanggan: 20 detik segar,
// sesudah itu data lama boleh tampil berlabel basi sambil satu
// refresh latar berjalan (stale-while-revalidate), maksimal
// 2 menit. Lewat 2 menit / sesudah invalidasi aksi, ketiadaan
// sesi tidak boleh disimpulkan terputus: hasil kosong berlabel
// expired/incomplete. Generasi mencegah refresh yang mulai
// sebelum isolir/buka/putus/edit menimpa keadaan sesudah aksi.
const ACTIVE_SESSIONS_FRESH_MS = 20000;
const ACTIVE_SESSIONS_STALE_MS = 120000;
function createActiveSessionsCache(opts = {}) {
  const freshMs = Math.max(0, Number(opts.freshMs ?? ACTIVE_SESSIONS_FRESH_MS) || 0);
  const staleMs = Math.max(freshMs,
    Number(opts.staleMs ?? ACTIVE_SESSIONS_STALE_MS) || 0);
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  // state.sources: key `${routerId}:${type}` -> {routerId,type,ts,data:Map}
  // Hasil sebagian hanya mengganti sumber yang berhasil; sumber
  // gagal mempertahankan data+umur lamanya (tidak reset umur).
  let state = null;
  let pending = null;
  let generation = 0;
  let lastFailureAt = null;
  let lastForceDoneAt = null;
  const failureRetryMs = Math.max(0,
    Number(opts.failureRetryMs ?? 10000) || 0);
  const forceMinIntervalMs = Math.max(0,
    Number(opts.forceMinIntervalMs ?? 2000) || 0);

  function buildMap(refreshing) {
    const now = nowFn();
    const out = new Map();
    const sourcesMeta = [];
    let oldestTs = null;
    let anyStale = false;
    let anyExpired = false;
    const typeOk = { pppoe: null, hotspot: null };
    if (state) {
      for (const src of state.sources.values()) {
        const ageMs = Math.max(0, now - src.ts);
        const expiredSrc = ageMs > staleMs;
        const failedSrc = Boolean(state.failed && state.failed.has(src.key));
        sourcesMeta.push({ routerId: src.routerId, type: src.type,
          ok: !failedSrc && !expiredSrc, ageMs, fetchedAt: src.ts,
          sessionCount: expiredSrc ? 0 : src.data.size });
        if (oldestTs === null || src.ts < oldestTs) oldestTs = src.ts;
        if (ageMs > freshMs) anyStale = true;
        if (expiredSrc) anyExpired = true;
        if (!expiredSrc) {
          for (const [uname, session] of src.data.entries()) {
            const prev = out.get(uname);
            if (!prev) {
              out.set(uname, { ...session, candidates: [session],
                ambiguous: Boolean(session.ambiguous) });
            } else {
              prev.candidates.push(session);
              if (String(prev.routerId) !== String(session.routerId) ||
                  prev.type !== session.type) prev.ambiguous = true;
            }
          }
        }
      }
      if (state.failed) {
        for (const f of state.failed.values()) {
          if (!state.sources.has(f.key)) {
            sourcesMeta.push({ routerId: f.routerId, type: f.type,
              ok: false, ageMs: null, fetchedAt: null, sessionCount: 0 });
          }
        }
      }
      for (const type of ['pppoe', 'hotspot']) {
        const rel = sourcesMeta.filter((m) => m.type === type);
        typeOk[type] = rel.length ? rel.every((m) => m.ok) : null;
      }
    }
    const incomplete = !state || state.unknownRouters > 0 ||
      Boolean(state.failed && state.failed.size) || anyExpired ||
      state.sources.size === 0;
    out.stale = Boolean(state && (anyStale || incomplete && oldestTs !== null &&
      now - oldestTs > freshMs));
    out.expired = Boolean(!state || state.sources.size === 0 ||
      (oldestTs !== null && now - oldestTs > staleMs &&
       sourcesMeta.every((m) => !m.ok)));
    out.incomplete = incomplete;
    out.ageMs = oldestTs === null ? null : Math.max(0, now - oldestTs);
    out.fetchedAt = oldestTs;
    out.refreshing = Boolean(refreshing);
    out.sources = sourcesMeta;
    out.completePppoe = typeOk.pppoe;
    out.completeHotspot = typeOk.hotspot;
    out.unknownRouters = state ? state.unknownRouters : 0;
    return out;
  }
  function emptyUnknown(ageMs, fetchedAt) {
    const out = new Map();
    out.stale = true; out.expired = true; out.incomplete = true;
    out.ageMs = ageMs == null ? null : Math.max(0, Number(ageMs) || 0);
    out.fetchedAt = fetchedAt == null ? null : fetchedAt;
    out.refreshing = false; out.sources = [];
    out.completePppoe = null; out.completeHotspot = null;
    out.unknownRouters = state ? state.unknownRouters : 0;
    return out;
  }
  function oldestAge(now) {
    if (!state || !state.sources.size) return null;
    let oldest = null;
    for (const src of state.sources.values()) {
      if (oldest === null || src.ts < oldest) oldest = src.ts;
    }
    return Math.max(0, now - oldest);
  }
  function applyResult(result, fetchedAt) {
    // Bentuk lama {data:Map, complete} tetap didukung fixture.
    if (result && result.data instanceof Map && !Array.isArray(result.sources)) {
      if (!result.complete && state && state.legacyComplete &&
          fetchedAt - state.legacyTs <= staleMs) {
        lastFailureAt = fetchedAt;
        return buildMap(false);
      }
      const data = new Map();
      for (const [uname, session] of result.data.entries()) {
        data.set(String(uname).toLowerCase(),
          session && typeof session === 'object' ? session : { username: uname });
      }
      state = { sources: new Map([['legacy:pppoe', {
        key: 'legacy:pppoe', routerId: null, type: 'pppoe',
        ts: fetchedAt, data }]]),
        failed: result.complete ? new Map() : new Map([['legacy:pppoe',
          { key: 'legacy:pppoe', routerId: null, type: 'pppoe' }]]),
        unknownRouters: 0, legacyComplete: Boolean(result.complete),
        legacyTs: fetchedAt };
      // Data lengkap lama yang dipertahankan di atas tidak
      // ditandai incomplete; bentuk lama sebagian tanpa data
      // lama memang incomplete.
      if (result.complete) lastFailureAt = null;
      else lastFailureAt = fetchedAt;
      const map = buildMap(false);
      if (!result.complete && state.legacyComplete) map.incomplete = false;
      return map;
    }
    const sources = result && Array.isArray(result.sources)
      ? result.sources : [];
    const nextSources = state ? new Map(state.sources) : new Map();
    const failed = new Map();
    let anyOk = false;
    for (const src of sources) {
      const key = String(src.key || `${src.routerId}:${src.type}`);
      if (src.ok) {
        anyOk = true;
        const data = new Map();
        for (const session of (Array.isArray(src.sessions) ? src.sessions : [])) {
          const uname = String(session.username || '').trim().toLowerCase();
          if (uname) data.set(uname, session);
        }
        nextSources.set(key, { key, routerId: src.routerId ?? null,
          type: src.type, ts: fetchedAt, data });
      } else {
        failed.set(key, { key, routerId: src.routerId ?? null, type: src.type });
        // Sumber gagal: data lama dipertahankan dengan ts lama.
      }
    }
    // Router yang sudah tidak aktif/peran berubah: sumber lama
    // yang tidak lagi diharapkan dibuang agar tidak basi selamanya.
    if (sources.length) {
      const expected = new Set(sources.map((src) =>
        String(src.key || `${src.routerId}:${src.type}`)));
      for (const key of [...nextSources.keys()]) {
        if (!expected.has(key)) nextSources.delete(key);
      }
    }
    state = { sources: nextSources, failed,
      unknownRouters: Math.max(0, Number(result && result.unknownRouters) || 0),
      legacyComplete: false, legacyTs: null };
    lastFailureAt = (failed.size || state.unknownRouters) ? fetchedAt : null;
    if (!anyOk && !nextSources.size) {
      return emptyUnknown(null, fetchedAt);
    }
    return buildMap(false);
  }
  function startRefresh(fetchFn, isForce) {
    const gen = generation;
    const promise = (async () => {
      try {
        const result = await fetchFn();
        if (gen !== generation) return null;
        const map = applyResult(result, nowFn());
        if (isForce) lastForceDoneAt = nowFn();
        return { map, gen };
      } catch (_) {
        if (gen !== generation) return null;
        lastFailureAt = nowFn();
        if (isForce) lastForceDoneAt = nowFn();
        const age = oldestAge(nowFn());
        if (state && age !== null && age <= staleMs) {
          const map = buildMap(false);
          map.stale = true;
          return { map, gen };
        }
        return { map: emptyUnknown(age, null), gen };
      } finally {
        if (pending && pending.gen === gen) pending = null;
      }
    })();
    pending = { gen, promise };
    promise.catch(() => {});
    return promise;
  }
  async function get(forceRefresh, fetchFn) {
    for (;;) {
      const now = nowFn();
      const ageMs = oldestAge(now);
      const hasUsable = Boolean(state && state.sources.size &&
        ageMs !== null && ageMs <= staleMs);
      if (!forceRefresh && hasUsable && ageMs <= freshMs &&
          !(state.failed && state.failed.size) && !state.unknownRouters) {
        return buildMap(Boolean(pending));
      }
      if (!forceRefresh && hasUsable) {
        if (pending && pending.gen === generation) return buildMap(true);
        if (lastFailureAt !== null &&
            now - lastFailureAt < failureRetryMs) {
          return buildMap(false);
        }
        if (ageMs <= freshMs) return buildMap(false);
        if (!pending) startRefresh(fetchFn, false);
        return buildMap(true);
      }
      if (!forceRefresh && !pending && lastFailureAt !== null &&
          now - lastFailureAt < failureRetryMs) {
        return emptyUnknown(now - lastFailureAt, lastFailureAt);
      }
      // Force beruntun tidak menghajar MikroTik tanpa batas.
      if (forceRefresh && !pending && hasUsable &&
          lastForceDoneAt !== null &&
          now - lastForceDoneAt < forceMinIntervalMs) {
        return buildMap(false);
      }
      if (pending) {
        const waited = await pending.promise.catch(() => null);
        if (pending) continue;
        if (waited && waited.gen === generation) return waited.map;
        continue;
      }
      const done = await startRefresh(fetchFn, Boolean(forceRefresh));
      if (done && done.gen === generation) return done.map;
    }
  }
  function invalidate() {
    generation++;
    state = null;
    lastFailureAt = null;
    lastForceDoneAt = null;
  }
  return {
    get, invalidate,
    peek: () => state ? buildMap(Boolean(pending))
      : emptyUnknown(null, null),
    _state: () => ({ generation, hasState: Boolean(state),
      ts: state && state.sources.size
        ? Math.min(...[...state.sources.values()].map((x) => x.ts)) : null,
      complete: state ? !(state.failed && state.failed.size) &&
        !state.unknownRouters : null,
      pending: Boolean(pending) })
  };
}
const activeSessionsCache = createActiveSessionsCache();
function invalidateActiveSessionsMapCache() {
  activeSessionsCache.invalidate();
}

// Anti-spam log + negative cache untuk poll monitoring (10 detik sekali,
// CACHE_ENABLED=false). Router/menu yang sedang gagal tidak boleh
// menulis error yang sama tiap poll dan tidak boleh ditanya ulang
// terus-menerus: kegagalan diingat sebentar, log cukup sekali per menit.
const failureCache = new Map(); // key -> { until, message }
const FAILURE_CACHE_MS = 30000;
const lastLogAt = new Map(); // key -> timestamp
function logThrottled(key, level, message, windowMs = 60000) {
  const now = Date.now();
  if (now - (lastLogAt.get(key) || 0) < windowMs) return false;
  lastLogAt.set(key, now);
  const fn = typeof logger[level] === 'function' ? logger[level] : logger.warn;
  fn.call(logger, message);
  return true;
}
function cachedFailure(key) {
  const hit = failureCache.get(key);
  if (hit && Date.now() < hit.until) return hit;
  if (hit) failureCache.delete(key);
  return null;
}
function rememberFailure(key, err, ttlMs) {
  const ttl = ttlMs === undefined || ttlMs === null
    ? FAILURE_CACHE_MS : Math.max(0, Number(ttlMs) || 0);
  failureCache.set(key, {
    until: Date.now() + ttl,
    message: err && err.message ? err.message : String(err)
  });
}

function withTimeout(promise, timeoutMs, label) {
  const ms = Math.max(200, Number(timeoutMs) || 0);
  if (!ms) return promise;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => {
        clearTimeout(t);
        reject(new Error(`Timeout ${ms}ms${label ? `: ${label}` : ''}`));
      }, ms);
    })
  ]);
}

async function canConnectTcp(host, port, timeoutMs = 1200) {
  const h = String(host || '').trim();
  const p = Number(port) || 0;
  if (!h || !p) return false;
  return await new Promise((resolve) => {
    const socket = net.connect({ host: h, port: p });
    const done = (ok) => {
      try { socket.destroy(); } catch {}
      resolve(Boolean(ok));
    };
    socket.setTimeout(Math.max(200, Number(timeoutMs) || 1200));
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function resolveIpv4(hostname) {
  const host = String(hostname || '').trim();
  if (!host) return '';
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return host;

  if (dns.promises && typeof dns.promises.lookup === 'function') {
    const res = await dns.promises.lookup(host, { family: 4 });
    return res && res.address ? String(res.address) : '';
  }

  return await new Promise((resolve, reject) => {
    dns.lookup(host, { family: 4 }, (err, address) => {
      if (err) return reject(err);
      resolve(String(address || ''));
    });
  });
}

function toKebabCase(key) {
  const s = String(key || '').trim();
  if (!s) return s;
  if (s.includes('-') || s.startsWith('.') || s.startsWith('=') || s.startsWith('?')) return s;
  return s.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
}

function toCamelCaseKey(key) {
  return String(key || '').replace(/-([a-z0-9])/g, (_, c) => String(c).toUpperCase());
}

function augmentRow(row) {
  if (!row || typeof row !== 'object') return row;
  for (const [k, v] of Object.entries(row)) {
    if (!k || k.startsWith('.') || k.includes('-') === false) continue;
    const camel = toCamelCaseKey(k);
    if (camel && row[camel] === undefined) row[camel] = v;
  }
  return row;
}

class MenuAdapter {
  constructor(api, basePath, filters = []) {
    this.api = api;
    this.basePath = basePath;
    this.filters = filters;
  }

  where(keyOrObj, value) {
    const next = [...this.filters];
    if (keyOrObj && typeof keyOrObj === 'object') {
      for (const [k, v] of Object.entries(keyOrObj)) next.push(this.#toQueryWord(k, v));
    } else {
      next.push(this.#toQueryWord(keyOrObj, value));
    }
    return new MenuAdapter(this.api, this.basePath, next);
  }

  async get() {
    const words = [`${this.basePath}/print`, ...this.filters];
    const res = await this.api.send(words);
    return Array.isArray(res) ? res.map(augmentRow) : [];
  }

  // Respons bukan array TIDAK boleh jadi daftar kosong sukses:
  // pemanggil status wajib membedakan gagal vs benar-benar kosong.
  async getStrict() {
    const words = [`${this.basePath}/print`, ...this.filters];
    const res = await this.api.send(words);
    if (!Array.isArray(res)) {
      throw new Error(`Respons MikroTik ${this.basePath} tidak valid`);
    }
    return res.map(augmentRow);
  }

  async getOnly() {
    const rows = await this.get();
    return rows && rows.length ? rows[0] : null;
  }

  async add(data) {
    const words = [`${this.basePath}/add`, ...this.#toSetWords(data)];
    const res = await this.api.send(words);
    return res;
  }

  async set(data, id) {
    const rid = String(id || '').trim();
    const words = [`${this.basePath}/set`, `=.id=${rid}`, ...this.#toSetWords(data)];
    const res = await this.api.send(words);
    return res;
  }

  async remove(id) {
    const rid = String(id || '').trim();
    const words = [`${this.basePath}/remove`, `=.id=${rid}`];
    const res = await this.api.send(words);
    return res;
  }

  async update(data) {
    const rows = await this.get();
    for (const r of rows) {
      const rid = String(r?.['.id'] || '').trim();
      if (!rid) continue;
      await this.set(data, rid);
    }
    return [];
  }

  async exec(command, params) {
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('Command is required');
    const path = this.basePath === '/' ? `/${cmd}` : `${this.basePath}/${cmd}`;
    const words = [path, ...this.#toSetWords(params)];
    return await this.api.send(words);
  }

  #toQueryWord(key, value) {
    const k = String(key || '').trim();
    const v = value === undefined || value === null ? '' : String(value);
    const kk = k === 'id' ? '.id' : toKebabCase(k);
    return `?${kk}=${v}`;
  }

  #toSetWords(data) {
    const out = [];
    if (!data || typeof data !== 'object') return out;
    for (const [kRaw, vRaw] of Object.entries(data)) {
      if (vRaw === undefined) continue;
      const k = String(kRaw || '').trim();
      if (!k) continue;
      const kk = k === 'id' ? '.id' : toKebabCase(k);
      const v = vRaw === null ? '' : String(vRaw);
      out.push(`=${kk}=${v}`);
    }
    return out;
  }
}

class ClientAdapter {
  constructor(api) {
    this.api = api;
  }

  menu(path) {
    const raw = String(path || '').trim();
    const normalized = raw
      ? ('/' + raw.replace(/^\/+/, '').replace(/\s+/g, '/').replace(/\/+$/g, ''))
      : '/';
    return new MenuAdapter(this.api, normalized);
  }
}

async function getConnection(routerId = null) {
  let host, port, user, password;

  if (routerId === 'settings_json' || routerId === 'settings') {
    const settings = getSettingsWithCache();
    host = settings.mikrotik_host;
    port = settings.mikrotik_port || 8728;
    user = settings.mikrotik_user;
    password = settings.mikrotik_password;
    logger.debug('[MikroTik] Using router from settings.json (explicitly requested)');
  } else if (routerId) {
    const router = db.prepare('SELECT * FROM routers WHERE id = ?').get(routerId);
    if (!router) throw new Error(`Router with ID ${routerId} not found`);
    host = router.host;
    port = router.port || 8728;
    user = router.user;
    password = router.password;
  } else {
    // Tidak ada routerId, coba cari router default dari database
    const defaultRouter = db.prepare('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    
    if (defaultRouter) {
      // Ada router aktif di database, gunakan itu
      host = defaultRouter.host;
      port = defaultRouter.port || 8728;
      user = defaultRouter.user;
      password = defaultRouter.password;
      logger.debug(`[MikroTik] Using default router from database: ${defaultRouter.name} (${defaultRouter.host})`);
    } else {
      // Fallback ke settings.json untuk backward compatibility
      const settings = getSettingsWithCache();
      host = settings.mikrotik_host;
      port = settings.mikrotik_port || 8728;
      user = settings.mikrotik_user;
      password = settings.mikrotik_password;
      logger.debug('[MikroTik] Using router from settings.json (no routers in database)');
    }
  }

  if (!host || !user) {
    throw new Error('MikroTik settings not configured');
  }

  const configuredPort = Number(port) || 8728;
  const tlsSetting = getSettingsWithCache().mikrotik_tls === true;
  const fallbackPort = configuredPort === 8728 ? 8729 : 8728;
  const candidates = configuredPort === fallbackPort ? [configuredPort] : [configuredPort, fallbackPort];
  const cacheKey = String(host);
  const now = Date.now();
  const cached = connectionProbeCache.get(cacheKey);
  if (cached && cached.failUntil && now < cached.failUntil) {
    const e = new Error(cached.failMessage || `Tidak bisa konek ke MikroTik ${host}:${configuredPort}.`);
    e.code = 'ECONNREFUSED';
    throw e;
  }
  let selectedPort = (cached && cached.okUntil && now < cached.okUntil && cached.port) ? Number(cached.port) : 0;
  if (!selectedPort) {
    for (const p of candidates) {
      const ok = await canConnectTcp(host, p, 1200);
      if (ok) {
        selectedPort = p;
        break;
      }
    }
    if (!selectedPort) {
      const failMessage = `Tidak bisa konek ke MikroTik ${host}:${configuredPort} (juga sudah coba ${fallbackPort}). Pastikan IP/port benar dan service API (8728) atau API-SSL (8729) aktif di MikroTik.`;
      connectionProbeCache.set(cacheKey, { port: 0, okUntil: 0, failUntil: now + 5000, failMessage });
      const e = new Error(failMessage);
      e.code = 'ECONNREFUSED';
      throw e;
    }
  }

  try {
    const useTls = selectedPort === 8729 || tlsSetting === true;
    const api = new RouterOSClient({
      host,
      port: selectedPort,
      user,
      password,
      tls: useTls ? { rejectUnauthorized: false } : false,
      timeout: 5000
    });

    // Attach defensive error listener to prevent unhandled 'error' events
    // from crashing the process when connection is refused or drops
    if (typeof api.on === 'function') {
      api.on('error', (err) => {
        logThrottled(`conn-event:${host}`, 'warn', `[MikroTik] Connection error event (${host}): ${err?.message || err}`);
      });
    }

    if (api.rosApi && typeof api.rosApi.on === 'function') {
      api.rosApi.on('error', (err) => {
        logThrottled(`conn-raw:${host}`, 'warn', `[MikroTik Raw API] Connection or parser error (${host}): ${err?.message || err}`);
      });
    }

    await api.connect();
    connectionProbeCache.set(cacheKey, { port: selectedPort, okUntil: Date.now() + 30000, failUntil: 0, failMessage: '' });
    
    // Adapt api so that it exposes the expected .send method and correct close logic
    api.send = async (words) => {
      if (!api.rosApi || typeof api.rosApi.write !== 'function') {
        throw new Error('MikroTik API connection is not established');
      }
      return await api.rosApi.write(words);
    };

    const originalClose = typeof api.close === 'function' ? api.close.bind(api) : null;
    api.close = async () => {
      try {
        if (originalClose) return await originalClose();
      } catch {}
      return undefined;
    };
    if (typeof api.disconnect !== 'function') api.disconnect = api.close;
    
    const client = new ClientAdapter(api);
    return { client, api };
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT') || msg.includes('EHOSTUNREACH')) {
      connectionProbeCache.set(cacheKey, {
        port: 0,
        okUntil: 0,
        failUntil: Date.now() + 5000,
        failMessage: `Tidak bisa konek ke MikroTik ${host}:${selectedPort}. ${msg}`
      });
    }
    logThrottled(`conn-fail:${host}`, 'warn', `Failed to connect to MikroTik (${host}): ${err?.message || err}`);
    throw err;
  }
}

async function checkConnection(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const identity = await conn.client.menu('/system/identity').getOnly();
    return Boolean(identity && (identity.name || identity['name']));
  } catch (e) {
    const msg = String(e?.message || '');
    if (msg.includes('not found')) throw e;
    return false;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getSystemIdentity(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const identity = await conn.client.menu('/system/identity').getOnly();
    return identity ? (identity.name || identity['name'] || 'MikroTik') : 'MikroTik';
  } catch (e) {
    return null;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getPppoeProfiles(routerId = null) {
  const ck = cacheKey(routerId, 'pppoeProfiles');
  const cached = getCachedList(ck, 15000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const start = Date.now();
    const raw = await conn.api.send([
      '/ppp/profile/print',
      '=.proplist=.id,name,local-address,remote-address,rate-limit'
    ]);
    const ms = Date.now() - start;
    if (ms > 1200) logger.warn(`[MikroTik] Slow /ppp/profile/print (${ms}ms)`);
    const results = Array.isArray(raw) ? raw.map(augmentRow) : [];
    const mapped = results.map(r => ({
      id: r['.id'] || r.id,
      name: r.name,
      localAddress: r.localAddress || r['local-address'] || '-',
      remoteAddress: r.remoteAddress || r['remote-address'] || '-',
      rateLimit: r.rateLimit || r['rate-limit'] || '-'
    }));
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    logger.error('Error getting PPPoE profiles:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getPppoeUsers(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Only get secrets for pppoe service
    const results = await conn.client.menu('/ppp/secret').where('service', 'pppoe').get();
    return results.map(r => ({
      id: r['.id'],
      name: r.name,
      password: r.password || '',
      profile: r.profile,
      disabled: r.disabled === 'true',
      // Audit 29 #6: comment/caller-id/remote-address dulu
      // dibuang di sini sehingga daftar secret selalu kosong
      // comment-nya walau di MikroTik terisi.
      comment: r.comment || '',
      service: r.service || 'pppoe',
      'caller-id': r['caller-id'] || '',
      'remote-address': r['remote-address'] || ''
    }));
  } catch (e) {
    logger.error('Error getting PPPoE users:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

/**
 * Putus semua sesi PPPoE aktif dan BUKTIKAN sudah hilang.
 * Gagal remove / sesi masih ada = throw, tidak ditelan diam
 * (dulu kick gagal dianggap berhasil: profil sudah normal,
 * WA lunas terkirim, sesi isolir lama tetap hidup).
 */
async function kickPppoeSessionsVerified(conn, username) {
  const activeMenu = conn.client.menu('/ppp/active');
  const norm = (v) => String(v || '').trim().toLowerCase();
  // Baca semua sesi aktif lalu cocokkan nama ternormalisasi:
  // where('name', ...) persis bisa melewatkan sesi yang namanya
  // beda kapital/spasi dari username tersimpan, kick terlihat
  // berhasil padahal sesi lama tetap jalan (laporan Imam
  // 31 Des: profil pindah isolir, user tidak reconnect).
  const readMine = async () => {
    const rows = await activeMenu.getStrict();
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => norm(r.name) === norm(username));
  };
  const list = await readMine();
  const removedIds = new Set();
  for (const sess of list) {
    const sessionId = sess['.id'] || sess.id;
    if (!sessionId) {
      throw new Error(`Sesi PPPoE ${username} tidak bisa diputus (id sesi tidak terbaca)`);
    }
    await activeMenu.remove(sessionId);
    removedIds.add(String(sessionId));
  }
  if (list.length > 0) {
    const remain = await readMine();
    // Sesi ber-id SAMA masih ada = kick gagal. Sesi ber-id BARU
    // = modem sudah reconnect dengan profil baru, itu tujuan
    // kick (AliJaya: disconnect so they reconnect with new
    // profile), bukan kegagalan.
    const sameOld = remain.filter(
      (r) => removedIds.has(String(r['.id'] || r.id || '')));
    if (sameOld.length > 0) {
      throw new Error(`Sesi PPPoE lama ${username} belum terputus di MikroTik`);
    }
    invalidateActiveSessionsMapCache();
    logger.info(`[MikroTik] Kicked ${list.length} active session(s) for user: ${username} (terbukti hilang${remain.length ? ', reconnect sesi baru' : ''})`);
  }
  if (!list.length) invalidateActiveSessionsMapCache();
  invalidateActiveSessionsMapCache();
  return list.length;
}

async function findPppoeSecret(conn, username) {
  const secretMenu = conn.client.menu('/ppp/secret');
  const exact = await secretMenu.where('name', username).get();
  if (Array.isArray(exact) && exact.length) return exact[0];
  const norm = (v) => String(v || '').trim().toLowerCase();
  const rows = await secretMenu.get();
  const found = (Array.isArray(rows) ? rows : [])
    .find((r) => norm(r.name) === norm(username));
  return found || null;
}

// Function to isolate a user
async function setPppoeProfile(username, profileName, routerId = null, opts = {}) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const secretMenu = conn.client.menu('/ppp/secret');
    const secret = await findPppoeSecret(conn, username);
    if (!secret) {
      throw new Error(`PPPoE User ${username} not found in MikroTik`);
    }
    const secretId = secret['.id'] || secret.id;
    if (!secretId) {
      throw new Error(`PPPoE secret ID not found for user ${username}`);
    }
    const actualName = secret.name || username;
    const changed = secret.profile !== profileName;
    // Patokan AliJaya: profil berubah -> kick supaya reconnect
    // profil baru. opts.forceKick (isolir): profil SUDAH isolir
    // pun sesi lama wajib diputus, kalau tidak retry/manual
    // kedua mengklaim terisolir padahal sesi normal masih jalan.
    if (changed) {
      logger.info(`[MikroTik] Changing profile for ${actualName}: ${secret.profile} -> ${profileName}`);
      await secretMenu.set({ profile: profileName }, secretId);
      const verify = await findPppoeSecret(conn, actualName);
      if (!verify || verify.profile !== profileName) {
        throw new Error(`Secret ${actualName} belum terbukti berprofil ${profileName} di MikroTik`);
      }
    }
    let kicked = 0;
    if (changed || opts.forceKick === true) {
      kicked = await kickPppoeSessionsVerified(conn, actualName);
    } else {
      logger.info(`[MikroTik] Profile for ${actualName} is already ${profileName}. Skipping update and kick.`);
    }
    if (changed || kicked) invalidateActiveSessionsMapCache();
    return { verified: true, changed, kicked };
  } catch (e) {
    logger.error(`Error setting PPPoE profile for ${username}:`, e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

/**
 * Isolir terbukti di MikroTik (patokan AliJaya + bukti, cermin
 * ensurePppoeActive): secret wajib berprofil isolir dibaca
 * ulang, sesi lama SELALU diputus terbukti walau profil sudah
 * isolir. Throw = belum terisolir, pemanggil retry + alert.
 */
async function ensurePppoeIsolated(username, profileName, routerId = null) {
  return setPppoeProfile(username, profileName, routerId,
    { forceKick: true });
}

/**
 * Buka isolir terbukti di MikroTik (patokan AliJaya + bukti):
 * secret wajib berprofil paket DAN disabled=no, dibaca ulang
 * sesudah diubah. Sesi lama diputus terbukti bila profil/
 * disabled berubah, atau pemanggil memaksa (pelanggan memang
 * terisolir: sesi yang jalan adalah sesi isolir walau profil
 * secret sudah benar). Pelanggan aktif normal yang membayar
 * bulan depan tidak diputus sesinya. Throw = belum terbuka.
 */
async function ensurePppoeActive(username, profileName, routerId = null, opts = {}) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const secretMenu = conn.client.menu('/ppp/secret');
    const secret = await findPppoeSecret(conn, username);
    if (!secret) {
      throw new Error(`PPPoE User ${username} not found in MikroTik`);
    }
    const secretId = secret['.id'] || secret.id;
    if (!secretId) {
      throw new Error(`PPPoE secret ID not found for user ${username}`);
    }
    const wasDisabled = secret.disabled === 'true' || secret.disabled === true;
    const changed = secret.profile !== profileName || wasDisabled;
    if (changed) {
      logger.info(`[MikroTik] Buka isolir ${username}: profil ${secret.profile} -> ${profileName}, disabled=${wasDisabled} -> no`);
      await secretMenu.set({ profile: profileName, disabled: 'false' }, secretId);
      const after = await findPppoeSecret(conn, secret.name || username);
      if (!after || after.profile !== profileName ||
          after.disabled === 'true' || after.disabled === true) {
        throw new Error(`Secret ${username} belum terbukti aktif di MikroTik (profil/disabled tidak berubah)`);
      }
    }
    let kicked = 0;
    if (changed || opts.forceKick === true) {
      kicked = await kickPppoeSessionsVerified(conn, secret.name || username);
    }
    if (changed || kicked) invalidateActiveSessionsMapCache();
    return { verified: true, changed, kicked };
  } catch (e) {
    logger.error(`Error ensuring PPPoE active for ${username}:`, e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function kickPppoeUser(username, routerId = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) {
    throw new Error('Username PPPoE wajib diisi untuk memutus sesi');
  }
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const kicked = await kickPppoeSessionsVerified(conn, normalizedUsername);
    if (!kicked) {
      logger.info(`[MikroTik] No active PPPoE session found for user: ${normalizedUsername}`);
    }
    return kicked > 0;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function kickHotspotSessionsVerified(conn, username) {
  const activeMenu = conn.client.menu('/ip/hotspot/active');
  const norm = (v) => String(v || '').trim().toLowerCase();
  const readMine = async () => {
    const rows = await activeMenu.getStrict();
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => norm(r.user) === norm(username));
  };
  const list = await readMine();
  const removedIds = new Set();
  for (const sess of list) {
    const sessionId = sess['.id'] || sess.id;
    if (!sessionId) {
      throw new Error(`Sesi hotspot ${username} tidak bisa diputus (id sesi tidak terbaca)`);
    }
    await activeMenu.remove(sessionId);
    removedIds.add(String(sessionId));
  }
  if (list.length > 0) {
    const remain = await readMine();
    if (remain.some((r) => removedIds.has(String(r['.id'] || r.id || '')))) {
      throw new Error(`Sesi hotspot lama ${username} belum terputus di MikroTik`);
    }
    listCache.delete(cacheKey(null, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
  } else invalidateActiveSessionsMapCache();
  invalidateActiveSessionsMapCache();
  return list.length;
}

async function kickHotspotUser(username, routerId = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) {
    throw new Error('Username hotspot wajib diisi untuk memutus sesi');
  }
  let conn = null;
  try {
    conn = await getConnection(routerId);
    return (await kickHotspotSessionsVerified(conn, normalizedUsername)) > 0;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function getPppoeSecrets(routerId = null, opts = {}) {
  const ck = cacheKey(routerId, 'pppoeSecrets');
  const cached = getCachedList(ck, 5000); // Reduced cache to 5s for real-time consistency
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Use proplist to only fetch needed fields for better performance
    let rows;
    try {
      rows = await withTimeout(
        conn.api.send([
          '/ppp/secret/print',
          '?service=pppoe', // Only get PPPoE service
          '=.proplist=.id,name,password,profile,local-address,remote-address,disabled,service,comment,caller-id'
        ]),
        25000, // Increased timeout to 25s for very slow routers
        'getPppoeSecrets'
      );
    } catch (timeoutErr) {
      // Fallback: try without proplist if timeout occurs
      logger.warn(`[MikroTik] Timeout with proplist, trying full query: ${timeoutErr.message}`);
      const allRows = await withTimeout(
        conn.client.menu('/ppp/secret').getStrict(),
        30000, // 30 second timeout for fallback
        'getPppoeSecrets-fallback'
      );
      // Filter only pppoe service
      rows = allRows.filter(r => {
        const svc = String(r?.service || '').toLowerCase();
        return svc === 'pppoe' || svc === 'any' || !svc;
      });
    }
    if (!Array.isArray(rows)) {
      throw new Error('Respons secret PPPoE tidak valid');
    }
    const mapped = rows.map(augmentRow);
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    if (opts && opts.throwOnError) throw e;
    logger.error('Error getting PPPoE secrets:', e);
    // Return cached data if available, even if expired
    const staleCache = listCache.get(ck);
    // Cache basi berbatas 2 menit; lewat itu kosong jujur, bukan
    // roster/sesi lama tanpa batas umur seolah segar.
    if (staleCache && staleCache.data &&
        Date.now() - staleCache.ts <= 120000) {
      logger.warn('[MikroTik] Returning stale cache due to error');
      return staleCache.data;
    }
    return [];
  } finally {
    if (conn && conn.api) {
      try {
        conn.api.close();
      } catch (closeErr) {
        // Ignore close errors
      }
    }
  }
}

async function addPppoeSecret(data, routerId = null) {
  // Perisai password (patokan AliJaya): secret lama yang sudah
  // ada tidak ditimpa passwordnya kecuali pemanggil menandai
  // passwordChangeExplicit (admin sengaja ganti di pengelola
  // secret). Jalur lain hanya profil/disabled yang berubah,
  // pelanggan tidak DC karena password tertimpa diam-diam.
  const name = String((data && (data.name || data.username)) || '').trim();
  if (name) {
    return upsertPppoeSecret(routerId, { ...(data || {}), name });
  }
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const safe = { ...(data || {}) };
    delete safe.passwordChangeExplicit;
    delete safe._passwordChangeExplicit;
    const res = await conn.client.menu('/ppp/secret').add(safe);
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
    return res;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function updatePppoeSecret(id, data, routerId = null) {
  // Tanda tangan lama yang salah (objek sebagai id, self-healing
  // lama) ditolak jujur sebelum menulis apa pun.
  if (id === null || id === undefined || typeof id === 'object' ||
      String(id).trim() === '') {
    throw new Error('ID secret PPPoE tidak sah; update dibatalkan, MikroTik tidak diubah.');
  }
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const menu = conn.client.menu('/ppp/secret');
    const safe = { ...(data || {}) };
    const explicit = safe.passwordChangeExplicit === true ||
      safe._passwordChangeExplicit === true;
    delete safe.passwordChangeExplicit;
    delete safe._passwordChangeExplicit;
    delete safe.routerId;
    delete safe.username;
    // Form edit kosong berarti password tetap — jangan timpa
    // jadi kosong di MikroTik.
    if (!String(safe.password || '')) delete safe.password;
    let passwordSkipped = null;
    if (safe.password && !explicit) {
      // Baca secret lama: password hanya ditulis bila pemanggil
      // sengaja mengganti. Beda nilai tanpa tanda eksplisit =
      // secret lama menang (patokan AliJaya), sesi tidak putus.
      const rows = await menu.get();
      const row = (Array.isArray(rows) ? rows : []).find((r) =>
        String(r['.id'] || r.id || '') === String(id));
      if (!row) {
        throw new Error('Secret PPPoE tidak ditemukan di MikroTik; update dibatalkan.');
      }
      if (String(safe.password) !== String(row.password ?? '')) {
        passwordSkipped = String(safe.password) ===
          '@' + String(row.password ?? '')
          ? 'kelebihan-at' : 'beda-tanpa-konfirmasi';
        delete safe.password;
      } else {
        delete safe.password; // sama persis, tidak perlu ditulis
      }
    }
    let res = null;
    if (Object.keys(safe).length) {
      res = await menu.set(safe, id);
    }
    if (safe.password && explicit) {
      const rows = await menu.get();
      const row = (Array.isArray(rows) ? rows : []).find((r) =>
        String(r['.id'] || r.id || '') === String(id));
      if (!row || String(row.password ?? '') !== String(safe.password)) {
        throw new Error('Password secret PPPoE belum terbukti berubah di MikroTik sesudah update.');
      }
    }
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
    return { res, passwordSkipped,
      passwordUpdated: Boolean(safe.password && explicit) };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function deletePppoeSecret(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/secret').remove(id);
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
    return res;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

// Hapus secret PPPoE TERverifikasi untuk hapus pelanggan permanen.
// Beda dari deletePppoeSecret(id) lama: query langsung per nama (bukan cache
// yang bisa basi/[]), cocok persis case-insensitive service pppoe/any,
// ambigu >1 dibatalkan, secret dinonaktifkan, sesi aktif diputus +
// diverifikasi 0, remove, lalu query ulang verifikasi secret sudah 0.
// Gagal/timeout = error jujur, tidak pernah klaim terhapus.
function filterPppoeSecretRows(rows, username) {
  const target = String(username || '').trim().toLowerCase();
  return (Array.isArray(rows) ? rows : []).filter((r) =>
    String(r?.name || '').trim().toLowerCase() === target &&
    ['pppoe', 'any', ''].includes(String(r?.service || '').trim().toLowerCase()));
}
async function deletePppoeSecretVerified(username, routerId = null) {
  const name = String(username || '').trim();
  if (!name) throw new Error('Username PPPoE kosong, secret tidak bisa dihapus.');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const secretMenu = conn.client.menu('/ppp/secret');
    const activeMenu = conn.client.menu('/ppp/active');
    const querySecrets = async () => filterPppoeSecretRows(
      await withTimeout(secretMenu.where('name', name).get(), 15000, 'deleteSecretVerified-query'), name);
    const querySessions = async () => (await withTimeout(
      activeMenu.where('name', name).get(), 15000, 'deleteSecretVerified-active'))
      .filter((r) => String(r?.name || '').trim().toLowerCase() === name.toLowerCase());

    const found = await querySecrets();
    if (found.length > 1) {
      throw new Error(`Ditemukan ${found.length} secret PPPoE bernama sama di MikroTik. Hapus dibatalkan agar tidak salah hapus.`);
    }
    const row = found[0] || null;
    const secretId = row ? (row['.id'] || row.id || null) : null;
    if (row && !secretId) throw new Error('ID secret PPPoE di MikroTik tidak terbaca. Hapus dibatalkan.');

    if (row) {
      const disabled = String(row.disabled || '').toLowerCase();
      if (disabled !== 'true' && disabled !== 'yes') {
        await withTimeout(secretMenu.set({ disabled: 'true' }, secretId), 15000, 'deleteSecretVerified-disable');
      }
    }
    let sessionsRemoved = 0;
    const sessions = await querySessions();
    for (const s of sessions) {
      const sid = s['.id'] || s.id;
      if (!sid) throw new Error('ID sesi aktif PPPoE tidak terbaca. Hapus dibatalkan.');
      await withTimeout(activeMenu.remove(sid), 15000, 'deleteSecretVerified-kick');
      sessionsRemoved += 1;
    }
    const sessionsAfter = await querySessions();
    if (sessionsAfter.length > 0) {
      throw new Error('Sesi aktif PPPoE masih ada sesudah diputus. Hapus dibatalkan, coba lagi.');
    }
    if (!row) {
      listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
      listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
      return { found: false, removed: false, alreadyAbsent: true, sessionsRemoved };
    }
    try {
      await withTimeout(secretMenu.remove(secretId), 15000, 'deleteSecretVerified-remove');
    } catch (removeErr) {
      // Timeout remove ambigu: query ulang yang menentukan.
      const check = await querySecrets();
      if (check.length === 0) {
        listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
        listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
        return { found: true, removed: true, alreadyAbsent: false, sessionsRemoved };
      }
      if (check.length === 1 && String(check[0]['.id'] || check[0].id) !== String(secretId)) {
        throw new Error('Secret PPPoE dibuat ulang dengan ID berbeda saat penghapusan. Hapus dibatalkan agar tidak salah hapus.');
      }
      throw removeErr;
    }
    const after = await querySecrets();
    if (after.length > 0) {
      throw new Error('Secret PPPoE masih ada di MikroTik sesudah dihapus. Hapus pelanggan dibatalkan.');
    }
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
    logger.info(`[MikroTik] Secret PPPoE terhapus terverifikasi: ${name} (sesi diputus ${sessionsRemoved})`);
    return { found: true, removed: true, alreadyAbsent: false, sessionsRemoved };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
  }
}

async function createPppoeSecret({ username, password, profile, remoteAddress, comment, routerId = null, passwordChangeExplicit = false }) {
  // Secret sudah ada: jangan error duplikat dan jangan timpa
  // password lama diam-diam. Upsert ber-perisai yang menentukan:
  // profil diperbarui, password hanya bila eksplisit diganti.
  {
    let probe = null;
    try {
      probe = await getConnection(routerId);
      const existing = await findPppoeSecret(probe, username);
      if (existing) {
        return await upsertPppoeSecret(routerId, {
          name: username, password, profile, remoteAddress, comment,
          passwordChangeExplicit: passwordChangeExplicit === true
        });
      }
    } finally {
      if (probe && probe.api) probe.api.close();
    }
  }
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const secretData = {
      name: username,
      password: password,
      service: 'pppoe',
      profile: profile
    };
    
    // Add remote address if provided
    if (remoteAddress && remoteAddress.trim()) {
      secretData['remote-address'] = remoteAddress.trim();
    }
    // Audit 29 #6: comment kiriman (catatan/nama pelanggan dari
    // APK) dulu diterima endpoint lalu dibuang diam-diam.
    if (comment !== undefined && comment !== null &&
        String(comment).trim() !== '') {
      secretData.comment = String(comment).trim();
    }
    
    const res = await conn.client.menu('/ppp/secret').add(secretData);
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
    logger.info(`[MikroTik] Created PPPoE secret: ${username} with profile ${profile}`);
    return res;
  } catch (e) {
    logger.error(`Error creating PPPoE secret for ${username}:`, e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

// Audit 29 #1/#5: upsert secret PPPoE idempoten. Dulu fungsi ini
// tidak ada sama sekali sehingga pasang baru teknisi selalu gagal
// di MikroTik (DB tersimpan, secret tidak), dan AddWAN yang
// mengulang sesudah secret terbuat terkunci error duplikat.
// Rencana murni dipisah agar bisa diuji tanpa MikroTik asli.
function planPppoeSecretUpsert(existingRows, data = {}) {
  const name = String(data.name || data.username || '').trim();
  if (!name) throw new Error('Username PPPoE wajib diisi');
  const password = data.password != null ? String(data.password) : '';
  const profile = data.profile != null ? String(data.profile).trim() : '';
  const rows = Array.isArray(existingRows) ? existingRows : [];
  const row = rows.find(r =>
    String(r?.name || '').trim().toLowerCase() === name.toLowerCase() &&
    ['pppoe', 'any', ''].includes(String(r?.service || '').trim().toLowerCase())) || null;
  const id = row ? (row['.id'] || row.id || null) : null;
  if (!id && !password) {
    throw new Error('Password PPPoE wajib diisi untuk secret baru');
  }
  const payload = {};
  if (!id) {
    payload.name = name;
    payload.service = 'pppoe';
  }
  // Perisai password patokan AliJaya: secret lama ada dan
  // password tidak sengaja diganti (tanpa passwordChangeExplicit)
  // -> payload TANPA password. Edit paket/status/router/impor/
  // nonaktifkan/self-healing tidak menimpa password secret,
  // pelanggan tidak DC saat modem reconnect. Password sama
  // persis juga tidak ditulis ulang. Secret belum ada: password
  // kolom dipakai membuat secret.
  const explicit = data.passwordChangeExplicit === true ||
    data._passwordChangeExplicit === true;
  let passwordSkipped = null;
  let passwordUpdated = false;
  if (password) {
    if (!id) {
      payload.password = password;
      passwordUpdated = true;
    } else if (explicit) {
      if (password !== String(row.password ?? '')) {
        payload.password = password;
        passwordUpdated = true;
      }
    } else if (password !== String(row.password ?? '')) {
      passwordSkipped = password === '@' + String(row.password ?? '')
        ? 'kelebihan-at' : 'beda-tanpa-konfirmasi';
    }
  }
  if (profile) payload.profile = profile;
  else if (!id) payload.profile = 'default';
  // Comment hanya ditulis bila pengirim menyebutnya; retry tanpa
  // comment tidak menghapus comment lama di MikroTik.
  if (data.comment !== undefined && data.comment !== null) {
    payload.comment = String(data.comment).trim();
  }
  const remote = data.remoteAddress ?? data['remote-address'];
  if (remote !== undefined && remote !== null && String(remote).trim()) {
    payload['remote-address'] = String(remote).trim();
  }
  if (data.disabled !== undefined && data.disabled !== null) {
    payload.disabled = (data.disabled === true ||
      String(data.disabled).toLowerCase() === 'true') ? 'true' : 'false';
  }
  return { action: id ? 'update' : 'create', id, name, payload,
    passwordSkipped, passwordUpdated };
}

async function upsertPppoeSecret(routerId, data = {}) {
  // Toleransi bentuk objek tunggal {routerId, username, ...}.
  if (routerId && typeof routerId === 'object') {
    data = routerId;
    routerId = data.routerId ?? null;
  }
  const name = String(data?.name || data?.username || '').trim();
  if (!name) throw new Error('Username PPPoE wajib diisi');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const menu = conn.client.menu('/ppp/secret');
    // Baca langsung dari MikroTik (bukan cache/daftar yang
    // menelan error jadi []): gagal baca = gagal jujur, bukan
    // add duplikat atau klaim berhasil.
    const existing = await menu.where('name', name).get();
    const plan = planPppoeSecretUpsert(existing, data);
    if (plan.action === 'update') {
      if (Object.keys(plan.payload).length) {
        await menu.set(plan.payload, plan.id);
      }
    } else await menu.add(plan.payload);
    if (plan.passwordUpdated && plan.action === 'update') {
      // Ganti password sengaja wajib terbukti baca ulang.
      const after = await menu.where('name', name).get();
      const rowAfter = (Array.isArray(after) ? after : []).find((r) =>
        String(r?.name || '').trim().toLowerCase() === name.toLowerCase());
      if (!rowAfter ||
          String(rowAfter.password ?? '') !== String(plan.payload.password)) {
        throw new Error(`Password secret ${name} belum terbukti berubah di MikroTik sesudah update.`);
      }
    }
    if (plan.payload && plan.payload.disabled === 'true') {
      // Secret disabled saja tidak memutus sesi yang sudah
      // jalan: Nonaktif wajib offline saat itu juga.
      try {
        const sessions = await conn.client.menu('/ppp/active')
          .where('name', name).get();
        for (const sess of (Array.isArray(sessions) ? sessions : [])) {
          const sid = sess['.id'] || sess.id;
          if (sid) await conn.client.menu('/ppp/active').remove(sid);
        }
      } catch (_) {}
    }
    listCache.delete(cacheKey(routerId, 'pppoeSecrets'));
    listCache.delete(cacheKey(routerId, 'pppoeActive'));
    invalidateActiveSessionsMapCache();
    logger.info(`[MikroTik] Upsert PPPoE secret ${name}: ${plan.action}`);
    return { action: plan.action, name, id: plan.id,
      passwordSkipped: plan.passwordSkipped || null,
      passwordUpdated: plan.passwordUpdated === true };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function getPppoeActive(routerId = null, opts = {}) {
  const totalTimeoutMs = Math.max(1000,
    Number(opts.timeoutMs) || 12000);
  const work = (async () => {
  const ck = cacheKey(routerId, 'pppoeActive');
  const cached = getCachedList(ck, 2000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Sesi dan interface ditanya bersamaan: interface lambat
    // hanya membuat RX/TX belum terbaca, tidak membuang sesi.
    const queryTimeoutMs = Math.max(1000,
      Number(opts.queryTimeoutMs) || 6000);
    const interfaceTimeoutMs = Math.max(200,
      Number(opts.interfaceTimeoutMs) || 1500);
    const [activeResult, ifaceResult] = await Promise.allSettled([
      withTimeout(conn.client.menu('/ppp/active').getStrict(),
        queryTimeoutMs, 'getPppoeActive'),
      withTimeout(conn.client.menu('/interface').getStrict(),
        interfaceTimeoutMs, 'getPppoeActive-interface')
    ]);
    if (activeResult.status !== 'fulfilled') throw activeResult.reason;
    const rows = activeResult.value;
    if (!Array.isArray(rows)) {
      throw new Error('Respons sesi PPPoE tidak valid');
    }
    let ifaceMap = null;
    if (ifaceResult.status === 'fulfilled' &&
        Array.isArray(ifaceResult.value) && ifaceResult.value.length) {
      ifaceMap = new Map();
      for (const f of ifaceResult.value) {
        const rawName = String(f.name || '').trim();
        const cleanName = rawName.replace(/^<|>$/g, '').trim().toLowerCase();
        const rx = Number(f['rx-byte'] || f['rx-bytes'] || f.rxByte || f.rxBytes || f['bytes-in'] || f.bytesIn || 0);
        const tx = Number(f['tx-byte'] || f['tx-bytes'] || f.txByte || f.txBytes || f['bytes-out'] || f.bytesOut || 0);
        const ifData = { rx, tx, rawName, cleanName };
        ifaceMap.set(cleanName, ifData);
        ifaceMap.set(rawName.toLowerCase(), ifData);
        if (cleanName.startsWith('pppoe-')) {
          const uname = cleanName.substring(6);
          if (uname) ifaceMap.set(uname, ifData);
        }
      }
    }
    for (const sess of rows) {
      const uname = String(sess.name || sess.user || '').trim().toLowerCase();
      const ifaceField = String(sess.interface || '').trim().toLowerCase().replace(/^<|>$/g, '');
      const match = ifaceMap
        ? (ifaceMap.get(uname) || ifaceMap.get(`pppoe-${uname}`) ||
           (ifaceField ? ifaceMap.get(ifaceField) : null))
        : null;
      if (match) {
        sess['bytes-in'] = match.rx;
        sess['bytes-out'] = match.tx;
        sess.bytesIn = match.rx;
        sess.bytesOut = match.tx;
        sess['rx-byte'] = match.rx;
        sess['tx-byte'] = match.tx;
      } else if (!ifaceMap) {
        // RX/TX belum terbaca jujur, bukan 0 palsu.
        sess.bytesIn = null;
        sess.bytesOut = null;
      }
    }
    const mapped = rows.map(augmentRow);
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    if (opts && opts.throwOnError) throw e;
    logger.error('Error getting active PPPoE sessions:', e);
    const staleCache = listCache.get(ck);
    if (staleCache && staleCache.data &&
        Date.now() - staleCache.ts <= 120000) {
      logger.warn('[MikroTik] Returning stale active sessions cache due to error');
      return staleCache.data;
    }
    return [];
  } finally {
    if (conn && conn.api) {
      try { conn.api.close(); } catch (_) {}
    }
  }
  })();
  // Timeout total selaras termasuk koneksi; pemanggil status
  // memakai batas lebih pendek daripada pemanggil lama.
  return withTimeout(work, totalTimeoutMs, 'getPppoeActive-total')
    .catch((e) => {
      if (opts && opts.throwOnError) throw e;
      if (/^Timeout /.test(String(e && e.message || ''))) {
        logger.warn(`[MikroTik] ${e.message}`);
        return [];
      }
      throw e;
    });
}

async function getActivePppoeSessionsMap(routerIds) {
  // Audit 32 #5: pemanggil teknisi membatasi ke router PPPoE
  // terpilih; tanpa argumen perilaku lama (semua router aktif)
  // untuk pemanggil monitoring/notifikasi yang memang global.
  const wanted = Array.isArray(routerIds) && routerIds.length
    ? new Set(routerIds.map(String)) : null;
  const routers = getAllRouters().filter(r =>
    (r.is_active === 1 || r.is_active === '1' || r.is_active === true) &&
    (!wanted || wanted.has(String(r.id))));
  const sessionsMap = new Map();
  for (const r of routers) {
    try {
      const actives = await getPppoeActive(r.id);
      for (const s of actives) {
        if (s.name) {
          sessionsMap.set(s.name.toLowerCase(), {
            ip: s.address || s['remote-address'] || s.remoteAddress || '',
            uptime: s.uptime,
            callerId: s['caller-id'] || '',
            routerId: r.id,
            routerName: r.name
          });
        }
      }
    } catch (err) {
      logger.error(`[MikroTik] Failed to get active PPPoE sessions from router ${r.name}: ${err.message}`);
    }
  }
  return sessionsMap;
}

/**
 * Snapshot sesi PPPoE yang benar-benar terverifikasi per router.
 * Berbeda dari getActivePppoeSessionsMap(): query gagal TIDAK diubah
 * menjadi Map kosong/cache basi. Pemanggil notifikasi wajib memeriksa
 * verifiedRouterIds/failedRouterIds sebelum menyimpulkan pelanggan
 * offline, agar MikroTik tidak terjangkau tidak jadi alarm ODP palsu.
 */
async function getVerifiedPppoeSessionsSnapshot(routerIds) {
  // Audit 32 #5: snapshot per router bila diminta; username
  // sama di router voucher tidak menimpa sesi PPPoE.
  const wanted = Array.isArray(routerIds) && routerIds.length
    ? new Set(routerIds.map(String)) : null;
  let routers = getAllRouters().filter(r =>
    (r.is_active === 1 || r.is_active === '1' || r.is_active === true) &&
    (!wanted || wanted.has(String(r.id))));
  if (!routers.length && !wanted) {
    const settings = getSettingsWithCache() || {};
    if (String(settings.mikrotik_host || '').trim()) {
      routers = [{ id: 'settings_json', name: settings.mikrotik_name || 'MikroTik PPPoE' }];
    }
  }
  const sessions = new Map();
  const routerResults = [];
  for (const router of routers) {
    let conn = null;
    try {
      conn = await getConnection(router.id);
      const rows = await withTimeout(
        conn.client.menu('/ppp/active').getStrict(), 10000, 'verifiedPppoeActive');
      if (!Array.isArray(rows)) throw new Error('Respons sesi PPPoE tidak valid');
      let count = 0;
      for (const row of rows) {
        const username = String(row && (row.name || row.user) || '').trim();
        if (!username) continue;
        count++;
        sessions.set(username.toLowerCase(), {
          username,
          ip: row.address || row['remote-address'] || row.remoteAddress || null,
          uptime: row.uptime || null,
          callerId: row['caller-id'] || row.callerId || '',
          routerId: router.id,
          routerName: router.name || null
        });
      }
      routerResults.push({
        routerId: router.id, routerName: router.name || null,
        verified: true, sessionCount: count, fetchedAt: Date.now(), error: null
      });
    } catch (err) {
      routerResults.push({
        routerId: router.id, routerName: router.name || null,
        verified: false, sessionCount: null, fetchedAt: Date.now(),
        error: 'query sesi PPPoE gagal'
      });
      logger.warn(`[MikroTik] Snapshot PPPoE terverifikasi gagal router ${router.name || router.id}: ${err.message}`);
    } finally {
      if (conn && conn.api) {
        try { await conn.api.close(); } catch (_) {}
      }
    }
  }
  const verifiedRouterIds = routerResults.filter(r => r.verified).map(r => r.routerId);
  const failedRouterIds = routerResults.filter(r => !r.verified).map(r => r.routerId);
  return {
    sessions,
    routers: routerResults,
    verifiedRouterIds,
    failedRouterIds,
    complete: routers.length > 0 && failedRouterIds.length === 0,
    fetchedAt: Date.now()
  };
}

async function fetchAllActiveSessionsMap() {
  const routers = getAllRouters().filter(r =>
    r.is_active === 1 || r.is_active === '1' || r.is_active === true);
  if (!routers.length) {
    return { sources: [], complete: false, unknownRouters: 0 };
  }
  // Peran router menentukan query: PPPoE hanya ke MikroTik
  // PPPoE, hotspot hanya ke MikroTik Voucher. Dulu hotspot
  // ditanyakan ke semua router, penjaga voucher menolak router
  // PPPoE dan penolakan itu dihitung gagal permanen sehingga
  // pelanggan terputus tidak pernah tampil TERPUTUS.
  const info = voucherRouterInfo();
  const pppoeIds = new Set((info.pppoeRouters || []).map((r) => String(r.id)));
  const voucherIds = new Set((info.voucherRouters || []).map((r) => String(r.id)));
  const bytesOf = (sess) => ({
    bytesIn: sess.bytesIn === null || sess.bytesIn === undefined
      ? null : Number(sess['bytes-in'] || sess.bytesIn || sess.bytes_in ||
        sess['rx-byte'] || sess.rx_byte || sess['bytes-in-count'] || 0),
    bytesOut: sess.bytesOut === null || sess.bytesOut === undefined
      ? null : Number(sess['bytes-out'] || sess.bytesOut || sess.bytes_out ||
        sess['tx-byte'] || sess.tx_byte || sess['bytes-out-count'] || 0)
  });
  const jobs = [];
  let unknownRouters = 0;
  for (const r of routers) {
    // Instalasi satu router: router itu melayani dua-duanya,
    // penjaga voucher pun mengizinkannya. Banyak router yang
    // perannya tak dikenal tetap tidak ditebak.
    const singleRouter = routers.length === 1;
    const isPppoe = pppoeIds.has(String(r.id)) || singleRouter;
    const isVoucher = voucherIds.has(String(r.id)) || singleRouter;
    if (!isPppoe && !isVoucher) { unknownRouters++; continue; }
    if (isPppoe) {
      jobs.push((async () => {
        try {
          const rows = await withTimeout(
            getPppoeActive(r.id, { throwOnError: true, timeoutMs: 8000 }),
            9000, 'activeSessions-pppoe');
          if (!Array.isArray(rows)) throw new Error('Respons sesi PPPoE tidak valid');
          const sessions = [];
          let nameless = 0;
          for (const sess of rows) {
            const username = String((sess && (sess.name || sess.user)) || '').trim();
            if (!username) { nameless++; continue; }
            sessions.push({ username, ip: sess.address || '-',
              uptime: sess.uptime || '-',
              callerId: sess['caller-id'] || sess.callerId || sess['mac-address'] || '',
              ...bytesOf(sess), type: 'pppoe', routerId: r.id, routerName: r.name });
          }
          return { key: `${r.id}:pppoe`, routerId: r.id, type: 'pppoe',
            ok: nameless === 0, sessions };
        } catch (_) {
          return { key: `${r.id}:pppoe`, routerId: r.id, type: 'pppoe',
            ok: false, sessions: [] };
        }
      })());
    }
    if (isVoucher) {
      jobs.push((async () => {
        try {
          const rows = await withTimeout(
            getHotspotActive(r.id, { timeoutMs: 8000, failureCacheMs: 5000 }),
            9000, 'activeSessions-hotspot');
          if (!Array.isArray(rows)) throw new Error('Respons sesi hotspot tidak valid');
          const sessions = [];
          let nameless = 0;
          for (const sess of rows) {
            const username = String((sess && (sess.user || sess.name)) || '').trim();
            if (!username) { nameless++; continue; }
            sessions.push({ username, ip: sess.address || '-',
              uptime: sess.uptime || '-',
              callerId: sess['mac-address'] || sess.macAddress || sess['caller-id'] || '',
              ...bytesOf(sess), type: 'hotspot', routerId: r.id, routerName: r.name });
          }
          return { key: `${r.id}:hotspot`, routerId: r.id, type: 'hotspot',
            ok: nameless === 0, sessions };
        } catch (_) {
          return { key: `${r.id}:hotspot`, routerId: r.id, type: 'hotspot',
            ok: false, sessions: [] };
        }
      })());
    }
  }
  const sources = await Promise.all(jobs);
  return { sources,
    complete: unknownRouters === 0 && sources.length > 0 &&
      sources.every((src) => src.ok),
    unknownRouters };
}

async function getAllActiveSessionsMap(forceRefresh = false) {
  return activeSessionsCache.get(Boolean(forceRefresh),
    fetchAllActiveSessionsMap);
}

async function getHotspotActive(routerId = null, opts = {}) {
  routerId = lockedVoucherRouterId(routerId);
  const ck = cacheKey(routerId, 'hotspotActive');
  const cached = getCachedList(ck, 5000);
  if (cached) return cached;
  const failed = cachedFailure(ck);
  if (failed) throw new Error(failed.message);
  const totalTimeoutMs = Math.max(1000, Number(opts.timeoutMs) || 12000);
  const work = (async () => {
    let conn = null;
    try {
      conn = await getConnection(routerId);
      const rows = await withTimeout(
        conn.client.menu('/ip/hotspot/active').getStrict(),
        Math.max(1000, Number(opts.queryTimeoutMs) || 5000),
        'getHotspotActive'
      );
      if (!Array.isArray(rows)) {
        throw new Error('Respons sesi hotspot tidak valid');
      }
      failureCache.delete(ck);
      const mapped = rows.map(normalizeHotspotActive);
      setCachedList(ck, mapped);
      return mapped;
    } catch (e) {
      rememberFailure(ck, e, opts.failureCacheMs);
      logThrottled(ck, 'warn', `Error getting active Hotspot sessions: ${e.message}`);
      throw e;
    } finally {
      if (conn && conn.api) conn.api.close();
    }
  })();
  return withTimeout(work, totalTimeoutMs, 'getHotspotActive-total');
}

async function getIpPools(routerId = null) {
  const ck = cacheKey(routerId, 'ipPools');
  const cached = getCachedList(ck, 30000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.api.send(['/ip/pool/print', '=.proplist=.id,name,ranges']);
    const mapped = (Array.isArray(rows) ? rows : [])
      .map(augmentRow)
      .map((r) => ({
        id: r['.id'] || r.id,
        name: r.name,
        ranges: r.ranges || r['ranges'] || ''
      }))
      .filter((p) => p && p.name);
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    logger.error('Error getting IP pools:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// PPPoE Profiles CRUD
async function addPppoeProfile(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').add(data);
    listCache.delete(cacheKey(routerId, 'pppoeProfiles'));
    return res;
  } catch (e) {
    logger.error('Error adding PPPoE profile:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function updatePppoeProfile(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').set(data, id);
    listCache.delete(cacheKey(routerId, 'pppoeProfiles'));
    return res;
  } catch (e) {
    logger.error('Error updating PPPoE profile:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function deletePppoeProfile(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').remove(id);
    listCache.delete(cacheKey(routerId, 'pppoeProfiles'));
    return res;
  } catch (e) {
    logger.error('Error deleting PPPoE profile:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

// Hotspot Profiles CRUD (User Profiles)
async function getHotspotUserProfiles(routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const ck = cacheKey(routerId, 'hotspotUserProfiles');
  const cached = getCachedList(ck, 15000);
  if (cached) return cached;
  const failed = cachedFailure(ck);
  if (failed) throw new Error(failed.message);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const start = Date.now();
    // Gunakan client.menu().get() karena dengan routeros-client sudah stabil dan tidak hang
    const rows = await conn.client.menu('/ip/hotspot/user/profile').get();
    const ms = Date.now() - start;
    if (ms > 1200) logger.warn(`[MikroTik] Slow /ip/hotspot/user/profile.get (${ms}ms)`);
    failureCache.delete(ck);
    setCachedList(ck, rows);
    return rows;
  } catch (e) {
    rememberFailure(ck, e);
    logThrottled(ck, 'warn', `Error getting Hotspot user profiles: ${e.message}`);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getHotspotUserProfileById(id, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const rid = String(id || '').trim();
  if (!rid) throw new Error('Hotspot profile id is required');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const raw = await conn.api.send([
      '/ip/hotspot/user/profile/print',
      `?.id=${rid}`,
      '=.proplist=.id,name,rate-limit,shared-users,session-timeout,on-login'
    ]);
    const rows = Array.isArray(raw) ? raw.map(augmentRow) : [];
    return rows.length ? rows[0] : null;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function addHotspotUserProfile(data, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const name = String(data?.name || '').trim();
    if (!name) throw new Error('Nama profile hotspot wajib diisi');
    logger.info(`[MikroTik] add hotspot user profile start name="${name}" routerId=${routerId || ''}`);
    const menu = conn.client.menu('/ip/hotspot/user/profile');

    const payload = {
      name,
      'shared-users': data && data['shared-users'] != null ? data['shared-users'] : 1
    };

    if (data && data['rate-limit'] != null) {
      const rl = String(data['rate-limit'] || '').trim();
      const first = rl ? rl.split(/\\s+/)[0] : '';
      if (first) payload['rate-limit'] = first;
    }
    if (data && data['session-timeout'] != null) {
      const st = String(data['session-timeout'] || '').trim();
      const first = st ? st.split(/\\s+/)[0] : '';
      if (first) payload['session-timeout'] = first;
    }
    
    // Handle on-login (Mikhmon metadata)
    if (data && data['on-login'] != null) {
      const onLogin = String(data['on-login'] || '').trim();
      if (onLogin) payload['on-login'] = onLogin;
    }

    const op = menu.add(payload);
    const res = await withTimeout(op, 8000, '/ip/hotspot/user/profile/add').catch(async (err) => {
      const msg = String(err?.message || err || '');
      if (msg.includes('Timeout')) {
        try {
          const found = await withTimeout(menu.where('name', name).get(), 4000, '/ip/hotspot/user/profile/print(find-after-timeout)');
          if (Array.isArray(found) && found.length) return { timeoutRecovered: true };
        } catch {}
      }
      try { await conn.api.close(); } catch {}
      throw err;
    });

    logger.info(`[MikroTik] add hotspot user profile done name="${name}" routerId=${routerId || ''}`);
    listCache.delete(cacheKey(routerId, 'hotspotUserProfiles'));
    return res;
  } catch (e) {
    logger.error('Error adding Hotspot user profile:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) {
      try { await conn.api.close(); } catch {}
    }
  }
}

async function updateHotspotUserProfile(id, data, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const safe = {};
    if (data && data.name != null && String(data.name).trim()) safe.name = String(data.name).trim();
    if (data && data['shared-users'] != null && String(data['shared-users']).trim()) safe['shared-users'] = String(data['shared-users']).trim();
    if (data && data['rate-limit'] != null) {
      const rl = String(data['rate-limit'] || '').trim();
      const first = rl ? rl.split(/\\s+/)[0] : '';
      if (first) safe['rate-limit'] = first;
    }
    if (data && data['session-timeout'] != null) {
      const st = String(data['session-timeout'] || '').trim();
      const first = st ? st.split(/\\s+/)[0] : '';
      if (first) safe['session-timeout'] = first;
    }
    
    // Handle on-login (Mikhmon metadata)
    if (data && data['on-login'] != null) {
      const onLogin = String(data['on-login'] || '').trim();
      if (onLogin) safe['on-login'] = onLogin;
    }

    const name = String(safe?.name || '').trim();
    logger.info(`[MikroTik] update hotspot user profile start id="${String(id || '')}" name="${name}" routerId=${routerId || ''}`);
    const op = conn.client.menu('/ip/hotspot/user/profile').set(safe, id);
    const res = await withTimeout(op, 8000, '/ip/hotspot/user/profile/set').catch(async (err) => {
      try { await conn.api.close(); } catch {}
      throw err;
    });
    logger.info(`[MikroTik] update hotspot user profile done id="${String(id || '')}" name="${name}" routerId=${routerId || ''}`);
    listCache.delete(cacheKey(routerId, 'hotspotUserProfiles'));
    return res;
  } catch (e) {
    logger.error('Error updating Hotspot user profile:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) {
      try { await conn.api.close(); } catch {}
    }
  }
}

async function deleteHotspotUserProfile(id, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    logger.info(`[MikroTik] delete hotspot user profile start id="${String(id || '')}" routerId=${routerId || ''}`);
    const op = conn.client.menu('/ip/hotspot/user/profile').remove(id);
    const res = await withTimeout(op, 8000, '/ip/hotspot/user/profile/remove').catch(async (err) => {
      try { await conn.api.close(); } catch {}
      throw err;
    });
    logger.info(`[MikroTik] delete hotspot user profile done id="${String(id || '')}" routerId=${routerId || ''}`);
    listCache.delete(cacheKey(routerId, 'hotspotUserProfiles'));
    return res;
  } catch (e) {
    logger.error('Error deleting Hotspot user profile:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) {
      try { await conn.api.close(); } catch {}
    }
  }
}

async function getHotspotUsers(routerId = null, opts = {}) {
  routerId = lockedVoucherRouterId(routerId);
  const ck = cacheKey(routerId, 'hotspotUsers');
  const force = !!(opts && opts.force);
  const hit = hotspotUsersCache.get(ck);
  if (!force && hit && Date.now() - hit.ts < HOTSPOT_USERS_CACHE_MS) return hit.data;
  if (!force && hotspotUsersPending.has(ck)) return hotspotUsersPending.get(ck);
  const failed = force ? null : cachedFailure(ck);
  if (failed) throw new Error(failed.message);
  const pending = (async () => {
    let conn = null;
    try {
      conn = await getConnection(routerId);
      // Proplist hanya kolom yang ditampilkan/dipakai; tanpa fallback
      // query penuh (lebih berat) dan tanpa menelan error jadi [] —
      // [] palsu membuat UI bilang kosong dan sync batch menandai
      // semua voucher missing.
      const rows = await withTimeout(
        conn.api.send([
          '/ip/hotspot/user/print',
          '=.proplist=.id,name,password,profile,address,limit-uptime,mac-address,disabled,comment,uptime'
        ]),
        20000,
        'getHotspotUsers'
      );
      const mapped = (Array.isArray(rows) ? rows : []).map(normalizeHotspotUser);
      failureCache.delete(ck);
      hotspotUsersCache.set(ck, { ts: Date.now(), data: mapped });
      return mapped;
    } catch (e) {
      rememberFailure(ck, e);
      logThrottled(ck, 'warn', `Error getting Hotspot users: ${e.message}`);
      throw e;
    } finally {
      hotspotUsersPending.delete(ck);
      if (conn && conn.api) {
        try { conn.api.close(); } catch (closeErr) {}
      }
    }
  })();
  hotspotUsersPending.set(ck, pending);
  return pending;
}

async function getHotspotSummary(routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const ck = cacheKey(routerId, 'hotspotSummary');
  const hit = hotspotSummaryCache.get(ck);
  if (hit && Date.now() - hit.ts < HOTSPOT_USERS_CACHE_MS) return hit.data;
  if (hotspotSummaryPending.has(ck)) return hotspotSummaryPending.get(ck);
  const pending = (async () => {
    let conn = null;
    try {
      conn = await getConnection(routerId);
      // Satu koneksi, berurutan: dua request bersamaan (users 5 ribu +
      // active) bisa saling menggagalkan di MikroTik Voucher dan kartu
      // lama tertinggal 0/0. Total cukup proplist name.
      const activeRows = await withTimeout(
        conn.api.send(['/ip/hotspot/active/print', '=.proplist=.id,user,name,address,mac-address,uptime']),
        10000, 'getHotspotSummary.active');
      const userRows = await withTimeout(
        conn.api.send(['/ip/hotspot/user/print', '=.proplist=.id,name']),
        20000, 'getHotspotSummary.users');
      const active = (Array.isArray(activeRows) ? activeRows : []).map(normalizeHotspotActive);
      const onlineUsers = new Set(active.map(r => String(r.user || r.name || '').trim().toLowerCase()).filter(Boolean));
      const data = {
        available: true,
        onlineSessions: active.length,
        onlineUsers: onlineUsers.size,
        total: Array.isArray(userRows) ? userRows.length : 0,
        active
      };
      hotspotSummaryCache.set(ck, { ts: Date.now(), data });
      return data;
    } catch (e) {
      // Satu bacaan gagal tidak mengosongkan kartu jadi --: tampilkan
      // bacaan bagus terakhir berlabel stale (umur eksplisit).
      const prev = hotspotSummaryCache.get(ck);
      if (prev && prev.data && Date.now() - prev.ts < 5 * 60 * 1000) {
        return { ...prev.data, stale: true, cacheAgeMs: Date.now() - prev.ts };
      }
      throw e;
    } finally {
      hotspotSummaryPending.delete(ck);
      if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
    }
  })();
  hotspotSummaryPending.set(ck, pending);
  return pending;
}

/**
 * Semua varian kapital owner bulan Mikhmon. Record satu bulan bisa
 * tersebar di dec2026 + Dec2026 + DEC2026 (script on-login beda
 * generasi/profile), jadi pembaca omzet wajib menanya SEMUA varian
 * dan menggabung dedupe — berhenti di varian pertama yang berisi
 * menghilangkan aktivasi varian lain diam-diam.
 */
function mikhmonOwnerVariants(owner) {
  const base = String(owner || '').trim().toLowerCase();
  if (!base) return [];
  const letterIdx = [...base].map((c, i) => (/[a-z]/.test(c) ? i : -1))
    .filter(i => i >= 0);
  const combos = new Set();
  for (let mask = 0; mask < (1 << letterIdx.length); mask++) {
    const chars = [...base];
    letterIdx.forEach((pos, bit) => {
      if (mask & (1 << bit)) chars[pos] = chars[pos].toUpperCase();
    });
    combos.add(chars.join(''));
  }
  // Urutan lazim dulu (dec2026, Dec2026, DEC2026), sisanya menyusul.
  const preferred = [base,
    base.charAt(0).toUpperCase() + base.slice(1), base.toUpperCase()];
  return [...new Set([...preferred, ...combos])].filter(v => combos.has(v));
}

/**
 * Laporan aktivasi Mikhmon: on-login profile membuat /system/script
 * comment=mikhmon, owner=bulan+tahun (mis. dec2026), nama berisi
 * tanggal/jam/user/harga/profile. Hanya baca metadata laporan;
 * isi source script dan data voucher aktif tidak disentuh.
 */
async function getMikhmonReportScripts(routerId = null, owners = []) {
  routerId = lockedVoucherRouterId(routerId);
  const ownerList = [...new Set((Array.isArray(owners) ? owners : [])
    .map(x => String(x || '').trim().toLowerCase()).filter(Boolean))];
  const ck = cacheKey(routerId, `mikhmonReport:${ownerList.join(',') || 'all'}`);
  const hit = mikhmonReportCache.get(ck);
  if (hit && Date.now() - hit.ts < 60000) return hit.data;
  if (mikhmonReportPending.has(ck)) return mikhmonReportPending.get(ck);
  const failed = cachedFailure(ck);
  if (failed) {
    if (hit && Array.isArray(hit.data) && Date.now() - hit.ts < 30 * 60 * 1000) return hit.data;
    throw new Error(failed.message);
  }
  const pending = (async () => {
    let conn = null;
    try {
      conn = await getConnection(routerId);
      const rows = [];
      const seenIds = new Set();
      const pushRows = (found, ownerFilter) => {
        for (const row of (Array.isArray(found) ? found : [])) {
          // Owner Mikhmon bisa beda kapital (dec2026/Dec2026): saring
          // tidak peka kapital di sisi aplikasi.
          if (ownerFilter && String(row.owner || '').trim().toLowerCase() !== ownerFilter) continue;
          const id = row['.id'] || row.id || null;
          const dedupe = id ||
            (row.name + '|' + String(row.owner || '').trim().toLowerCase());
          if (seenIds.has(dedupe)) continue;
          seenIds.add(dedupe);
          rows.push({
            id, name: row.name || '', owner: row.owner || '',
            comment: row.comment || '', source: ''
          });
        }
      };
      // Query owner saja per bulan, SEMUA varian kapitalnya
      // (dec2026/Dec2026/DEC2026/dll) digabung dedupe di pushRows:
      // record bulan yang sama bisa tersebar di beberapa varian.
      // Comment disaring di aplikasi. Query majemuk comment+owner
      // (?#&) dan query comment saja memindai seluruh /system/script
      // bertahun-tahun di RB450Gx4 RouterOS 6 -> timeout berulang
      // "aktivasi Mikhmon belum terbaca". Owner bulan ini jauh lebih
      // sedikit dan cukup untuk omzet hari/kemarin/bulan; hasil
      // di-cache 60 detik agar varian tidak ditanya berulang.
      const targets = ownerList.length ? ownerList : [null];
      let lastQueryError = null;
      let failedQueries = 0;
      for (const owner of targets) {
        const variants = owner ? mikhmonOwnerVariants(owner) : [null];
        for (const variant of variants) {
          const query = ['/system/script/print',
            '=.proplist=.id,name,owner,comment'];
          query.push(variant ? `?owner=${variant}` : '?comment=mikhmon');
          try {
            const found = await withTimeout(conn.api.send(query), 45000,
              'getMikhmonReportScripts');
            pushRows((Array.isArray(found) ? found : []).filter(row =>
              String(row.comment || '').trim().toLowerCase() === 'mikhmon'), owner);
          } catch (queryErr) {
            lastQueryError = queryErr;
            failedQueries++;
            logger.warn(`[Mikhmon] Query owner ${variant || 'comment'} gagal (${queryErr.message}).`);
            // Timeout = router sedang berat; varian tersisa owner ini
            // tidak ditanya lagi menambah beban, tetapi kegagalannya
            // tetap dicatat: laporan dinyatakan tidak lengkap di
            // bawah, bukan dikembalikan seolah semua varian terbaca.
            if (/timeout/i.test(queryErr.message || '')) break;
          }
        }
      }
      // Satu varian/owner gagal = laporan tidak lengkap: lempar agar
      // pemanggil menandai aktivasi belum terbaca/sebagian (atau
      // memakai bacaan bagus terakhir berlabel), bukan mengembalikan
      // gabungan sebagian seolah omzet bulan itu lengkap.
      if (failedQueries > 0 && lastQueryError) throw lastQueryError;
      failureCache.delete(ck);
      mikhmonReportCache.set(ck, { ts: Date.now(), data: rows });
      return rows;
    } catch (e) {
      // Bacaan bagus terakhir (<=5 menit) lebih jujur daripada label
      // belum terbaca sesaat; omzet tetap dari laporan nyata.
      const prev = mikhmonReportCache.get(ck);
      if (prev && Array.isArray(prev.data) && Date.now() - prev.ts < 30 * 60 * 1000) {
        return prev.data;
      }
      rememberFailure(ck, e);
      logThrottled(ck, 'warn', `Error getting Mikhmon report scripts: ${e.message}`);
      throw e;
    } finally {
      mikhmonReportPending.delete(ck);
      if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
    }
  })();
  mikhmonReportPending.set(ck, pending);
  return pending;
}

/**
 * Scheduler monitor Mikhmon per-user: on-login profile membuat
 * /system/scheduler name=<kode voucher> comment="Monitor Profile
 * <profile>", on-event menghapus user+active+cookie+scheduler itu
 * sendiri saat masa kalender habis. User yang dihapus manual/batch
 * sebelum masa habis meninggalkan scheduler yatim bernama kode itu:
 * kode sama yang digenerate ulang tidak dibuatkan scheduler baru
 * (on-login hanya membuat bila nama scheduler belum ada) lalu
 * dibunuh scheduler lama. Scheduler bernama sama tetapi BUKAN
 * monitor (comment lain) tidak dihapus sembarangan; dilaporkan
 * sebagai skippedNonMonitor agar pemanggil tidak mengklaim bersih.
 */
function isMonitorScheduler(row, name) {
  return Boolean(row) &&
    String(row.name || '') === String(name || '') &&
    /^Monitor Profile(\s|$)/i.test(String(row.comment || '').trim());
}
async function deleteMonitorSchedulersOnConn(conn, name) {
  const listByName = async () => {
    const rows = await conn.client.menu('/system/scheduler')
      .where('name', name).get();
    return (Array.isArray(rows) ? rows : [])
      .filter(r => String((r && r.name) || '') === name);
  };
  const before = await listByName();
  const monitor = before.filter(r => isMonitorScheduler(r, name));
  let deleted = 0;
  for (const row of monitor) {
    const sid = row['.id'] || row.id;
    if (!sid) throw new Error(`ID scheduler monitor ${name} kosong`);
    await conn.client.menu('/system/scheduler').remove(sid);
    deleted++;
  }
  const after = await listByName();
  const remaining = after.filter(r => isMonitorScheduler(r, name));
  const skippedNonMonitor = after.filter(r => !isMonitorScheduler(r, name));
  return {
    name, found: monitor.length, deleted,
    verifiedMissing: remaining.length === 0 ? 1 : 0,
    remaining: remaining.map(() => name),
    skippedNonMonitor: skippedNonMonitor.map(() => name)
  };
}
function schedulerIncompleteError(result) {
  const e = new Error(
    `Scheduler monitor voucher ${result.name} belum terhapus ` +
    `(${result.remaining.length} masih ada di MikroTik); ` +
    'jangan klaim bersih, coba lagi.');
  e.code = 'VOUCHER_SCHEDULER_DELETE_INCOMPLETE';
  e.details = result;
  return e;
}
async function deleteVoucherMonitorSchedulers(name, routerId = null) {
  const code = String(name || '').trim();
  if (!code) throw new Error('Nama voucher wajib diisi');
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const result = await deleteMonitorSchedulersOnConn(conn, code);
    if (result.remaining.length) throw schedulerIncompleteError(result);
    return result;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}
/** Satu koneksi untuk banyak kode (hapus batch): daftar scheduler
 *  dibaca SEKALI untuk semua kode (proplist ringan), hanya
 *  scheduler monitor bernama kode itu yang dihapus, lalu dibaca
 *  ulang SEKALI untuk verifikasi. Cara lama menanya scheduler
 *  per kode dua kali (sebelum+sesudah) sehingga batch 500
 *  menjadi ribuan panggilan berurutan. Scheduler bukan monitor
 *  tidak disentuh dan dilaporkan skippedNonMonitor. */
async function deleteVoucherMonitorSchedulersForNames(names, routerId = null) {
  const codes = [...new Set((Array.isArray(names) ? names : [])
    .map(x => String(x || '').trim()).filter(Boolean))];
  const out = { checked: codes.length, found: 0, deleted: 0,
    verifiedMissing: 0, remaining: [], skippedNonMonitor: [],
    failures: [] };
  if (!codes.length) return out;
  routerId = lockedVoucherRouterId(routerId);
  const wanted = new Set(codes);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const readSchedulers = async () => {
      const rows = await withTimeout(conn.api.send([
        '/system/scheduler/print',
        '=.proplist=.id,name,comment']), 20000,
        'deleteVoucherMonitorSchedulersForNames.read');
      return (Array.isArray(rows) ? rows : [])
        .filter(r => wanted.has(String((r && r.name) || '')));
    };
    const before = await readSchedulers();
    const monitor = before.filter(r =>
      isMonitorScheduler(r, String(r.name || '')));
    out.found = monitor.length;
    for (const row of monitor) {
      const name = String(row.name || '');
      const sid = row['.id'] || row.id;
      if (!sid) {
        out.failures.push({ code: name,
          reason: `ID scheduler monitor ${name} kosong` });
        continue;
      }
      try {
        await withTimeout(conn.client.menu('/system/scheduler')
          .remove(sid), 15000, 'scheduler.remove');
        out.deleted++;
      } catch (e) {
        out.failures.push({ code: name,
          reason: String((e && e.message) || e || 'gagal hapus scheduler') });
      }
    }
    const after = await readSchedulers();
    const remainingMonitor = after.filter(r =>
      isMonitorScheduler(r, String(r.name || '')));
    out.remaining = remainingMonitor.map(r => String(r.name || ''));
    out.skippedNonMonitor = after
      .filter(r => !isMonitorScheduler(r, String(r.name || '')))
      .map(r => String(r.name || ''));
    const remainingSet = new Set(out.remaining);
    out.verifiedMissing = codes
      .filter(c => !remainingSet.has(c)).length;
    return out;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}
/** Hapus banyak user hotspot paralel terbatas (hapus batch):
 *  tiap worker koneksi sendiri dipakai ulang untuk user
 *  berikutnya, tanpa mencari ulang user dan tanpa cek scheduler
 *  per user (pemanggil membersihkan scheduler sekali untuk
 *  semua + verifikasi baca ulang). Hasil per user dirinci;
 *  gagal satu user tidak menghentikan user lain dan tidak
 *  diklaim terhapus. */
async function deleteHotspotUsersBulk(items, routerId = null, opts = {}) {
  const list = (Array.isArray(items) ? items : [])
    .filter(it => it && String(it.id || '').trim());
  const results = new Array(list.length);
  if (!list.length) return results;
  routerId = lockedVoucherRouterId(routerId);
  const workers = Math.max(1, Math.min(4,
    Number(opts && opts.workers) || 4, list.length));
  let next = 0;
  const worker = async () => {
    let conn = null;
    try {
      while (next < list.length) {
        const i = next++;
        const item = list[i];
        try {
          if (!conn) conn = await getConnection(routerId);
          await withTimeout(conn.client.menu('/ip/hotspot/user')
            .remove(String(item.id)), 15000, 'hotspotUser.remove');
          results[i] = { id: item.id, code: item.code || '', ok: true };
        } catch (e) {
          results[i] = { id: item.id, code: item.code || '',
            ok: false,
            error: String((e && e.message) || e || 'gagal hapus'),
            errorCode: String((e && e.code) || '') };
          // Koneksi yang error/timeout tidak dipakai ulang.
          if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
          conn = null;
        }
      }
    } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
      if (conn && conn.api) { try { conn.api.close(); } catch (_) {} }
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  invalidateHotspotUsersCache(routerId);
  listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
  return results;
}
/** Putus sesi aktif + cookie hotspot untuk banyak kode voucher
 *  (hapus batch): daftar aktif dan cookie masing-masing dibaca
 *  SEKALI, hanya baris user-nya persis kode batch terverifikasi
 *  yang dihapus, lalu dibaca ulang SEKALI untuk verifikasi.
 *  Voucher terpakai yang sedang online tidak tetap jalan
 *  sesudah user-nya dihapus. */
async function deleteHotspotSessionsForUsers(names, routerId = null) {
  const codes = [...new Set((Array.isArray(names) ? names : [])
    .map(x => String(x || '').trim()).filter(Boolean))];
  const out = { checked: codes.length, activeFound: 0,
    activeDeleted: 0, cookieFound: 0, cookieDeleted: 0,
    remainingActive: [], remainingCookies: [], failures: [] };
  if (!codes.length) return out;
  routerId = lockedVoucherRouterId(routerId);
  const wanted = new Set(codes);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const readRows = async (menuPath, label) => {
      const rows = await withTimeout(conn.api.send([
        menuPath + '/print', '=.proplist=.id,user']), 20000, label);
      return (Array.isArray(rows) ? rows : [])
        .filter(r => wanted.has(String((r && r.user) || '')));
    };
    const removeRows = async (menuPath, rows, label) => {
      let deleted = 0;
      for (const row of rows) {
        const user = String(row.user || '');
        const sid = row['.id'] || row.id;
        if (!sid) {
          out.failures.push({ code: user,
            reason: `ID ${label} ${user} kosong` });
          continue;
        }
        try {
          await withTimeout(conn.client.menu(menuPath).remove(sid),
            15000, label + '.remove');
          deleted++;
        } catch (e) {
          out.failures.push({ code: user,
            reason: String((e && e.message) || e || `gagal hapus ${label}`) });
        }
      }
      return deleted;
    };
    const active = await readRows('/ip/hotspot/active',
      'deleteHotspotSessionsForUsers.active');
    out.activeFound = active.length;
    out.activeDeleted = await removeRows('/ip/hotspot/active',
      active, 'sesi aktif');
    const cookies = await readRows('/ip/hotspot/cookie',
      'deleteHotspotSessionsForUsers.cookie');
    out.cookieFound = cookies.length;
    out.cookieDeleted = await removeRows('/ip/hotspot/cookie',
      cookies, 'cookie');
    out.remainingActive = (await readRows('/ip/hotspot/active',
      'deleteHotspotSessionsForUsers.active.verify'))
      .map(r => String(r.user || ''));
    out.remainingCookies = (await readRows('/ip/hotspot/cookie',
      'deleteHotspotSessionsForUsers.cookie.verify'))
      .map(r => String(r.user || ''));
    listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
    return out;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}
/**
 * Bersihkan scheduler monitor basi bernama kode SEBELUM user dibuat
 * ulang. Hanya bila user hotspot bernama itu memang belum ada:
 * user yang masih ada scheduler-nya milik user itu, tidak disentuh.
 */
async function cleanStaleVoucherScheduler(name, routerId = null) {
  const code = String(name || '').trim();
  if (!code) throw new Error('Nama voucher wajib diisi');
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const users = await conn.client.menu('/ip/hotspot/user')
      .where('name', code).get();
    if (Array.isArray(users) && users.length) {
      return { name: code, userExists: true, found: 0, deleted: 0,
        verifiedMissing: 0, remaining: [], skippedNonMonitor: [] };
    }
    const result = await deleteMonitorSchedulersOnConn(conn, code);
    if (result.remaining.length) throw schedulerIncompleteError(result);
    return { ...result, userExists: false };
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function addHotspotUser(data, routerId = null, opts = {}) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Scheduler monitor yatim bernama kode ini dibersihkan di SEMUA
    // jalur buat user (batch, seller satuan, Telegram, Cindy,
    // online, raw admin): user lama sudah hilang tetapi scheduler
    // masa habisnya tertinggal, voucher baru bisa dibunuh jadwal
    // lama dan on-login tidak membuat scheduler pengganti.
    // Batch yang sudah membersihkan sendiri melewati cek ini.
    const code = String((data && data.name) || '').trim();
    if (code && !(opts && opts.staleSchedulerCleaned)) {
      const existing = await conn.client.menu('/ip/hotspot/user')
        .where('name', code).get();
      if (!Array.isArray(existing) || !existing.length) {
        const clean = await deleteMonitorSchedulersOnConn(conn, code);
        if (clean.remaining.length) throw schedulerIncompleteError(clean);
        if (clean.skippedNonMonitor.length) {
          const e = new Error(
            `Ada scheduler bernama ${code} yang bukan scheduler ` +
            'monitor Mikhmon; voucher tidak dibuat agar masa ' +
            'aktifnya tidak tanpa monitor. Periksa /system/scheduler.');
          e.code = 'VOUCHER_SCHEDULER_NON_MONITOR_REMAINS';
          e.details = clean;
          throw e;
        }
      }
    }
    const res = await conn.client.menu('/ip/hotspot/user').add(data);
    invalidateHotspotUsersCache(routerId);
    listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
    // routerId efektif ikut dikembalikan: batch legacy tanpa router
    // yang diarahkan Voucher utama bisa mencatat router nyata ini,
    // bukan menebak/memindahkan catatan voucher yang sudah jadi.
    return (res && typeof res === 'object' && !Array.isArray(res))
      ? { ...res, routerId } : { result: res, routerId };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function updateHotspotUser(id, data, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const safe = { ...(data || {}) };
    if (!String(safe.password || '')) delete safe.password;
    const res = await conn.client.menu('/ip/hotspot/user').set(safe, id);
    invalidateHotspotUsersCache(routerId);
    listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
    return res;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function deleteHotspotUser(id, routerId = null, opts = {}) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Nama dibaca sebelum user hilang agar scheduler monitor
    // bernama user itu ikut dihapus + diverifikasi; tanpa itu
    // scheduler yatim membunuh kode sama yang digenerate ulang.
    // Jalur hapus batch: kepemilikan sudah dibuktikan pemanggil
    // dari bacaan awal dan scheduler dibersihkan sekali untuk
    // semua kode; cari ulang + cek scheduler per user di sini
    // hanya membuat batch besar lambat berurutan.
    if (opts && opts.skipSchedulerCleanup) {
      const res = await conn.client.menu('/ip/hotspot/user').remove(id);
      invalidateHotspotUsersCache(routerId);
      listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
      return res;
    }
    let userName = '';
    let lookupError = null;
    try {
      const rows = await conn.client.menu('/ip/hotspot/user')
        .where('id', id).get();
      const row = Array.isArray(rows) && rows.length ? rows[0] : null;
      userName = String((row && row.name) || '').trim();
    } catch (e) { lookupError = e; }
    const res = await conn.client.menu('/ip/hotspot/user').remove(id);
    invalidateHotspotUsersCache(routerId);
    listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
    if (!userName) {
      if (lookupError) {
        const e = new Error(
          'User hotspot terhapus, tetapi nama user tidak terbaca ' +
          `sebelumnya (${lookupError.message}); scheduler monitornya ` +
          'belum terverifikasi bersih.');
        e.code = 'VOUCHER_SCHEDULER_UNVERIFIED';
        throw e;
      }
      return res;
    }
    const scheduler = await deleteMonitorSchedulersOnConn(conn, userName);
    if (scheduler.remaining.length) throw schedulerIncompleteError(scheduler);
    if (scheduler.skippedNonMonitor.length) {
      const e = new Error(
        `User hotspot ${userName} terhapus, tetapi ada scheduler ` +
        `bernama sama yang bukan scheduler monitor Mikhmon dan ` +
        'tidak dihapus sembarangan; periksa /system/scheduler.');
      e.code = 'VOUCHER_SCHEDULER_NON_MONITOR_REMAINS';
      e.details = scheduler;
      throw e;
    }
    return (res && typeof res === 'object' && !Array.isArray(res))
      ? { ...res, name: userName, scheduler }
      : { result: res, name: userName, scheduler };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function getHotspotUserByName(username, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) throw new Error('Hotspot username wajib diisi');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.client.menu('/ip/hotspot/user').where('name', normalizedUsername).get();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const row = rows[0] || null;
    if (!row) return null;
    return { ...row, id: row.id || row['.id'] };
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// Sesi aktif SATU user hotspot (Cari Kode Voucher seller): query
// nama persis, ringan. Null bila tidak online.
async function getHotspotActiveByUser(username, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) throw new Error('Hotspot username wajib diisi');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.client.menu('/ip/hotspot/active')
      .where('user', normalizedUsername).get();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return normalizeHotspotActive(rows[0]);
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

// Nama device dari DHCP lease berdasarkan MAC (host-name yang
// dilaporkan perangkat). Null bila tidak ada lease/nama.
async function getDhcpLeaseByMac(macAddress, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const mac = String(macAddress || '').trim().toUpperCase();
  if (!mac) return null;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.client.menu('/ip/dhcp-server/lease')
      .where('mac-address', mac).get();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const r = rows[0] || {};
    return {
      address: r.address || '',
      macAddress: r['mac-address'] || r.macAddress || mac,
      hostName: r['host-name'] || r.hostName || '',
      status: r.status || ''
    };
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function setHotspotUserDisabled(username, disabled, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) throw new Error('Hotspot username wajib diisi');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const userMenu = conn.client.menu('/ip/hotspot/user');
    const rows = await userMenu.where('name', normalizedUsername).get();
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`Hotspot user "${normalizedUsername}" tidak ditemukan di MikroTik`);
    const row = rows[0] || null;
    const id = row ? (row['.id'] || row.id) : null;
    if (!id) throw new Error('ID hotspot user tidak ditemukan');
    await userMenu.set({ disabled: disabled ? 'true' : 'false' }, id);
    const verifyRows = await userMenu.where('name', normalizedUsername).get();
    const after = Array.isArray(verifyRows) && verifyRows.length ? verifyRows[0] : null;
    const afterDisabled = after && (after.disabled === 'true' || after.disabled === true);
    if (!after || afterDisabled !== Boolean(disabled)) {
      throw new Error(`Hotspot user ${normalizedUsername} belum terbukti ${disabled ? 'nonaktif' : 'aktif'} di MikroTik`);
    }
    invalidateHotspotUsersCache(routerId);
    let kicked = 0;
    if (disabled) {
      // Disabled saja tidak memutus sesi yang sudah jalan:
      // kick wajib terbukti, gagal = throw (retry pemanggil).
      kicked = await kickHotspotSessionsVerified(conn, normalizedUsername);
      listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
    }
    return { verified: true, kicked };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function upsertHotspotUser(data, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const username = String(data?.username || '').trim();
  if (!username) throw new Error('Hotspot username wajib diisi');
  const password = data?.password != null ? String(data.password) : '';
  const profile = data?.profile != null ? String(data.profile).trim() : '';
  const macAddress = data?.macAddress != null ? String(data.macAddress).trim() : '';
  const disabled = data?.disabled != null ? !!data.disabled : false;

  let conn = null;
  try {
    conn = await getConnection(routerId);
    const userMenu = conn.client.menu('/ip/hotspot/user');
    const existing = await userMenu.where('name', username).get();
    const row = Array.isArray(existing) && existing.length ? existing[0] : null;
    const id = row ? (row['.id'] || row.id) : null;

    const payload = {};
    if (!id) payload.name = username;
    if (password) payload.password = password;
    if (profile) payload.profile = profile;
    if (macAddress) payload['mac-address'] = macAddress;
    payload.disabled = disabled ? 'true' : 'false';

    if (id) {
      await userMenu.set(payload, id);
    } else {
      const addPayload = { ...payload, name: username };
      if (!addPayload.password) addPayload.password = username;
      await userMenu.add(addPayload);
    }

    invalidateHotspotUsersCache(routerId);
    if (disabled) {
      await kickHotspotSessionsVerified(conn, username);
      listCache.delete(cacheKey(routerId, 'hotspotActive'));
    invalidateActiveSessionsMapCache();
    }

    return { ok: true, updated: !!id };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function getBackup(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const result = await conn.client.menu('/').exec('export');
    return result;
  } catch (e) {
    logger.error('Error exporting MikroTik config:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getSystemScripts(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    return await conn.client.menu('/system/script').get();
  } catch (e) {
    logger.error('Error getting MikroTik system scripts:', e);
    return [];
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getSystemResource(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const result = await conn.client.menu('/system/resource').get();
    return result[0];
  } catch (e) {
    logger.error('Error getting MikroTik system resource:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function getHotspotProfiles(routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  const ck = cacheKey(routerId, 'hotspotProfiles');
  const cached = getCachedList(ck, 30000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.client.menu('/ip/hotspot/profile').get();
    setCachedList(ck, rows);
    return rows;
  } catch (e) {
    logger.error('Error getting Hotspot profiles:', e);
    throw e;
  } finally {
    if (conn && conn.api) conn.api.close();
  }
}

async function addHotspotProfile(data, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').add(data);
    listCache.delete(cacheKey(routerId, 'hotspotProfiles'));
    return res;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function updateHotspotProfile(id, data, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').set(data, id);
    listCache.delete(cacheKey(routerId, 'hotspotProfiles'));
    return res;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function deleteHotspotProfile(id, routerId = null) {
  routerId = lockedVoucherRouterId(routerId);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').remove(id);
    listCache.delete(cacheKey(routerId, 'hotspotProfiles'));
    return res;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

// Router CRUD Services
function getAllRouters() {
  return db.prepare('SELECT * FROM routers ORDER BY name ASC').all();
}

function getRouterById(id) {
  return db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
}

function createRouter(data) {
  const result = db.prepare(`
    INSERT INTO routers (name, host, port, user, password, description, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(data.name, data.host, data.port || 8728, data.user, data.password, data.description || '', data.is_active || 1);
  invalidateActiveSessionsMapCache();
  return result;
}

function updateRouter(id, data) {
  // Form edit tidak menanam password: kosong berarti password tersimpan tetap,
  // jangan ditimpa jadi kosong.
  const existing = getRouterById(id);
  const password = String(data.password || '') ? data.password : (existing ? existing.password : '');
  const result = db.prepare(`
    UPDATE routers SET name=?, host=?, port=?, user=?, password=?, description=?, is_active=?
    WHERE id=?
  `).run(data.name, data.host, data.port || 8728, data.user, password, data.description || '', data.is_active || 1, id);
  invalidateActiveSessionsMapCache();
  return result;
}

function deleteRouter(id) {
  const result = db.prepare('DELETE FROM routers WHERE id = ?').run(id);
  invalidateActiveSessionsMapCache();
  return result;
}


const DEFAULT_ISOLIR_PORTAL_IP = '192.168.4.53';
const DEFAULT_ISOLIR_PORTAL_PORT = 3001;

/** IP privat RFC1918 saja; IP publik/Cloudflare tidak boleh jadi tujuan dstnat. */
function isPrivateIpv4(value) {
  const ip = String(value || '').trim();
  if (net.isIP(ip) !== 4) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function normalizeIsolirPortalPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? port
    : DEFAULT_ISOLIR_PORTAL_PORT;
}

/**
 * Tujuan portal isolir wajib IP LAN privat yang dijangkau MikroTik.
 * Urutan: isolir_portal_ip -> billing_lan_ip -> hostname app_url bila
 * sudah IP privat -> preset GobesNet 192.168.4.53:3001. Hostname publik
 * TIDAK di-resolve (www.gobes.my.id = Cloudflare, dstnat ke sana salah).
 */
function resolveIsolirPortalTarget(settings = {}, hostname = '') {
  const candidates = [
    ['isolir_portal_ip', settings.isolir_portal_ip],
    ['billing_lan_ip', settings.billing_lan_ip],
    ['app_url', hostname],
  ];
  for (const [source, value] of candidates) {
    const ip = String(value || '').trim();
    if (isPrivateIpv4(ip)) {
      return { ip, port: normalizeIsolirPortalPort(settings.isolir_portal_port), source, rejected: '' };
    }
  }
  const rejected = candidates.map(([, v]) => String(v || '').trim()).find(Boolean) || '';
  return {
    ip: DEFAULT_ISOLIR_PORTAL_IP,
    port: normalizeIsolirPortalPort(settings.isolir_portal_port),
    source: 'preset',
    rejected,
  };
}

/**
 * RouterOS (.rsc) captive portal isolir: HP pelanggan di LIST_ISOLIR memicu
 * notif login (probe HTTP di-dstnat ke portal), klik membuka /isolated,
 * portal + payment gateway diloloskan, sisa internet diblokir. HTTPS TIDAK
 * di-dstnat (sertifikat situs lain akan rusak); probe HTTP cukup memicu notif.
 * Skrip siap paste, backup dulu, idempoten, ada rollback. TIDAK diterapkan
 * otomatis ke MikroTik live dari fungsi ini.
 */
async function generateIsolirPortalScript() {
  const settings = getSettingsWithCache();
  const raw = String(settings.app_url || '').trim();
  const normalized = raw && /^https?:\/\//i.test(raw) ? raw : (raw ? `https://${raw}` : '');
  let hostname = '';
  try { hostname = new URL(normalized || 'https://www.gobes.my.id').hostname; } catch { hostname = 'www.gobes.my.id'; }
  const portalTarget = resolveIsolirPortalTarget(settings, hostname);
  const billingIp = portalTarget.ip;
  const portalPort = portalTarget.port;
  const profile = String(settings.isolir_profile || 'isolir').trim() || 'isolir';
  const lines = [
    '# ============================================================',
    '# GobesNet Portal Isolir / Captive Portal MikroTik (generate Billing)',
    '# HP terisolir: notif login -> klik -> halaman /isolated -> bayar QRIS',
    '# -> lunas internet dibuka otomatis oleh Billing (profil PPPoE normal).',
    `# Portal: https://${hostname}/isolated  |  Portal LAN: ${billingIp}:${portalPort}`,
    `# HTTP 80 dstnat -> ${billingIp}:${portalPort} (portal LAN)`,
    '# HTTPS TIDAK di-dstnat agar tidak error sertifikat.',
    '# PERIKSA dulu: IP LAN + port + nama profil isolir di bawah sudah benar.',
    '# Tujuan dstnat wajib IP privat; IP publik/Cloudflare ditolak otomatis.',
    '# JANGAN paste bila belum yakin. Skrip ini tidak mengubah pembayaran/QR.',
    '# ============================================================',
    '',
    '# --- 0. BACKUP DULU (wajib) ---',
    '/system backup save name=gobesnet-sebelum-portal-isolir',
    '/export file=gobesnet-sebelum-portal-isolir',
    '',
    '# --- 1. Bersihkan rule lama Billing (idempoten, aman paste ulang) ---',
    '/ip firewall nat remove [find comment~"^BILLING_(API_)?ISOLIR"]',
    '/ip firewall nat remove [find comment="ISOLIR_REDIRECT"]',
    '/ip firewall filter remove [find comment~"^BILLING_(API_)?ISOLIR"]',
    '/ip firewall filter remove [find comment="BLOCK_ISOLIR"]',
    '',
    '# --- 2. Profil PPPoE isolir: IP masuk LIST_ISOLIR saat login ---',
    '# Hook ditambah tanpa menghapus on-up/on-down lama (mis. notifikasi).',
    `:local gobesProfile "${profile}"`,
    ':if ([:len [/ppp profile find name=$gobesProfile]] = 0) do={ /ppp profile add name=$gobesProfile comment="GobesNet isolir" }',
    ':local gobesUp [/ppp profile get [find name=$gobesProfile] on-up]',
    ':if ([:find $gobesUp "LIST_ISOLIR"] = nil) do={ /ppp profile set [find name=$gobesProfile] on-up=($gobesUp . "; /ip firewall address-list remove [find list=LIST_ISOLIR address=$remote-address]; /ip firewall address-list add list=LIST_ISOLIR address=$remote-address comment=$user timeout=23h") }',
    ':local gobesDown [/ppp profile get [find name=$gobesProfile] on-down]',
    ':if ([:find $gobesDown "LIST_ISOLIR"] = nil) do={ /ppp profile set [find name=$gobesProfile] on-down=($gobesDown . "; /ip firewall address-list remove [find list=LIST_ISOLIR address=$remote-address]") }',
    '',
    '# --- 3. Walled garden: DNS + portal Billing + payment gateway ---',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=udp dst-port=53 action=accept comment="BILLING_ISOLIR_DNS"',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=tcp dst-port=53 action=accept comment="BILLING_ISOLIR_DNS_TCP"',
    `/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR dst-address=${billingIp} protocol=tcp dst-port=${portalPort},80,443 action=accept comment="BILLING_ISOLIR_ALLOW_PORTAL"`,
    '/ip firewall address-list remove [find list=LIST_ISOLIR_GATEWAY comment="GobesNet gateway"]',
    '/ip firewall address-list add list=LIST_ISOLIR_GATEWAY address=tripay.co.id comment="GobesNet gateway"',
    '/ip firewall address-list add list=LIST_ISOLIR_GATEWAY address=app.midtrans.com comment="GobesNet gateway"',
    '/ip firewall address-list add list=LIST_ISOLIR_GATEWAY address=api.xendit.co comment="GobesNet gateway"',
    '/ip firewall address-list add list=LIST_ISOLIR_GATEWAY address=passport.duitku.com comment="GobesNet gateway"',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR dst-address-list=LIST_ISOLIR_GATEWAY protocol=tcp dst-port=443,80 action=accept comment="BILLING_ISOLIR_ALLOW_GATEWAYS"',
    '',
    '# --- 4. Captive portal: HTTP apa pun -> portal (memicu notif login HP) ---',
    '# HTTPS sengaja TIDAK di-dstnat agar tidak error sertifikat.',
    `/ip firewall nat add chain=dstnat protocol=tcp dst-port=80 src-address-list=LIST_ISOLIR dst-address=!${billingIp} action=dst-nat to-addresses=${billingIp} to-ports=${portalPort} comment="BILLING_ISOLIR_HTTP_CAPTIVE"`,
    '',
    '# --- 5. Blokir sisa internet pelanggan terisolir ---',
    '# PENTING: rule ini harus di bawah accept di atas, dan tidak ada rule',
    '# drop forward lain di atasnya yang menelan trafik LIST_ISOLIR lebih dulu.',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR action=drop comment="BILLING_ISOLIR_BLOCK_REST"',
    '',
    '# --- 6. Cek hasil ---',
    '/ip firewall nat print where comment~"BILLING_ISOLIR"',
    '/ip firewall filter print where comment~"BILLING_ISOLIR"',
    '/ip firewall address-list print where list=LIST_ISOLIR',
    '# Tes 1 pelanggan isolir: putus-sambung PPPoE, HP harus dapat notif login,',
    '# klik membuka /isolated, QRIS tampil, situs lain tidak bisa dibuka.',
    '# Sesudah lunas Billing mengembalikan profil normal + sesi dibuka ulang.',
    '',
    '# ============================================================',
    '# ROLLBACK (paste hanya bila mau membatalkan portal isolir ini):',
    '# /ip firewall nat remove [find comment~"^BILLING_(API_)?ISOLIR"]',
    '# /ip firewall filter remove [find comment~"^BILLING_(API_)?ISOLIR"]',
    '# /ip firewall filter remove [find comment="BLOCK_ISOLIR"]',
    '# /ip firewall address-list remove [find list=LIST_ISOLIR_GATEWAY comment="GobesNet gateway"]',
    '# Hook on-up/on-down profil isolir hapus manual bagian LIST_ISOLIR saja,',
    '# jangan hapus isi lama lain. Backup: /system backup load name=gobesnet-sebelum-portal-isolir',
    '# ============================================================',
    '',
  ];
  return {
    script: lines.join('\n'),
    appUrl: normalized || raw,
    billingHost: hostname,
    billingIp,
    billingIpSource: portalTarget.source,
    billingIpRejected: portalTarget.rejected,
    httpNatPort: portalPort,
    portalLan: `${billingIp}:${portalPort}`,
    httpDstnat: `80 -> ${billingIp}:${portalPort}`,
    httpsDstnat: false,
    portalUrl: `https://${hostname}/isolated`,
    profile,
  };
}

const ISOLIR_ADDR_LIST = 'LIST_ISOLIR';

/** Nama profil PPPoE isolir yang dipakai pelanggan di router ini (distinct dari DB). */
function getDistinctIsolirProfilesForRouter(routerId) {
  const rid = Number(routerId);
  if (!Number.isFinite(rid) || rid <= 0) return ['isolir'];
  const rows = db.prepare(`
    SELECT DISTINCT TRIM(COALESCE(isolir_profile, '')) AS n
    FROM customers
    WHERE router_id IS ? AND TRIM(COALESCE(pppoe_username, '')) != ''
  `).all(rid);
  const names = new Set();
  for (const r of rows || []) {
    const n = String(r.n || '').trim();
    names.add(n || 'isolir');
  }
  if (names.size === 0) names.add('isolir');
  return [...names];
}

/**
 * Pasang on-up / on-down di profil PPPoE (mis. isolir) agar IP pelanggan masuk address-list LIST_ISOLIR
 * saat login — supaya NAT/firewall "halaman isolir" berlaku untuk trafik internet mereka.
 * @param {object|null} reuseConn - hasil getConnection() jika sudah terbuka (mis. dari setupIsolirFirewall).
 */
async function ensurePppProfileIsolirAddressListHook(profileName, routerId = null, reuseConn = null) {
  const name = String(profileName || 'isolir').trim() || 'isolir';
  let conn = reuseConn;
  let ownConn = false;
  try {
    if (!conn) {
      conn = await getConnection(routerId);
      ownConn = true;
    }
    const menu = conn.client.menu('/ppp/profile');
    const rows = await menu.get();
    const list = Array.isArray(rows) ? rows : [];
    const prof = list.find((r) => String(r.name || '') === name);
    if (!prof) {
      const msg = `Profil PPPoE "${name}" tidak ada di router (buat profil isolir di MikroTik atau samakan nama dengan isolir_profile pelanggan).`;
      logger.warn(`[MikroTik] ${msg}`);
      return { ok: false, profile: name, message: msg };
    }
    const id = prof['.id'] || prof.id;
    if (!id) {
      return { ok: false, profile: name, message: 'ID profil tidak ditemukan' };
    }

    let onUp = prof['on-up'] != null ? String(prof['on-up']) : (prof.onUp != null ? String(prof.onUp) : '');
    let onDown = prof['on-down'] != null ? String(prof['on-down']) : (prof.onDown != null ? String(prof.onDown) : '');
    onUp = onUp.trim();
    onDown = onDown.trim();

    const hookUp =
      `/ip firewall address-list remove [find list=${ISOLIR_ADDR_LIST} address=$remote-address]; ` +
      `/ip firewall address-list add list=${ISOLIR_ADDR_LIST} address=$remote-address comment=$user timeout=23h`;
    const hookDown = `/ip firewall address-list remove [find list=${ISOLIR_ADDR_LIST} address=$remote-address]`;

    const addSnip = `address-list add list=${ISOLIR_ADDR_LIST}`;
    const remSnip = `remove [find list=${ISOLIR_ADDR_LIST}`;
    if (!onUp.includes(addSnip)) {
      onUp = onUp ? `${onUp}; ${hookUp}` : hookUp;
    }
    if (!onDown.includes(remSnip)) {
      onDown = onDown ? `${onDown}; ${hookDown}` : hookDown;
    }

    await menu.set({ 'on-up': onUp, 'on-down': onDown }, id);
    logger.info(`[MikroTik] Profil PPPoE "${name}": on-up/on-down diset untuk ${ISOLIR_ADDR_LIST} (isolir portal).`);
    return { ok: true, profile: name, message: `Profil "${name}" memasukkan IP ke ${ISOLIR_ADDR_LIST} saat PPP login.` };
  } catch (e) {
    logger.error(`[MikroTik] ensurePppProfileIsolirAddressListHook(${name}):`, e);
    return { ok: false, profile: name, message: e.message || String(e) };
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (ownConn && conn && conn.api) conn.api.close();
  }
}

// --- FIREWALL & ISOLIR STATIC IP ---
async function setupIsolirFirewall(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const settings = getSettingsWithCache();

    // Tujuan NAT/allow wajib IP LAN privat; hostname publik tidak di-resolve.
    let appHostname = '';
    try {
      const raw = String(settings.app_url || '').trim();
      const normalized = raw && /^https?:\/\//i.test(raw) ? raw : (raw ? `https://${raw}` : '');
      appHostname = new URL(normalized || 'https://www.gobes.my.id').hostname;
    } catch { appHostname = ''; }
    const portalTarget = resolveIsolirPortalTarget(settings, appHostname);
    const billingIp = portalTarget.ip;
    const httpNatPort = portalTarget.port;
    if (portalTarget.rejected) {
      logger.warn(`[setupIsolirFirewall] tujuan portal non-privat ditolak, pakai preset ${billingIp}:${httpNatPort}`);
    }

    // 1. NAT HTTP captive untuk mengarahkan pelanggan isolir ke portal billing
    const natMenu = conn.client.menu('/ip/firewall/nat');
    const ensureNat = async (comment, dstPort, toPort) => {
      if (!billingIp) return;
      const desired = {
        chain: 'dstnat',
        'src-address-list': 'LIST_ISOLIR',
        protocol: 'tcp',
        'dst-port': String(dstPort),
        action: 'dst-nat',
        'to-addresses': billingIp,
        'to-ports': String(toPort),
        comment,
      };

      const ex = await natMenu.where('comment', comment).get();
      if (ex && ex.length > 0) {
        const id = ex[0]['.id'] || ex[0].id;
        await natMenu.set(desired, id);
        return;
      }
      if (comment === 'BILLING_API_ISOLIR_HTTP') {
        const legacy = await natMenu.where('comment', 'ISOLIR_REDIRECT').get();
        if (legacy && legacy.length > 0) {
          const id = legacy[0]['.id'] || legacy[0].id;
          await natMenu.set(desired, id);
          return;
        }
      }
      await natMenu.add(desired);
    };

    // Captive portal cukup HTTP; HTTPS tidak di-dstnat (error sertifikat).
    await ensureNat('BILLING_API_ISOLIR_HTTP', 80, httpNatPort);
    const oldHttps = await natMenu.where('comment', 'BILLING_API_ISOLIR_HTTPS').get();
    for (const r of oldHttps || []) { const rid = r['.id'] || r.id; if (rid) await natMenu.remove(rid); }

    const filterMenu = conn.client.menu('/ip/firewall/filter');
    let blockRows = await filterMenu.where('comment', 'BLOCK_ISOLIR').get();
    let blockId = blockRows[0] ? (blockRows[0]['.id'] || blockRows[0].id) : null;

    if (!blockId) {
      await filterMenu.add({
        chain: 'forward',
        'src-address-list': 'LIST_ISOLIR',
        action: 'drop',
        comment: 'BLOCK_ISOLIR',
      });
      blockRows = await filterMenu.where('comment', 'BLOCK_ISOLIR').get();
      blockId = blockRows[0] ? (blockRows[0]['.id'] || blockRows[0].id) : null;
    }

    const insertBeforeBlock = async (comment, fields) => {
      if (!blockId) return;
      const ex = await filterMenu.where('comment', comment).get();
      if (ex && ex.length > 0) return;
      await filterMenu.add({ ...fields, comment, 'place-before': blockId });
    };

    await insertBeforeBlock('BILLING_API_ISOLIR_DNS', {
      chain: 'forward',
      'src-address-list': 'LIST_ISOLIR',
      protocol: 'udp',
      'dst-port': '53',
      action: 'accept',
    });
    await insertBeforeBlock('BILLING_API_ISOLIR_DNS_TCP', {
      chain: 'forward',
      'src-address-list': 'LIST_ISOLIR',
      protocol: 'tcp',
      'dst-port': '53',
      action: 'accept',
    });
    if (billingIp) {
      await insertBeforeBlock('BILLING_API_ISOLIR_ALLOW', {
        chain: 'forward',
        'src-address-list': 'LIST_ISOLIR',
        'dst-address': billingIp,
        protocol: 'tcp',
        'dst-port': `${httpNatPort},80,443`,
        action: 'accept',
      });
    }

    try {
      const addrMenu = conn.client.menu('/ip/firewall/address-list');
      for (const domain of ['tripay.co.id','app.midtrans.com','api.xendit.co','passport.duitku.com']) {
        const ex = await addrMenu.where('list', 'LIST_ISOLIR_GATEWAY').where('address', domain).get();
        if (!ex || ex.length === 0) await addrMenu.add({ list: 'LIST_ISOLIR_GATEWAY', address: domain, comment: 'GobesNet gateway' });
      }
      await insertBeforeBlock('BILLING_API_ISOLIR_GATEWAYS', {
        chain: 'forward', 'src-address-list': 'LIST_ISOLIR',
        'dst-address-list': 'LIST_ISOLIR_GATEWAY', protocol: 'tcp', 'dst-port': '443,80', action: 'accept',
      });
    } catch (e) { logger.warn('[setupIsolirFirewall] gateway walled garden:', e.message); }

    const hookResults = [];
    for (const pname of getDistinctIsolirProfilesForRouter(routerId)) {
      hookResults.push(await ensurePppProfileIsolirAddressListHook(pname, routerId, conn));
    }
    const okNames = hookResults.filter((h) => h.ok).map((h) => h.profile).join(', ');
    const bad = hookResults.filter((h) => !h.ok);
    const warn = bad.length
      ? ` Perhatian: ${bad.map((h) => `${h.profile} (${h.message})`).join('; ')}`
      : '';

    return {
      success: true,
      message: `Firewall isolir + NAT siap. Profil PPPoE di-hook ke ${ISOLIR_ADDR_LIST}: ${okNames || '-'}.${warn}`,
      hooks: hookResults,
    };
  } catch (e) {
    logger.error('Error setupIsolirFirewall:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function manageStaticIp(data, routerId = null) {
  const { ip, name, limit, isolate } = data;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    
    // 1. Manage Simple Queue for Bandwidth
    const queueMenu = conn.client.menu('/queue/simple');
    const existingQueue = await queueMenu.where('target', `${ip}/32`).get();
    const safeName = String(name || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || String(ip || '').trim();
    
    const queueData = {
      name: `CUST-${safeName}`,
      target: `${ip}/32`,
      'max-limit': limit || '5M/5M',
      comment: `Managed by Billing - ${String(name || '').trim()}`
    };

    if (existingQueue.length > 0) {
      await queueMenu.set(queueData, existingQueue[0]['.id']);
    } else {
      await queueMenu.add(queueData);
    }

    // 2. Manage Address List for Isolation
    const addrListMenu = conn.client.menu('/ip/firewall/address-list');
    const existingEntry = await addrListMenu.where('address', ip).where('list', 'LIST_ISOLIR').get();

    if (isolate) {
      if (existingEntry.length === 0) {
        await addrListMenu.add({ list: 'LIST_ISOLIR', address: ip, comment: name });
      }
    } else {
      if (existingEntry.length > 0) {
        await addrListMenu.remove(existingEntry[0]['.id']);
      }
    }

    return true;
  } catch (e) {
    logger.error('Error manageStaticIp:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

async function removeStaticIp(ip, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    
    // Remove Queue
    const queueMenu = conn.client.menu('/queue/simple');
    const queues = await queueMenu.where('target', `${ip}/32`).get();
    for (const q of queues) await queueMenu.remove(q['.id']);

    // Remove from Address List
    const addrListMenu = conn.client.menu('/ip/firewall/address-list');
    const entries = await addrListMenu.where('address', ip).where('list', 'LIST_ISOLIR').get();
    for (const e of entries) await addrListMenu.remove(e['.id']);

    return true;
  } catch (e) {
    logger.error('Error removeStaticIp:', e);
    throw e;
  } finally {
    // Mutasi (termasuk gagal sebagian/buka hotspot) wajib
    // menginvalidasi status sesi agar label tidak tertinggal.
    invalidateActiveSessionsMapCache();
    if (conn && conn.api) conn.api.close();
  }
}

function stripAnsi(str) {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '');
}

async function getLiveMikrotikExportViaSsh(host, user, password, port = 22, timeoutMs = 30000) {
  const { Client } = require('ssh2');
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let output = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { conn.end(); } catch {}
        reject(new Error(`Timeout (${timeoutMs}ms) saat mengambil export langsung dari MikroTik`));
      }
    }, timeoutMs);

    conn.on('ready', () => {
      conn.exec('/export compact', (err, stream) => {
        if (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { conn.end(); } catch {}
            reject(err);
          }
          return;
        }

        stream.on('data', (data) => {
          output += data.toString('utf8');
        });

        stream.stderr.on('data', (data) => {
          output += data.toString('utf8');
        });

        stream.on('close', (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { conn.end(); } catch {}
            const cleaned = stripAnsi(output).trim();
            if (cleaned.length > 200) {
              resolve(cleaned);
            } else {
              reject(new Error('Hasil export MikroTik terlalu pendek atau kosong'));
            }
          }
        });
      });
    });

    conn.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { conn.end(); } catch {}
        reject(err);
      }
    });

    conn.connect({
      host,
      port: Number(port) || 22,
      username: user,
      password,
      readyTimeout: 10000,
      keepaliveInterval: 5000
    });
  });
}

async function getBackup(routerId = null) {
  try {
    const rid = (routerId && routerId !== 'all') ? String(routerId) : null;
    let router = null;
    if (rid) {
      router = db.prepare('SELECT * FROM routers WHERE id = ?').get(rid);
    }
    if (!router) {
      router = db.prepare('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    }

    const routerName = router ? router.name : 'MikroTik';
    const routerHost = router ? router.host : '192.168.8.1';
    const routerUser = router ? router.user : 'billing';
    const routerPass = router ? router.password : '';
    const sshPort = Number(router?.ssh_port || 22);

    // 1. PRIORITAS UTAMA: Tarik LIVE /export compact langsung dari console MikroTik via SSH
    try {
      logger.info(`[getBackup] Mencoba menarik LIVE backup RSC langsung dari MikroTik (${routerHost}:${sshPort})...`);
      const liveRsc = await getLiveMikrotikExportViaSsh(routerHost, routerUser, routerPass, sshPort, 25000);
      if (liveRsc && liveRsc.length > 300) {
        logger.info(`[getBackup] Berhasil menarik LIVE backup RSC langsung dari MikroTik (${liveRsc.length} bytes).`);
        return liveRsc;
      }
    } catch (sshErr) {
      logger.warn(`[getBackup] Live export via SSH tidak aktif atau gagal (${sshErr.message}). Beralih ke fallback file tersimpan / database...`);
    }

    // 2. FALLBACK KEDUA: Jika router 1 (atau default) dan file hasil kurasi ROS7 tersedia di server
    const ros7RscPath = path.join(__dirname, '..', 'backup_rb4011_ros7_ready.rsc');
    const baseRscPath = path.join(__dirname, '..', 'backup_rb4011.rsc');

    if ((!rid || rid === '1') && fs.existsSync(ros7RscPath)) {
      const savedContent = fs.readFileSync(ros7RscPath, 'utf8');
      if (savedContent && savedContent.length > 500) {
        return savedContent;
      }
    } else if ((!rid || rid === '1') && fs.existsSync(baseRscPath)) {
      const savedContent = fs.readFileSync(baseRscPath, 'utf8');
      if (savedContent && savedContent.length > 500) {
        return savedContent;
      }
    }

    // 3. FALLBACK KETIGA: Generate dinamis dari Database Billing (IP Pools, Secrets, Profiles, Queues, Isolir)
    const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19);

    const rscLines = [];
    rscLines.push(`# ===================================================`);
    rscLines.push(`# GOBESNET MIKROTIK RSC BACKUP EXPORT`);
    rscLines.push(`# Router   : ${routerName} (${routerHost})`);
    rscLines.push(`# Tanggal  : ${nowStr}`);
    rscLines.push(`# Format   : RouterOS Script (.rsc) ROS7 Ready`);
    rscLines.push(`# Generator: GobesNet Billing System`);
    rscLines.push(`# ===================================================\n`);

    // 1. IP Pools
    rscLines.push(`/ip pool`);
    rscLines.push(`add name=pool-pppoe ranges=192.168.10.10-192.168.10.250`);
    rscLines.push(`add name=pool-hotspot ranges=192.168.100.10-192.168.100.250`);
    rscLines.push(`add name=isolir ranges=192.168.205.10-192.168.205.250\n`);

    // 2. PPP Profiles dari packages
    const packages = db.prepare(`SELECT * FROM packages WHERE ${require('../utils/moneyStatus').moneyBooleanSql('is_active')}`).all(); // Audit46 #1 paket legacy ya/aktif
    rscLines.push(`/ppp profile`);
    rscLines.push(`add local-address=192.168.205.1 name=isolir rate-limit=2k/2k remote-address=isolir`);
    for (const pkg of packages) {
      const up = Number(pkg.speed_up || 0) || 0;
      const down = Number(pkg.speed_down || 0) || 0;
      const rateLimit = (up > 0 && down > 0) ? `${Math.round(up/1000)}M/${Math.round(down/1000)}M` : '5M/5M';
      rscLines.push(`add local-address=192.168.10.1 name="${pkg.name}" rate-limit="${rateLimit}" remote-address=pool-pppoe`);
    }
    rscLines.push('');

    // 3. PPP Secrets dari database customers
    const pppCustomers = db.prepare("SELECT * FROM customers WHERE connection_type = 'pppoe' AND pppoe_username IS NOT NULL AND pppoe_username != ''").all();
    // Kebenaran password export = secret MikroTik, bukan database
    // Billing (yang bisa kelebihan @). Baca secret router ini;
    // gagal baca = password database diawali @ dilewati di bawah.
    let secretPassByName = new Map();
    try {
      const liveSecrets = await getPppoeSecrets(router ? router.id : null);
      for (const sec of (Array.isArray(liveSecrets) ? liveSecrets : [])) {
        const n = String(sec?.name || '').trim().toLowerCase();
        if (n && sec.password != null) secretPassByName.set(n, String(sec.password));
      }
    } catch (_) { secretPassByName = new Map(); }
    if (pppCustomers.length > 0) {
      rscLines.push(`/ppp secret`);
      for (const c of pppCustomers) {
        const pkg = packages.find(p => p.id === c.package_id);
        const profile = ['suspended','isolated','isolir','terisolir'].includes(String(c.status || '').trim().toLowerCase()) ? (c.isolir_profile || 'isolir') : (pkg ? pkg.name : 'default'); // Audit46 #1 RSC alias isolir
        const secretPass = secretPassByName.get(
          String(c.pppoe_username || '').trim().toLowerCase());
        const pass = secretPass != null ? secretPass
          : (c.pppoe_password || c.pppoe_username);
        // Tanpa bukti secret MikroTik, password database diawali
        // @ terdeteksi pola kelebihan @ yang belum terkoreksi:
        // jangan tulis ke .rsc (memasang file ini tidak boleh
        // membuat pelanggan gagal login). Secret dilewati dengan
        // komentar, nilai password tidak ditulis.
        if (secretPass == null &&
            String(c.pppoe_password || '').startsWith('@')) {
          rscLines.push(`# DILEWATI secret "${c.pppoe_username}": password Billing terdeteksi kelebihan @ dan secret MikroTik belum terbaca, koreksi/cek dulu sebelum export dipakai.`);
          continue;
        }
        let parts = [`add name="${c.pppoe_username}" password="${pass}" profile="${profile}" service=pppoe`];
        if (c.name) parts.push(`comment="${c.name.replace(/"/g, '')} - ${c.phone || ''}"`);
        if (['inactive','nonaktif'].includes(String(c.status || '').trim().toLowerCase())) parts.push(`disabled=yes`); // Audit46 #1
        rscLines.push(parts.join(' '));
      }
      rscLines.push('');
    }

    // 4. Hotspot Profiles & Users
    rscLines.push(`/ip hotspot user profile`);
    rscLines.push(`add name=default shared-users=1`);
    for (const pkg of packages) {
      const up = Number(pkg.speed_up || 0) || 0;
      const down = Number(pkg.speed_down || 0) || 0;
      const rateLimit = (up > 0 && down > 0) ? `${Math.round(up/1000)}M/${Math.round(down/1000)}M` : '5M/5M';
      rscLines.push(`add name="${pkg.name}" rate-limit="${rateLimit}" shared-users=1`);
    }
    rscLines.push('');

    const hotspotCustomers = db.prepare("SELECT * FROM customers WHERE connection_type = 'hotspot' AND hotspot_username IS NOT NULL AND hotspot_username != ''").all();
    if (hotspotCustomers.length > 0) {
      rscLines.push(`/ip hotspot user`);
      for (const c of hotspotCustomers) {
        const pkg = packages.find(p => p.id === c.package_id);
        const profile = pkg ? pkg.name : 'default';
        const pass = c.hotspot_password || c.hotspot_username;
        rscLines.push(`add name="${c.hotspot_username}" password="${pass}" profile="${profile}" comment="${c.name.replace(/"/g, '')}"`);
      }
      rscLines.push('');
    }

    // 5. Static IP Queues
    const staticCustomers = db.prepare("SELECT * FROM customers WHERE connection_type = 'static' AND static_ip IS NOT NULL AND static_ip != ''").all();
    if (staticCustomers.length > 0) {
      rscLines.push(`/queue simple`);
      for (const c of staticCustomers) {
        const pkg = packages.find(p => p.id === c.package_id);
        const up = Number(pkg?.speed_up || 0) || 0;
        const down = Number(pkg?.speed_down || 0) || 0;
        const rateLimit = (up > 0 && down > 0) ? `${Math.round(up/1000)}M/${Math.round(down/1000)}M` : '5M/5M';
        rscLines.push(`add name="QUEUE_${c.name.replace(/"/g, '')}" target="${c.static_ip}/32" max-limit="${rateLimit}" comment="${c.name.replace(/"/g, '')}"`);
      }
      rscLines.push('');
    }

    // 6. Routing & Isolir Rules (ROS7 Ready)
    rscLines.push(`/routing table\nadd disabled=no fib name=isolir\n`);
    rscLines.push(`/ip route rule\nadd src-address=192.168.205.0/24 table=isolir\n`);
    rscLines.push(`/ip firewall nat\nadd action=masquerade chain=srcnat comment="NAT MASQUERADE DEFAULT" out-interface-list=WAN\n`);

    return rscLines.join('\r\n');
  } catch (err) {
    logger.error(`[getBackup] Error generating backup: ${err.message}`);
    return `# Gagal generate backup RSC: ${err.message}\r\n`;
  }
}

module.exports = {
  checkConnection,
  getConnection,
  getPppoeProfiles,
  getPppoeUsers,
  setPppoeProfile,
  ensurePppoeIsolated,
  ensurePppoeActive,
  getPppoeSecrets,
  addPppoeSecret,
  createPppoeSecret,
  upsertPppoeSecret,
  updatePppoeSecret,
  deletePppoeSecret,
  deletePppoeSecretVerified,
  filterPppoeSecretRows,
  getHotspotUsers,
  getHotspotSummary,
  getMikhmonReportScripts,
  addHotspotUser,
  updateHotspotUser,
  deleteHotspotUser,
  deleteVoucherMonitorSchedulers,
  deleteVoucherMonitorSchedulersForNames,
  deleteHotspotUsersBulk,
  deleteHotspotSessionsForUsers,
  cleanStaleVoucherScheduler,
  getHotspotUserByName,
  getHotspotActiveByUser,
  getDhcpLeaseByMac,
  setHotspotUserDisabled,
  upsertHotspotUser,
  getHotspotProfiles,
  getPppoeActive,
  getActivePppoeSessionsMap,
  getVerifiedPppoeSessionsSnapshot,
  getAllActiveSessionsMap,
  invalidateActiveSessionsMapCache,
  getHotspotActive,
  getIpPools,
  addPppoeProfile,
  updatePppoeProfile,
  deletePppoeProfile,
  getHotspotUserProfiles,
  getHotspotUserProfileById,
  addHotspotUserProfile,
  updateHotspotUserProfile,
  deleteHotspotUserProfile,
  getBackup,
  kickPppoeUser,
  kickHotspotUser,
  getSystemIdentity,
  getSystemResource,
  getSystemScripts,
  getAllRouters,
  getRouterById,
  lockedVoucherRouterId,
  voucherRouterInfo,
  createRouter,
  updateRouter,
  deleteRouter,
  setupIsolirFirewall,
  ensurePppProfileIsolirAddressListHook,
  generateIsolirPortalScript,
  manageStaticIp,
  removeStaticIp,
  // Diekspor untuk uji fixture lokal (anti-spam log/negative cache).
  _internals: { createActiveSessionsCache, fetchAllActiveSessionsMap, ACTIVE_SESSIONS_FRESH_MS, ACTIVE_SESSIONS_STALE_MS, planPppoeSecretUpsert, logThrottled, cachedFailure, rememberFailure, failureCache, lastLogAt, isPrivateIpv4, resolveIsolirPortalTarget, mikhmonOwnerVariants, isMonitorScheduler }
};
