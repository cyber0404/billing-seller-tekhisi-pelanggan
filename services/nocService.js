/* Audit42 #15: token uang legacy beda huruf/spasi tetap terhitung sekali. */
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
const hostMemory = require('../utils/hostMemory');
const path = require('path');
const axios = require('axios');
const db = require('../config/database');
const mikrotikService = require('./mikrotikService');
const settingsManager = require('../config/settingsManager');
const { getSetting, getSettings } = settingsManager;
const { logger } = require('../config/logger');
const { createTrafficStatsStore, peakPlausible } = require('../utils/nocTrafficStats');
const { createPresenceTracker } = require('../utils/nocUserPresence');
const { createTopPanelsTracker } = require('../utils/nocTopPanels');
const apVoucherService = require('./apVoucherService');
const { extractOntIdentity, buildOntIdentityIndex, enrichOntAlert } = require('../utils/nocOntIdentity');
const { createOntOfflineTracker, fmtDuration: fmtOntDuration } = require('../utils/nocOntOfflineAlerts');
const interfaceRoles = require('../utils/mikrotikInterfaceRoles');
const { resolveAcsSources, ACS_DEVICE_PROJECTION, normalizeRxDbm, extractRxFromDevice, extractRxInfoFromDevice, isLosRxValue, classifyRx } = require('../utils/acsSources');
const { liveDegradation } = require('../utils/networkHealthStatus');
// Alert ACS/RX satu definisi dengan banner Dashboard (snapshot
// bersama). dashboardSnapshotService tidak me-require modul ini di
// level atas (lazy di dalam fungsi), jadi tidak ada siklus require.
const { acsAlertsFromStats } = require('./dashboardSnapshotService');

// Angka pelanggan + stok voucher NOC dari snapshot bersama
// Dashboard/NOC/APK (satu timeout voucher, label sebagian sama).
// Tanpa nominal keuangan: hanya custStats, stok, dan meta label.
async function dashboardSnapshotForNoc() {
  // Poll NOC 2,5 detik tidak boleh ditahan build snapshot (voucher
  // bisa 8 detik): tunggu singkat, selebihnya pakai snapshot
  // terakhir dari cache berlabel umur apa adanya. Build yang
  // sedang jalan tetap selesai di latar untuk poll berikut.
  const svc = require('./dashboardSnapshotService');
  try {
    const raced = await Promise.race([
      svc.getDashboardSnapshot(),
      new Promise(resolve => setTimeout(() => resolve(null), 1500))
    ]);
    if (raced) return raced;
  } catch (_) {}
  try { return svc.getCachedDashboardSnapshot(); } catch (_) { return null; }
}
function nocCustomerStats(snapshot) {
  const c = snapshot && snapshot.custStats;
  if (!c) return { total: 0, active: 0, suspended: 0, available: false };
  return {
    total: Number(c.total || 0), active: Number(c.active || 0),
    suspended: Number(c.suspended || 0),
    suspendedOnly: Number(c.suspendedOnly || 0),
    isolated: Number(c.isolated || 0),
    deferred: Number(c.deferred || 0),
    ditangguhkan: Number(c.ditangguhkan || 0),
    inactive: Number(c.inactive || 0), other: Number(c.other || 0),
    available: c.available !== false
  };
}
// Sesi isolir yang masih online (definisi sama Peta/Dashboard:
// isolir=suspended+isolated) ditempel ke statistik pelanggan agar
// tidak hilang dari angka NOC/Dashboard. Belum terverifikasi =
// null jujur, bukan 0.
function withBillingSessionOnline(stats, apVoucher) {
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const ok = Boolean(apVoucher && apVoucher.available !== false &&
    apVoucher.billingSessionOnline);
  return {
    ...stats,
    isolatedOnline: ok ? num(apVoucher.billingIsolatedOnline) : null,
    deferredOnline: ok ? num(apVoucher.billingDeferredOnline) : null,
    inactiveOnline: ok ? num(apVoucher.billingInactiveOnline) : null,
    nonActiveOnline: ok ? num(apVoucher.billingNonActiveOnline) : null,
    activeOnline: ok ? num(apVoucher.billingActiveOnline) : null
  };
}
function nocSnapshotMeta(snapshot) {
  if (!snapshot) return null;
  // Ringkasan ACS snapshot yang sama dengan Dashboard, tanpa daftar
  // nama ONT/alert (meta ini ikut payload publik NOC).
  let acs = null;
  if (snapshot.acs) {
    const { longestOffline, alerts, failedServers, ...summary } = snapshot.acs;
    acs = summary;
  }
  const meta = require('./dashboardSnapshotService')
    .snapshotMeta(snapshot);
  return { id: snapshot.id, generatedAt: snapshot.generatedAt,
    ageMs: meta ? meta.ageMs : null,
    ttlMs: meta ? meta.ttlMs : null,
    nextRefreshAt: meta ? meta.nextRefreshAt : null,
    voucher: snapshot.voucher, acs,
    olt: meta ? meta.olt : null };
}
function nocVoucherSource(snapshot) {
  if (!snapshot) return null;
  const source = snapshot.voucherSource;
  return {
    available: Boolean(source),
    omzetReportAvailable: snapshot.voucher.reportAvailable,
    fetchedAt: snapshot.voucher.fetchedAt,
    stale: snapshot.voucher.stale,
    timedOut: snapshot.voucher.timedOut,
    partial: snapshot.voucher.partial,
    partialLabel: snapshot.voucher.partialLabel,
    stockPartial: snapshot.voucher.stockPartial,
    stockPartialLabel: snapshot.voucher.stockPartialLabel,
    stock: snapshot.voucherStock || null
  };
}

// Label peran + nama router tanpa dobel untuk teks peringatan
// wallboard: nama yang sudah memuat kata peran ("PPPoE",
// "MikroTik PPPoE", "Hotspot Voucher") dipakai apa adanya, nama
// lain ("Rumahan") tetap diberi peran di depannya. Angka persen
// tampil desimal koma Indonesia, bukan titik mentah.
function roleRouterWarningLabel(roleLabel, routerName) {
  const name = String(routerName || '').trim();
  const base = `MikroTik ${roleLabel}`;
  if (!name) return base;
  if (name.toLowerCase() === String(roleLabel).toLowerCase()) return base;
  if (name.toLowerCase().includes(String(roleLabel).toLowerCase())) return name;
  return `${base} (${name})`;
}
function fmtIdPercentText(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--%';
  return `${Number(value).toLocaleString('id-ID',
    { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
}

// Cache per router terpilih: sampler latar (settings_json) tidak boleh
// mengusir cache layar yang sedang memilih router lain, dan sebaliknya.
const cachedByRouter = new Map(); // routerId -> { payload, time }
const interfaceDownDebounceState = new Map(); // routerId|iface -> {firstSeenAt, observations}
const pendingByRouter = new Map(); // routerId -> Promise (dedupe poll bersamaan)
const lastGoodPppoeByRouter = new Map(); // routerId -> {clients, at}
const lastGoodHotspotByRouter = new Map(); // routerId -> {clients, at}
const CACHE_TTL_MS = 1000; // 1 second cache
// Batas umur data MikroTik basi: presence pelanggan/AP hanya sah
// <=2 menit (sejalan lastGood/customerPresence); menu secret/user
// basi sesudah query gagal hanya boleh tampil berlabel <=2 menit,
// bukti statis (route/NAT/dll) <=10 menit. Lewat batas = belum
// terbaca, bukan angka lama seolah segar, dan tidak pernah jadi
// dasar pengumuman offline (secret yang sudah dihapus tidak boleh
// diumumkan offline dari roster basi).
const MIKROTIK_PRESENCE_MAX_AGE_MS = 120000;
const MENU_STALE_MAX_MS = {
  pppSecrets: MIKROTIK_PRESENCE_MAX_AGE_MS,
  hotspotUsers: MIKROTIK_PRESENCE_MAX_AGE_MS,
  hotspotServers: MIKROTIK_PRESENCE_MAX_AGE_MS
};
const MENU_STALE_DEFAULT_MAX_MS = 600000;
function menuResultAgeMs(res, now = Date.now()) {
  const at = Number(res && res.fetchedAt);
  return Number.isFinite(at) && at > 0
    ? Math.max(0, now - at) : null;
}
function isStaleMenuResult(res, now = Date.now(),
    maxAgeMs = MIKROTIK_PRESENCE_MAX_AGE_MS) {
  if (!res || !res.ok) return true;
  if (res.stale === true) return true;
  const ageMs = menuResultAgeMs(res, now);
  return ageMs !== null && ageMs > maxAgeMs;
}
function fmtDataAgeLabel(ageMs) {
  const ms = Number(ageMs);
  if (!Number.isFinite(ms) || ms < 0) return 'umur belum terbaca';
  if (ms < 60000) return Math.max(1, Math.round(ms / 1000)) + ' detik';
  if (ms < 3600000) return Math.floor(ms / 60000) + ' menit';
  const jam = Math.floor(ms / 3600000);
  const menit = Math.floor((ms % 3600000) / 60000);
  return jam + ' jam' + (menit ? ' ' + menit + ' menit' : '');
}
/**
 * Salinan payload cache dengan umur dihitung ulang saat disajikan:
 * presence pelanggan kedaluwarsa >2 menit menjadi belum terbaca
 * (bukan Terhubung/Terputus beku), AP/PPPoE/hotspot berlabel
 * stale+umur, event presence >10 menit dibuang. Payload asal di
 * cache tidak diubah.
 */
function customerPresenceShape(available, at, onlineUsernames,
    now = Date.now()) {
  const atMs = Number(at) > 0 ? Number(at) : null;
  const ageMs = atMs ? Math.max(0, now - atMs) : null;
  const expired = ageMs === null ||
    ageMs > MIKROTIK_PRESENCE_MAX_AGE_MS;
  return {
    available: Boolean(available) && !expired,
    at: atMs,
    ageMs,
    stale: expired || ageMs > 30000,
    expired,
    label: expired
      ? 'status PPPoE belum terbaca (data terakhir ' +
        fmtDataAgeLabel(ageMs) + ' lalu, basi)'
      : 'status PPPoE per ' + fmtDataAgeLabel(ageMs) + ' lalu',
    onlineUsernames: expired ? [] : [...(onlineUsernames || [])]
  };
}
function apAgeStale(ageMs) {
  return Number.isFinite(Number(ageMs)) &&
    Number(ageMs) > MIKROTIK_PRESENCE_MAX_AGE_MS;
}
function withPayloadAge(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object') return payload;
  const ts = Number(payload.timestamp);
  const ageMs = Number.isFinite(ts) && ts > 0
    ? Math.max(0, now - ts) : null;
  const clients = payload.clients && typeof payload.clients === 'object'
    ? { ...payload.clients } : payload.clients;
  if (clients) {
    const presence = clients.customerPresence;
    if (presence && typeof presence === 'object') {
      const at = Number(presence.at);
      const presenceAgeMs = Number.isFinite(at) && at > 0
        ? Math.max(0, now - at) : null;
      const expired = presenceAgeMs === null ||
        presenceAgeMs > MIKROTIK_PRESENCE_MAX_AGE_MS;
      clients.customerPresence = {
        ...presence,
        available: Boolean(presence.available) && !expired,
        ageMs: presenceAgeMs,
        stale: expired || presenceAgeMs > 30000,
        expired,
        label: expired
          ? 'status PPPoE belum terbaca (data terakhir ' +
            fmtDataAgeLabel(presenceAgeMs) + ' lalu, basi)'
          : 'status PPPoE per ' + fmtDataAgeLabel(presenceAgeMs) +
            ' lalu',
        onlineUsernames: expired ? []
          : (Array.isArray(presence.onlineUsernames)
            ? presence.onlineUsernames : [])
      };
    }
    for (const key of ['pppoe', 'hotspot', 'voucher']) {
      const c = clients[key];
      if (!c || typeof c !== 'object') continue;
      const fetchedAt = Number(c.fetchedAt);
      const cAgeMs = Number.isFinite(fetchedAt) && fetchedAt > 0
        ? Math.max(0, now - fetchedAt) : ageMs;
      const stale = c.stale === true ||
        (cAgeMs !== null && cAgeMs > MIKROTIK_PRESENCE_MAX_AGE_MS);
      clients[key] = { ...c, stale,
        staleAgeMs: stale ? cAgeMs : (c.staleAgeMs ?? null),
        staleLabel: stale
          ? 'data terakhir ' + fmtDataAgeLabel(cAgeMs) + ' lalu (basi)'
          : (c.staleLabel ?? null),
        ...(key === 'pppoe' && Array.isArray(c.presenceEvents)
          ? { presenceEvents: c.presenceEvents.filter(e =>
              now - Number(e && e.at) <= 10 * 60 * 1000) }
          : {}) };
    }
    if (clients.apVoucher && typeof clients.apVoucher === 'object') {
      const ap = clients.apVoucher;
      const apAt = Number(ap.fetchedAt || ap.snapshotTs || ts);
      const apAgeMs = Number.isFinite(apAt) && apAt > 0
        ? Math.max(0, now - apAt) : ageMs;
      const apStale = ap.stale === true ||
        (apAgeMs !== null && apAgeMs > MIKROTIK_PRESENCE_MAX_AGE_MS);
      clients.apVoucher = { ...ap, stale: apStale, ageMs: apAgeMs,
        staleLabel: apStale
          ? 'data AP terakhir ' + fmtDataAgeLabel(apAgeMs) +
            ' lalu (basi)'
          : (ap.staleLabel ?? null) };
    }
  }
  return { ...payload, clients, cached: true, stale: true, ageMs,
    staleLabel: 'data terakhir ' + fmtDataAgeLabel(ageMs) +
      ' lalu (basi)' };
}

const isFixtureProcess = /[\\/]scripts[\\/]test-[^\\/]+\.js$/.test(String(process.argv[1] || ''));
const trafficStatsStore = createTrafficStatsStore({
  filePath: process.env.NOC_TRAFFIC_STATS_FILE ||
    (isFixtureProcess ? null : path.join(__dirname, '..', 'data', 'noc-traffic-stats.json'))
});
let lastTrafficStatsRecordAt = 0;

// Pelacak kehadiran user PPPoE untuk suara AI NOC (offline terkonfirmasi
// 5 menit, online kembali, offline >1 hari berkala 12 jam, anti-spam
// massal). State di data/ agar hitungan >1 hari selamat dari restart;
// berkas ini tidak ikut manifest update.
const presenceTracker = createPresenceTracker({
  filePath: process.env.NOC_PRESENCE_FILE ||
    (isFixtureProcess ? null : path.join(__dirname, '..', 'data', 'noc-user-presence.json'))
});
let customerLabelCache = { at: 0, map: new Map() };
// Panel ringkas pengganti tabel Interface: bandwidth/offline harian
// per secret PPPoE (pelanggan + AP voucher), persisten di data/.
const topPanelsTracker = createTopPanelsTracker({
  filePath: process.env.NOC_TOP_PANELS_FILE ||
    (isFixtureProcess ? null : path.join(__dirname, '..', 'data', 'noc-pppoe-daily.json'))
});
let topSellerCache = { at: 0, rows: null };
// Insiden ONT offline >15 menit: suara Cindy + Telegram + notifikasi aplikasi Admin/Teknisi (tanpa WA),
// pengingat tiap 1 jam. State persisten anti dobel sesudah restart.
const ontOfflineTracker = createOntOfflineTracker({
  filePath: process.env.NOC_ONT_OFFLINE_FILE ||
    (isFixtureProcess ? null : path.join(__dirname, '..', 'data', 'noc-ont-offline.json'))
});
let lastOntOfflineCheckAt = 0;
function dispatchOntOfflineEvents(events) {
  if (!events || !events.length) return { app: 0, whatsappQueued: 0 };
  let app = 0, whatsappQueued = 0;
  for (const ev of events) {
    const mass = String(ev.type || '').endsWith('-mass');
    const reminder = String(ev.type || '').includes('reminder');
    const online = String(ev.type || '').startsWith('ont-online');
    const label = ev.label || 'Belum cocok akun PPPoE';
    const duration = fmtOntDuration(ev.offlineMs);
    const title = online
      ? (mass ? `🟢 ${ev.count} ONT pulih` : `🟢 ONT pulih: ${label}`)
      : reminder
        ? (mass ? `⏰ Pengingat: ${ev.count} ONT masih offline` : `⏰ Pengingat ONT offline: ${label}`)
        : (mass ? `🚨 ${ev.count} ONT offline` : `🚨 ONT offline: ${label}`);
    const body = online
      ? (mass ? `${ev.count} ONT online kembali, antara lain ${label}.`
        : `${label} online kembali${ev.offlineMs ? ` sesudah offline ${duration}` : ''}.`)
      : (mass ? `${ev.count} ONT offline lebih dari 15 menit, antara lain ${label}. Offline terlama ${duration}. Mohon ditindaklanjuti.`
        : `${label} offline ${duration}${ev.matched ? '' : ' dan belum cocok akun PPPoE PPPoE'}. Mohon ditindaklanjuti.`);
    const speech = online
      ? (mass ? `Pemberitahuan. ${ev.count} ONT online kembali, antara lain ${ev.speechLabel || label}.`
        : `${ev.speechLabel || label} online kembali.`)
      : reminder
        ? (mass ? `Pengingat. ${ev.count} ONT masih offline, antara lain ${ev.speechLabel || label}. Offline terlama ${duration}. Mohon ditindaklanjuti.`
          : `Pengingat. ${ev.speechLabel || label} masih offline ${duration}. Mohon ditindaklanjuti.`)
        : (mass ? `Peringatan. ${ev.count} ONT offline lebih dari lima belas menit, antara lain ${ev.speechLabel || label}. Mohon periksa jaringan.`
          : `Peringatan. ${ev.speechLabel || label} offline ${duration}. Mohon ditindaklanjuti.`);
    try {
      const adminNotify = require('./adminNotifyService');
      if (adminNotify.notify({
        dedupeKey: ev.dedupeKey, type: ev.type.replace(/-/g, '_'),
        severity: online ? 'info' : 'warning', title, body, speech,
        payload: { secretName: ev.secretName || null, customerName: ev.customerName || null,
          category: ev.category || null, matched: ev.matched === true,
          count: ev.count || 1, offlineMs: ev.offlineMs || null }
      })) app++;
    } catch (e) { logger.warn('[NOC ONT] notif aplikasi: ' + e.message); }
  }
  return { app, whatsappQueued: 0, telegramViaAdminNotify: true };
}
function recentAttendanceEvents() {
  try {
    return require('./adminNotifyService').recentAttendanceEvents(20).map(ev => ({
      id: ev.id,
      type: ev.type,
      title: ev.title,
      body: ev.body,
      speech: ev.speech,
      createdTs: ev.createdTs,
      employeeName: ev.payload && ev.payload.employeeName || null,
      action: ev.payload && ev.payload.action || null,
      clock: ev.payload && ev.payload.clock || null
    }));
  } catch (_) { return []; }
}
function enrichAcsOntIdentities(acsStats, input = {}) {
  if (!acsStats || typeof acsStats !== 'object') return acsStats;
  const index = buildOntIdentityIndex(input);
  const enrichList = (list) => (Array.isArray(list) ? list.map(x => enrichOntAlert(x, index)) : []);
  return {
    ...acsStats,
    worstRx: enrichList(acsStats.worstRx),
    worstRxFresh: enrichList(acsStats.worstRxFresh),
    worstRxStale: enrichList(acsStats.worstRxStale),
    weakRx: enrichList(acsStats.weakRx),
    longestOffline: enrichList(acsStats.longestOffline),
    devices: enrichList(acsStats.devices),
    servers: (acsStats.servers || []).map(srv => ({
      ...srv, worstRx: enrichList(srv.worstRx),
      worstRxFresh: enrichList(srv.worstRxFresh),
      worstRxStale: enrichList(srv.worstRxStale),
      weakRx: enrichList(srv.weakRx),
      longestOffline: enrichList(srv.longestOffline)
    }))
  };
}
function pppoeCustomerLabels(now) {
  if (now - customerLabelCache.at < 60000) return customerLabelCache.map;
  const map = new Map();
  try {
    const rows = db.prepare(
      "SELECT name, pppoe_username FROM customers WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''"
    ).all();
    for (const r of rows) {
      const username = String(r.pppoe_username || '').trim();
      const name = String(r.name || '').trim();
      if (username && name) map.set(username, name);
    }
  } catch (_) { /* label jatuh ke komentar secret / username */ }
  customerLabelCache = { at: now, map };
  return map;
}

/**
 * Beri makan pelacak HANYA bila secret + sesi PPPoE benar terbaca.
 * Fetch gagal / router putus tidak boleh membunyikan semua user offline.
 */
function feedPresenceTracker(pppoeBundle, now) {
  const activeRes = pppoeBundle && pppoeBundle.results.pppActive;
  const secretsRes = pppoeBundle && pppoeBundle.results.pppSecrets;
  // Roster secret basi (query gagal, cache lama) tidak boleh
  // memberi makan pelacak: secret yang sudah dihapus/dinonaktifkan
  // sesudah bacaan terakhir akan tampak offline dan diumumkan.
  if (!pppoeBundle || !pppoeBundle.connected ||
      isStaleMenuResult(activeRes, now) ||
      isStaleMenuResult(secretsRes, now)) {
    return presenceTracker.recentEvents(now);
  }
  const labels = pppoeCustomerLabels(now);
  const roster = [];
  for (const secret of secretsRes.data || []) {
    const svc = String(secret.service || '').trim().toLowerCase();
    if (!(svc === 'pppoe' || svc === 'any' || svc === '')) continue;
    if (toBool(secret.disabled)) continue;
    const username = String(secret.name || '').trim();
    if (!username) continue;
    // Aturan Imam: secret tidak diinput Billing = AP voucher, bukan
    // pelanggan tagihan. Suara offline pelanggan hanya untuk yang
    // benar-benar ada di Billing; AP punya peringatan khusus sendiri.
    const label = labels.get(username) ||
      [...labels.entries()].find(([u]) => u.toLowerCase() === username.toLowerCase())?.[1];
    if (!label) continue;
    roster.push({ username, label });
  }
  const activeUsers = (activeRes.data || [])
    .filter(row => {
      const svc = String(row.service || '').trim().toLowerCase();
      return svc === 'pppoe' || svc === '';
    })
    .map(row => String(row.name || row.user || '').trim())
    .filter(Boolean);
  presenceTracker.observe(roster, activeUsers, now);
  return presenceTracker.recentEvents(now);
}

/**
 * Beri makan panel ringkas HANYA bila secret + sesi PPPoE benar
 * terbaca. Semua secret aktif ikut: pelanggan tagihan berlabel nama
 * pelanggan, secret tidak diinput Billing = AP Voucher berlabel
 * lokasi AP (bila diisi) — secret selalu ikut tampil.
 * Counter byte dari interface sesi <pppoe-username>: tx = download
 * ke pelanggan/AP, rx = upload dari pelanggan/AP.
 */
function feedTopPanels(pppoeBundle, pppoeIfaces, apVoucher, now) {
  const activeRes = pppoeBundle && pppoeBundle.results.pppActive;
  const secretsRes = pppoeBundle && pppoeBundle.results.pppSecrets;
  if (!pppoeBundle || !pppoeBundle.connected ||
      isStaleMenuResult(activeRes, now) ||
      isStaleMenuResult(secretsRes, now)) {
    return topPanelsTracker.panels(now);
  }
  const labels = pppoeCustomerLabels(now);
  const labelByLower = new Map(
    [...labels.entries()].map(([u, name]) => [u.toLowerCase(), name]));
  const apByLower = new Map(
    ((apVoucher && apVoucher.items) || [])
      .map(ap => [String(ap.secretName || '').toLowerCase(), ap]));
  const roster = [];
  for (const secret of secretsRes.data || []) {
    const svc = String(secret.service || '').trim().toLowerCase();
    if (!(svc === 'pppoe' || svc === 'any' || svc === '')) continue;
    if (toBool(secret.disabled)) continue;
    const username = String(secret.name || '').trim();
    if (!username) continue;
    const customerName = labels.get(username) || labelByLower.get(username.toLowerCase());
    if (customerName) {
      roster.push({ username, label: customerName, category: 'pelanggan' });
    } else {
      const ap = apByLower.get(username.toLowerCase());
      roster.push({
        username,
        label: (ap && ap.locationName) || `AP Voucher ${username}`,
        category: 'ap'
      });
    }
  }
  const ifaceByUser = new Map();
  for (const iface of (pppoeIfaces && pppoeIfaces.formatted) || []) {
    if (!iface.isDynamic) continue;
    const uname = String(iface.name || '').replace(/^<pppoe-/i, '').replace(/>$/, '').trim();
    if (!uname) continue;
    const prev = ifaceByUser.get(uname.toLowerCase());
    // Satu secret bisa >1 sesi (only-one=no): counter dijumlah.
    ifaceByUser.set(uname.toLowerCase(), {
      downBytes: (prev ? prev.downBytes : 0) + (Number(iface.bytesOut) || 0),
      upBytes: (prev ? prev.upBytes : 0) + (Number(iface.bytesIn) || 0)
    });
  }
  const active = new Map();
  for (const row of activeRes.data || []) {
    const svc = String(row.service || '').trim().toLowerCase();
    if (!(svc === 'pppoe' || svc === '')) continue;
    const username = String(row.name || row.user || '').trim();
    if (!username || active.has(username)) continue;
    active.set(username, ifaceByUser.get(username.toLowerCase()) || null);
  }
  topPanelsTracker.observe(roster, active, now);
  return topPanelsTracker.panels(now);
}

/**
 * 5 Seller penjualan voucher terbanyak hari ini: hanya jumlah
 * transaksi, TANPA nominal/omzet (privasi keuangan di NOC live).
 */
function topSellerSales(now) {
  if (topSellerCache.rows && now - topSellerCache.at < 60000) {
    return topSellerCache.rows;
  }
  let rows = null;
  try {
    rows = db.prepare(`
      SELECT a.name AS name, COUNT(*) AS sales_count
      FROM agent_transactions t
      JOIN agents a ON a.id = t.agent_id
      WHERE LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale'
        AND date(t.created_at) = date('now', 'localtime')
      GROUP BY t.agent_id, a.name
      ORDER BY sales_count DESC, a.name ASC
      LIMIT 5`).all().map(r => ({
        name: String(r.name || '').trim() || 'Seller tanpa nama',
        salesCount: Number(r.sales_count) || 0
      }));
  } catch (_) { rows = null; }
  topSellerCache = { at: now, rows };
  return rows;
}

function operationsSummary() {
  let openTickets = null, staleTickets24h = null;
  try {
    // Audit43 #4: open/stale hanya status aktif; selesai
    // legacy (done/completed/selesai/ditutup) + batal bukan
    // tiket terbuka, 'In Progress' tetap aktif.
    const row = db.prepare(`SELECT
      SUM(CASE WHEN REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'__','_'),'__','_') IN
        ('open','in_progress','pending') THEN 1 ELSE 0 END) AS open_c,
      SUM(CASE WHEN REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'__','_'),'__','_') IN
        ('open','in_progress','pending')
        AND (julianday(NOW_LOCAL()) - julianday(
          CASE WHEN scheduled_at IS NOT NULL AND scheduled_at > created_at
               THEN scheduled_at ELSE created_at END)) * 24 >= 24
        THEN 1 ELSE 0 END) AS stale_c
      FROM tickets`).get() || {};
    openTickets = Number(row.open_c || 0);
    staleTickets24h = Number(row.stale_c || 0);
  } catch (_) {}
  let lastBackup = { modifiedAt: null, ageHours: null };
  try {
    const age = require('./backupService').latestLocalBackupAge();
    lastBackup = { modifiedAt: age.modifiedAt || null, ageHours: age.ageHours ?? null };
  } catch (_) {}
  return { openTickets, staleTickets24h, lastBackup };
}
/**
 * True hanya untuk TV NOC yang dikenal: loopback, atau IP persis
 * di allowlist setting noc_tv_ips (array / string koma), tanpa
 * header proxy (Cloudflare/XFF). Setting kosong memakai preset
 * TV LAN Imam 192.168.4.14 (APK NOC TV mengakses langsung
 * http://192.168.4.53:3001/noc?tv=1 dari TV itu). IP privat
 * lain — termasuk pelanggan LAN — adalah publik tersaring,
 * bukan TV data penuh+nominal (audit putaran 20). Akses lewat
 * tunnel/www selalu membawa header proxy, jadi tetap tersaring.
 * Fungsi mandiri (tanpa helper luar) agar bisa diuji murni.
 */
function isLanTvRequest(ip, headers) {
  const h = headers || {};
  if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h['x-real-ip']) return false;
  let raw = String(ip || '').trim().toLowerCase();
  if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1);
  raw = raw.split('%')[0].replace(/^::ffff:/, '');
  if (raw === '::1') return true;
  const normV4 = (value) => {
    const m = String(value || '').trim().toLowerCase()
      .replace(/^::ffff:/, '')
      .match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return '';
    const parts = m.slice(1).map(Number);
    return parts.every((n) => n <= 255) ? parts.join('.') : '';
  };
  const clientIp = normV4(raw);
  if (!clientIp) return false;
  if (clientIp.startsWith('127.')) return true;
  let configured = null;
  try {
    if (typeof getSetting === 'function') {
      configured = getSetting('noc_tv_ips', null);
    }
  } catch (_) { configured = null; }
  const items = Array.isArray(configured) ? configured
    : (typeof configured === 'string' && configured.trim()
      ? configured.split(/[\s,;]+/) : []);
  const allowlist = items.map(normV4).filter(Boolean);
  const effective = allowlist.length ? allowlist : ['192.168.4.14'];
  return effective.includes(clientIp);
}

let pendingTrafficPeak = null;
let lastCombinedKnownSample = null;
let suspectTrafficPeak = null;

let cachedBlockedCount = 0;
let lastBlockedCountCheck = 0;
let lastClientActivityTime = 0;

// Cache ACS TR-069. Sumber hanya yang benar-benar dikonfigurasi:
// ACS bawaan billing (use_builtin_acs), ACS eksternal NBI (genieacs_url,
// bisa GenieACS maupun GobesNet-ACS-Rust), dan server tambahan aktif.
// configured/available membedakan "belum dikonfigurasi / tidak terjangkau"
// dari "0 ONT" yang jujur.
let cachedAcsStats = {
  total: null, online: null, critical: 0, staleCritical: 0,
  weak: 0, rxWeak: 0, staleWeak: 0, losCount: 0, losFresh: 0, losStale: 0,
  rxKnown: 0, rxUnknown: 0, worstRx: [], worstRxFresh: [], worstRxStale: [],
  weakRx: [], longestOffline: [], redamanOk: false, opticalOk: false,
  onlinePercent: null,
  configured: false, available: false, partial: false, pending: true, stale: false,
  servers: [], lastUpdated: null, lastSuccessAt: null
};
let lastAcsFetchTime = 0;
let isAcsFetching = false;
// Nama sesi PPPoE aktif bacaan bundle NOC terakhir (tanpa query
// MikroTik tambahan): definisi online ONT disamakan dengan Dashboard
// (customerDevice.mapDeviceData: inform segar ATAU sesi PPPoE aktif).
// Dulu NOC hanya inform <=15 menit, jadi ONT yang sesinya aktif tetapi
// inform-nya basi terhitung offline di NOC dan online di Dashboard.
let lastActivePppoeNames = { names: new Set(), at: 0 };
function rememberActivePppoeNames(rows) {
  const names = new Set((Array.isArray(rows) ? rows : [])
    .map(r => String((r && (r.name || r.user)) || '').trim().toLowerCase())
    .filter(Boolean));
  lastActivePppoeNames = { names, at: Date.now() };
  return names;
}
function freshActivePppoeNames(now = Date.now()) {
  return now - lastActivePppoeNames.at <= 120000
    ? lastActivePppoeNames.names : new Set();
}
/**
 * Samakan hitungan online ONT dengan Dashboard: ONT ber-inform basi
 * tetapi sesi PPPoE-nya aktif adalah online (modem terbukti hidup),
 * bukan offline. Daftar offline terlama ikut disaring agar panel
 * tidak menyebut ONT yang sama online sekaligus offline terlama.
 */
function applyPppoeOnlineToAcs(stats, activeNames) {
  if (!stats || typeof stats !== 'object') return stats;
  const names = activeNames instanceof Set ? activeNames : new Set(
    (Array.isArray(activeNames) ? activeNames : [])
      .map(x => String(x || '').trim().toLowerCase()).filter(Boolean));
  const devices = Array.isArray(stats.devices) ? stats.devices : null;
  if (!names.size || !devices || !devices.length) {
    return { ...stats, onlineViaPppoe: 0 };
  }
  const viaPppoe = (d) => {
    const user = String((d && (d.pppoeUsername || d.secretName ||
      (d.identity && d.identity.pppoeUsername))) || '').trim().toLowerCase();
    return Boolean(user && names.has(user));
  };
  let extra = 0;
  const nextDevices = devices.map(d => {
    if (d && !d.online && viaPppoe(d)) {
      extra++;
      return { ...d, online: true, onlineViaPppoe: true,
        offlineMs: null, offlineMinutes: null };
    }
    return d;
  });
  if (!extra) return { ...stats, onlineViaPppoe: 0 };
  const total = Number(stats.total) || devices.length;
  const online = Math.min(total, (Number(stats.online) || 0) + extra);
  const longestOffline = (Array.isArray(stats.longestOffline)
    ? stats.longestOffline : []).filter(d => !(d && viaPppoe(d)));
  return {
    ...stats,
    devices: nextDevices,
    online,
    onlineViaPppoe: extra,
    onlinePercent: total > 0
      ? Number(((online / total) * 100).toFixed(1)) : stats.onlinePercent,
    longestOffline,
    longestOfflineTotal: Math.max(longestOffline.length,
      (Number(stats.longestOfflineTotal) || 0) - extra)
  };
}
const acsEndpointMemory = new Map(); // url ACS -> endpoint terbukti menjawab
const ACS_CACHE_TTL_MS = 30000; // 30 detik: ACS eksternal tidak ditanya terus-menerus sampai tidak stabil
const ACS_STALE_GRACE_MS = 120000; // satu fetch gagal tidak langsung mengosongkan panel (anti putus-nyambung)
// Label "basi" harus menyala jauh sebelum masa tenggang habis: cache
// normal berumur <= TTL + durasi fetch (<=8 dtk/endpoint), jadi umur
// >45 detik berarti fetch terakhir gagal/lambat dan angka yang tampil
// bukan bacaan sekarang. Dulu ambangnya 120 detik sehingga data umur
// 95 detik tampil "1 mnt lalu" tanpa label basi (audit 2026-12-23).
const ACS_STALE_LABEL_MS = 45000;
const ONT_FRESH_MS = 15 * 60 * 1000; // last_inform segar <= 15 menit

// ---------------------------------------------------------------------------
// Helper murni (diuji fixture; tidak menyentuh jaringan/database)
// ---------------------------------------------------------------------------

/** Boolean RouterOS: true / 'true' / 'yes' / 1 / '1' (case-insensitive). */
function toBool(v) {
  // Audit45 #5: boolean legacy sama definisi lain
  // ('aktif'/'on'/'ya' aktif; 'off'/'tidak' mati).
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    return ['true', 'yes', 'ya', 'on', 'aktif', '1', 'enabled',
      'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't', 'up']
      .includes(v.trim().toLowerCase()); // Audit46 #5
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

  const consider = (rawName, rawValue, rawType) => {
    const name = String(rawName || '').trim().toLowerCase().replace(/_/g, '-');
    let value = parseNumeric(rawValue);
    if (value === null) return;
    // RouterOS 7 memisah satuan ke field type: { name:'voltage',
    // value:'24100', type:'mV' } berarti 24.1 V, bukan sensor rusak.
    if (/^mv$/i.test(String(rawType || '').trim()) && Math.abs(value) >= 1000) {
      value = value / 1000;
    }
    if (name.includes('voltage')) {
      // Nama sensor voltase beda antar papan/RouterOS: voltage,
      // psu1-voltage, input-voltage, supply-voltage, voltage-1, dll.
      // Nilai mV tanpa field type (mis. 24100) dinormalkan ke volt.
      if (value > 60 && value <= 60000) value = value / 1000;
      // Tegangan suplai MikroTik masuk akal 3..60 V (5V USB s.d. 57V PoE).
      if (value >= 3 && value <= 60) {
        voltageCandidates.push({ value, priority: name === 'voltage' ? 0 : 1, source: name });
      }
    } else if (name.includes('temperature')) {
      // Suhu board/CPU router yang berjalan: >0..125 C. 0/-127 = sentinel.
      // Prioritas sensor papan dulu, lalu umum, terakhir CPU, agar
      // label jujur mengikuti sumber yang benar-benar terbaca.
      if (value > 0 && value <= 125) {
        const priority = name.includes('board') ? 0 : (name.includes('cpu') ? 2 : 1);
        temperatureCandidates.push({ value, priority, source: name });
      }
    }
  };

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.name !== undefined && row.value !== undefined) {
      // RouterOS 7: { name, value, type }
      consider(row.name, row.value, row.type);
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
  // Batas kata: "plan/front/responsive/wanita" bukan peran
  // LAN/ONT/PON/WAN; "ether2-LAN1", "olt2", "hotspotVoucher" cocok.
  return interfaceRoles.hasKeywordToken(
    `${String(name || '')} ${String(comment || '')}`, ROLE_KEYWORDS);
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
  // Hanya bukti rute default. Nama ISP/WAN dan traffic bukan bukti pasti;
  // tanpa rute terbaca hasilnya null, bukan tebakan.
  const ev = interfaceRoles.detectUplinkEvidence({
    routes: routesRaw, interfaces: interfacesRaw
  });
  return ev.definite ? ev.name : null;
}

/** Hasil fetch yang jujur: kegagalan tidak ditelan menjadi []. */
function settle(promise, startedAt) {
  // startedAt = waktu query dikirim; counter interface dibaca router
  // di awal print, jadi delta rate memakai startedAt, bukan waktu
  // respons selesai (durasi print berubah = artefak Gbps).
  const start = Number(startedAt) || Date.now();
  return Promise.resolve(promise).then(
    data => ({ ok: true, data: Array.isArray(data) ? data : (data ? [data] : []),
      error: null, fetchedAt: Date.now(), startedAt: start }),
    err => ({ ok: false, data: null,
      error: err && err.message ? err.message : String(err),
      fetchedAt: Date.now(), startedAt: start })
  );
}

/**
 * Ringkasan PPPoE dari MikroTik PPPoE.
 * active = user unik yang cocok secret; sessions = baris sesi service=pppoe
 * (termasuk dobel); orphanActive = user aktif tanpa secret.
 * Fetch gagal -> field terkait null, bukan 0.
 */
function summarizeStaleFields(results, meta = {}) {
  const now = Number(meta.now) || Date.now();
  let stale = false;
  let staleAgeMs = null;
  let fetchedAt = null;
  for (const res of results || []) {
    if (!res || !res.ok) continue;
    const ageMs = menuResultAgeMs(res, now);
    if (res.stale === true ||
        (ageMs !== null && ageMs > MIKROTIK_PRESENCE_MAX_AGE_MS)) {
      stale = true;
      if (ageMs !== null) {
        staleAgeMs = staleAgeMs === null ? ageMs
          : Math.max(staleAgeMs, ageMs);
      }
    }
    const at = Number(res.fetchedAt);
    if (Number.isFinite(at) && at > 0) {
      fetchedAt = fetchedAt === null ? at : Math.min(fetchedAt, at);
    }
  }
  return { stale, staleAgeMs,
    staleLabel: stale
      ? 'data terakhir ' + fmtDataAgeLabel(staleAgeMs) + ' lalu (basi)'
      : null,
    fetchedAt };
}
function summarizePppoe(activeRes, secretsRes, meta = {}) {
  const base = {
    available: toBool(activeRes && activeRes.ok && secretsRes && secretsRes.ok),
    configured: meta.configured === undefined || toBool(meta.configured),
    connected: meta.connected !== false,
    routerId: meta.routerId !== undefined ? meta.routerId : null,
    routerName: meta.routerName || null,
    active: null, activeUsers: null, sessions: null, orphanActive: null,
    disabledActive: null,
    offline: null, disabled: null, enabled: null, total: null, activePercent: null,
    ...summarizeStaleFields([activeRes, secretsRes], meta)
  };
  if (meta.configured === false || meta.connected === false) return base;

  // Identitas secret sama dengan klasifikasi AP/pelanggan: nama dipangkas
  // dan kapital diabaikan, baris dobel/nama kosong tidak menggelembungkan
  // penyebut. Dulu total memakai jumlah baris mentah sedangkan online
  // memakai nama persis, jadi secret bernama mirip beda kapital membuat
  // online + offline != enabled dan persennya salah.
  const identity = (v) => String(v || '').trim().toLowerCase();
  let secretByName = null;
  if (secretsRes && secretsRes.ok) {
    const secrets = (secretsRes.data || []).filter(s => {
      const svc = String(s.service || '').trim().toLowerCase();
      return svc === 'pppoe' || svc === 'any' || svc === '';
    });
    secretByName = new Map();
    for (const s of secrets) {
      const name = identity(s.name);
      if (!name) continue;
      const disabled = toBool(s.disabled);
      const prev = secretByName.get(name);
      // Baris dobel: satu identitas; yang tidak nonaktif menang agar
      // secret yang masih bisa login tidak dihitung nonaktif.
      if (!prev || (prev.disabled && !disabled)) {
        secretByName.set(name, { disabled });
      }
    }
    base.total = secretByName.size;
    base.disabled = [...secretByName.values()].filter(s => s.disabled).length;
    base.enabled = base.total - base.disabled;
  }

  if (activeRes && activeRes.ok) {
    const sessions = (activeRes.data || []).filter(s => {
      const svc = String(s.service || '').trim().toLowerCase();
      return svc === 'pppoe' || svc === '';
    });
    base.sessions = sessions.length;
    const users = new Set(sessions
      .map(s => identity(s.name || s.user)).filter(Boolean));
    base.activeUsers = users.size;
    if (secretByName) {
      let matched = 0;
      let disabledActive = 0;
      let orphan = 0;
      for (const u of users) {
        const secret = secretByName.get(u);
        if (!secret) orphan++;
        else if (secret.disabled) disabledActive++;
        else matched++;
      }
      base.active = matched;
      base.disabledActive = disabledActive;
      base.orphanActive = orphan;
      // Offline = secret tidak nonaktif yang tidak sedang online,
      // sehingga active + offline = enabled persis.
      base.offline = base.enabled - matched;
      // Persen dari secret yang tidak nonaktif: secret disabled memang
      // tidak diharapkan online, jadi tidak menekan rasio.
      base.activePercent = base.enabled > 0
        ? Number(((base.active / base.enabled) * 100).toFixed(1)) : null;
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
    available: toBool(activeRes && activeRes.ok && usersRes && usersRes.ok),
    configured: meta.configured === undefined || toBool(meta.configured),
    connected: meta.connected !== false,
    routerId: meta.routerId !== undefined ? meta.routerId : null,
    routerName: meta.routerName || null,
    active: null, activeSessions: null, activeUsers: null,
    total: null, enabled: null, disabled: null, activePercent: null,
    ...summarizeStaleFields([activeRes, usersRes], meta)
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
      rows.map(r => String(r.user || r.name || '').trim().toLowerCase()).filter(Boolean)
    ).size;
  }
  if (usersRes && usersRes.ok) {
    const rows = usersRes.data || [];
    const disabled = rows.filter(r => toBool(r.disabled)).length;
    base.total = rows.length;
    base.disabled = disabled;
    base.enabled = rows.length - disabled;
  }
  // Rasio dari user unik yang online / user tidak nonaktif, bukan sesi
  // (satu user bisa banyak sesi sehingga sesi/total bisa >100%).
  if (base.activeUsers !== null && base.enabled > 0) {
    base.activePercent = Math.min(100,
      Number(((base.activeUsers / base.enabled) * 100).toFixed(1)));
  }
  return base;
}

/** RX optik ONT (dBm), skala sama dengan Dashboard: -2450 -> -24,5,
 *  nilai daya mentah positif dikonversi, 0/65535 (LOS) -> null. Dulu
 *  NOC menolak nilai berskala sehingga RX tampil tidak terbaca padahal
 *  Dashboard membacanya. */
function parseOpticalRx(v) {
  return normalizeRxDbm(v);
}


/** Kesehatan PON/OLT untuk panel kanan NOC (atas keputusan Imam). Angka dari OLT asli lewat
 *  oltService (cache 120 detik di sana); kapasitas EPON 64 / GPON 128
 *  hanya bila tipe PON terbaca, selain itu null jujur (tidak dikarang).
 *  PON tanpa ONU tetap ditampilkan 1..4 untuk OLT 4 PON bila PON lain
 *  terbaca, agar kapasitas kosong terlihat. */
function shapePonHealth(stats, now = Date.now()) {
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const summaries = Array.isArray(stats && stats.olts_summary) ? stats.olts_summary : [];
  const onus = Array.isArray(stats && stats.onus) ? stats.onus : [];
  if (!summaries.length) {
    return { available: false, pending: false, configured: false, stale: false,
      partial: false, unmatchedOnuCount: 0,
      total: null, online: null, offline: null, pons: [], fetchedAt: null,
      ageMs: null, error: 'OLT belum dikonfigurasi' };
  }
  const byKey = new Map();
  const ensure = (sum, ponPort) => {
    const key = `${sum.id}|${ponPort}`;
    if (!byKey.has(key)) {
      // pon_type ringkasan, jatuh ke detected_pon_type hasil deteksi
      // identitas (jalur Telnet tidak punya profil SNMP).
      const ponType = String(sum.pon_type || sum.detected_pon_type || '').toLowerCase();
      const capacity = ponType.includes('gpon') ? 128 : ponType.includes('epon') ? 64 : null;
      byKey.set(key, {
        oltId: sum.id, oltName: sum.name || 'OLT', ponPort: Number(ponPort),
        ponType: ponType || null, onuCount: 0, online: 0, offline: 0,
        capacity, capacityAssumed: capacity !== null
      });
    }
    return byKey.get(key);
  };
  let unmatchedOnuCount = 0;
  for (const o of onus) {
    const pon = Number(o.pon_port);
    if (!Number.isFinite(pon) || pon <= 0) { unmatchedOnuCount++; continue; }
    const sum = summaries.find(x => String(x.id) === String(o.olt_id));
    // ONU dari OLT yang tidak ada di ringkasan TIDAK boleh menempel
    // ke OLT pertama: hitungannya jadi partial, bukan PON karangan.
    if (!sum) { unmatchedOnuCount++; continue; }
    const row = ensure(sum, pon);
    row.onuCount++;
    if (o.online) row.online++; else row.offline++;
  }
  // OLT 4 PON (HSGQ-E04ID): PON kosong tetap tampil bila ada PON terbaca.
  for (const sum of summaries) {
    const seen = [...byKey.values()].filter(r => String(r.oltId) === String(sum.id));
    if (seen.length && Math.max(...seen.map(r => r.ponPort)) <= 4) {
      for (let pon = 1; pon <= 4; pon++) ensure(sum, pon);
    }
  }
  const pons = [...byKey.values()].map(r => {
    const free = r.capacity !== null ? Math.max(0, r.capacity - r.onuCount) : null;
    const usedPercent = r.capacity ? Math.round(r.onuCount / r.capacity * 1000) / 10 : null;
    const full = free === 0;
    return { ...r, freePorts: free, usedPercent, full,
      // Hampir penuh terpisah dari penuh agar alert/ticker tidak dobel.
      nearFull: !full && usedPercent !== null && usedPercent >= 85 };
  }).sort((a, b) => String(a.oltName).localeCompare(String(b.oltName)) || a.ponPort - b.ponPort);
  const fetchedAtRaw = stats.cached_at ? new Date(stats.cached_at).getTime() : now;
  const fetchedAt = Number.isFinite(fetchedAtRaw) ? fetchedAtRaw : now;
  const ageMs = Math.max(0, now - fetchedAt);
  const anyError = summaries.some(x => x.error) || Boolean(stats.error);
  const partial = toBool(stats.partial) || anyError || unmatchedOnuCount > 0;
  return {
    available: pons.length > 0 || summaries.some(x => x.status === 'Online'),
    pending: false, configured: true,
    // Cache OLT 120 dtk + cache NOC 60 dtk: lewat 180 dtk data basi
    // walau flag stale sumber belum menyala.
    stale: toBool(stats.stale) || summaries.some(x => x.stale) || ageMs > 180000,
    partial, unmatchedOnuCount,
    // null tetap null (Number(null) === 0 adalah akar total palsu).
    total: numOrNull(stats.onus_total),
    online: numOrNull(stats.onus_online),
    offline: numOrNull(stats.onus_offline),
    // Jumlah ONU yang benar-benar terpetakan ke baris PON; bila
    // lebih kecil dari total, UI menyebut selisihnya (belum
    // terpetakan), bukan membiarkan jumlah PON != total OLT.
    ponOnuCount: pons.reduce((s, r) => s + (Number(r.onuCount) || 0), 0),
    pons, fetchedAt, ageMs,
    error: pons.length
      ? (partial ? 'Sebagian data OLT belum terbaca' : null)
      : 'Data PON belum terbaca dari OLT'
  };
}
let oltPonCache = { at: 0, data: null };
let oltPonPromise = null;
/** Salinan oltPon dengan umur dihitung ulang + stale jujur. */
function withOltPonAge(data, now = Date.now()) {
  if (!data || typeof data !== 'object') return data;
  const ageMs = data.fetchedAt ? Math.max(0, now - data.fetchedAt) : null;
  return { ...data, ageMs,
    stale: toBool(data.stale) || Boolean(data.refreshError) ||
      (ageMs !== null && ageMs > 180000) };
}
function refreshOltPonHealth() {
  if (oltPonPromise) return oltPonPromise;
  oltPonPromise = (async () => {
    try {
      const oltService = require('./oltService');
      const stats = await oltService.getAllOltsStats(true);
      oltPonCache = { at: Date.now(), data: shapePonHealth(stats) };
    } catch (e) {
      logger.warn('[NOC PON] ' + e.message);
      const now = Date.now();
      if (oltPonCache.data && oltPonCache.data.fetchedAt) {
        // Refresh gagal: data terakhir tetap tampil TETAPI berflag
        // stale + umur nyata + penanda gagal, bukan tampak segar.
        // at dimajukan agar poll berikut tidak menghantam OLT terus;
        // fetchedAt asal tidak diubah sehingga umur terus berjalan.
        oltPonCache = { at: now, data: withOltPonAge({
          ...oltPonCache.data, stale: true,
          refreshError: 'Refresh data PON gagal, menampilkan data terakhir',
          lastRefreshFailedAt: now
        }, now) };
      } else {
        oltPonCache = { at: now, data: { available: false, pending: false,
          configured: true, stale: false, partial: false, unmatchedOnuCount: 0,
          total: null, online: null, offline: null,
          pons: [], fetchedAt: null, ageMs: null,
          refreshError: 'Refresh data PON gagal',
          lastRefreshFailedAt: now,
          error: 'Data PON belum terbaca dari OLT' } };
      }
    } finally { oltPonPromise = null; }
    return withOltPonAge(oltPonCache.data);
  })();
  return oltPonPromise;
}
async function getOltPonHealth() {
  const now = Date.now();
  if (oltPonCache.data && now - oltPonCache.at < 60000) {
    return withOltPonAge(oltPonCache.data, now);
  }
  if (isFixtureProcess) {
    return { available: false, pending: true, configured: true, stale: false,
      partial: false, unmatchedOnuCount: 0,
      total: null, online: null, offline: null, pons: [], fetchedAt: null, ageMs: null, error: null };
  }
  // Jangan menahan poll NOC 2,5 detik menunggu SNMP OLT: beri data
  // terakhir / status memuat, refresh jalan di latar.
  const pending = refreshOltPonHealth();
  const raced = await Promise.race([
    pending,
    new Promise(resolve => setTimeout(() => resolve(null), 700))
  ]);
  if (raced) return withOltPonAge(raced);
  if (oltPonCache.data) {
    return withOltPonAge({ ...oltPonCache.data, stale: true });
  }
  return { available: false, pending: true, configured: true, stale: false,
    partial: false, unmatchedOnuCount: 0,
    total: null, online: null, offline: null, pons: [], fetchedAt: null, ageMs: null, error: null };
}

/**
 * "Redaman OK" hanya bila benar-benar terbukti: ACS tersedia segar,
 * tidak partial, ada ONT, dan weak/critical/staleCritical/LOS/
 * rxUnknown semuanya 0. Payload saja yang memutuskan; view cukup
 * membaca acs.redamanOk, tidak menebak dari sebagian angka.
 */
function opticalOk(acs) {
  const a = acs && typeof acs === 'object' ? acs : {};
  const zero = (v) => Number(v || 0) === 0;
  return Boolean(toBool(a.available) && !toBool(a.pending) && !toBool(a.partial) && !toBool(a.stale) && // Audit46 #5
    Number(a.total) > 0 && zero(a.critical) && zero(a.staleCritical) &&
    zero(a.weak ?? a.rxWeak) && zero(a.losCount) && zero(a.rxUnknown));
}

/**
 * SATU daftar peringatan server, dibangun sesudah interface + ACS +
 * oltPon semuanya diketahui. Warning, health.reasons, ticker, dan
 * suara wajib membaca daftar ini agar tidak beda cerita antar panel.
 * Bentuk tiap alert: { id, type, severity, count, stale, message,
 * items? } — id = type (agregat per jenis, count = jumlah akar).
 *
 * interfaceGroups: [{ routerId, routerName, interfaces }] dari semua
 * MikroTik (dedupe router yang sama oleh pemanggil). Alarm anak
 * bridge/VLAN sudah disembunyikan ke akarnya di bundleInterfaces;
 * di sini alarmSuppressedBy tetap dihormati bila ada.
 *
 * Debounce port: interface-down baru masuk alert sesudah terlihat
 * down pada >=2 pembangunan payload DAN >=2,5 detik sejak pertama
 * terlihat (flap satu poll tidak membunyikan alarm; down nyata
 * hanya tertunda satu poll). State diserahkan pemanggil agar
 * fungsi ini murni/teruji; tanpa state = tanpa debounce.
 */
const INTERFACE_DOWN_DEBOUNCE_MS = 2500;
function buildNocAlerts(input = {}) {
  const now = Number(input.now) || Date.now();
  const acs = input.acs && typeof input.acs === 'object' ? input.acs : {};
  const oltPon = input.oltPon && typeof input.oltPon === 'object' ? input.oltPon : {};
  const groups = Array.isArray(input.interfaceGroups) ? input.interfaceGroups : [];
  const alerts = [];
  const push = (type, severity, count, stale, message, extra = {}) => {
    if (!(Number(count) > 0)) return;
    alerts.push({ id: type, type, severity, count: Number(count),
      stale: Boolean(stale), message, ...extra });
  };

  // --- Port/interface down (akar saja, ter-debounce) ---
  const downRoots = [];
  const seenRouters = new Set();
  for (const g of groups) {
    // Router tidak terbaca (interface kosong) bukan bukti port
    // pulih: jangan prune state debounce-nya.
    if (!g || !Array.isArray(g.interfaces) || !g.interfaces.length) continue;
    const rid = String(g.routerId);
    if (seenRouters.has(rid)) continue;
    seenRouters.add(rid);
    const deduped = interfaceRoles.dedupeInterfaceAlarms(
      Array.isArray(g.interfaces) ? g.interfaces : []);
    for (const root of deduped.roots) {
      downRoots.push({
        routerId: g.routerId ?? null,
        routerName: g.routerName || null,
        name: root.name,
        suppressed: root.alarmSuppressed || []
      });
    }
  }
  let confirmedRoots = downRoots;
  const state = input.debounceState instanceof Map ? input.debounceState : null;
  if (state) {
    const currentKeys = new Set();
    confirmedRoots = [];
    for (const root of downRoots) {
      const key = `${root.routerId}|${root.name}`;
      currentKeys.add(key);
      const prev = state.get(key);
      if (!prev) {
        state.set(key, { firstSeenAt: now, observations: 1 });
      } else {
        prev.observations++;
        if (prev.observations >= 2 &&
            now - prev.firstSeenAt >= INTERFACE_DOWN_DEBOUNCE_MS) {
          confirmedRoots.push(root);
        }
      }
    }
    // Port yang sudah pulih (routernya terbaca, port tidak down
    // lagi) dibuang dari state agar down berikutnya di-debounce
    // dari awal; router yang tidak terbaca tidak menghapus state.
    for (const key of [...state.keys()]) {
      const rid = key.split('|')[0];
      if (seenRouters.has(rid) && !currentKeys.has(key)) state.delete(key);
    }
  }
  if (confirmedRoots.length) {
    const names = confirmedRoots.map(r =>
      `${r.routerName ? r.routerName + ': ' : ''}${r.name}` +
      (r.suppressed.length ? ` (ikut putus: ${r.suppressed.join(', ')})` : ''));
    const shown = names.slice(0, 5).join(', ') +
      (names.length > 5 ? `, dan ${names.length - 5} jalur lainnya` : '');
    push('interface-down', 'critical', confirmedRoots.length, false,
      `Jalur putus: ${shown}`, { items: confirmedRoots });
  }

  // --- PON penuh / hampir penuh ---
  const pons = Array.isArray(oltPon.pons) ? oltPon.pons : [];
  const ponLabel = (r) => `PON ${r.ponPort}` +
    (r.capacity !== null && r.capacity !== undefined
      ? ` ${r.onuCount}/${r.capacity} ONU` : ` ${r.onuCount} ONU`);
  const fullPons = pons.filter(r => r.full);
  const nearPons = pons.filter(r => r.nearFull && !r.full);
  push('pon-full', 'critical', fullPons.length, oltPon.stale,
    `PON penuh: ${fullPons.map(ponLabel).join(', ')}${oltPon.stale ? ' (data terakhir)' : ''}`,
    { items: fullPons.map(r => ({ oltId: r.oltId ?? null, oltName: r.oltName || null,
      ponPort: r.ponPort, onuCount: r.onuCount, capacity: r.capacity ?? null })) });
  push('pon-near', 'warning', nearPons.length, oltPon.stale,
    `PON hampir penuh: ${nearPons.map(ponLabel).join(', ')}${oltPon.stale ? ' (data terakhir)' : ''}`,
    { items: nearPons.map(r => ({ oltId: r.oltId ?? null, oltName: r.oltName || null,
      ponPort: r.ponPort, onuCount: r.onuCount, capacity: r.capacity ?? null })) });
  if ((oltPon.configured === undefined || toBool(oltPon.configured)) && !toBool(oltPon.pending) && toBool(oltPon.stale)) {
    const ageMin = oltPon.ageMs !== null && oltPon.ageMs !== undefined
      ? Math.max(1, Math.round(oltPon.ageMs / 60000)) : null;
    push('pon-stale', 'warning', 1, true,
      `Data PON basi${ageMin ? ` (${ageMin} menit lalu)` : ''}, menampilkan data terakhir`);
  }
  if ((oltPon.configured === undefined || toBool(oltPon.configured)) && !toBool(oltPon.pending) && toBool(oltPon.partial)) {
    push('pon-partial', 'warning',
      Math.max(1, Number(oltPon.unmatchedOnuCount) || 1), oltPon.stale,
      'Sebagian data OLT/PON belum terbaca');
  }

  // --- Redaman RX / ACS ---
  // Satu definisi dengan banner Dashboard (dashboardSnapshotService):
  // type/severity/count/stale/message tidak boleh beda antar layar.
  alerts.push(...acsAlertsFromStats(acs));

  const rank = { critical: 0, warning: 1, info: 2 };
  alerts.sort((a, b) => (rank[a.severity] - rank[b.severity]) ||
    a.type.localeCompare(b.type));
  return alerts;
}

/** Pesan alert yang masuk warning, tanpa dobel peringatan lama. */
function alertWarningMessages(alerts, existingWarnings = []) {
  const existing = (Array.isArray(existingWarnings) ? existingWarnings : [])
    .join(' • ');
  return (Array.isArray(alerts) ? alerts : [])
    .filter(a => a && a.message)
    .filter(a => !(a.type === 'acs-offline' && /ACS TR-069 belum terhubung/.test(existing)))
    .filter(a => !(a.type === 'acs-partial' && /Sebagian server ACS/.test(existing)))
    .map(a => a.message)
    .filter(m => !existing.includes(m));
}

/** Kesehatan bersama NOC/publik: satu definisi DEGRADED. */
function nocHealth(payload, now = Date.now()) {
  const reasons = liveDegradation(payload, now, 6 * 60 * 1000);
  const acs = (payload && payload.acs) || {};
  // Alert terpadu adalah sumber alasan port/PON/RX; payload lama
  // tanpa alerts tetap dinilai dari angka ACS/PON-nya langsung.
  const alerts = payload && Array.isArray(payload.alerts) ? payload.alerts : null;
  if (alerts) {
    for (const a of alerts) if (a && a.type) reasons.push(a.type);
  } else {
    if (acs.configured && !acs.pending && acs.available === false) reasons.push('acs-offline');
    if (acs.partial) reasons.push('acs-partial');
    if (acs.stale) reasons.push('acs-stale');
    if (Number(acs.critical) > 0) reasons.push('rx-critical');
    if (Number(acs.weak ?? acs.rxWeak) > 0) reasons.push('rx-weak');
    if (Number(acs.staleCritical) > 0) reasons.push('rx-stale-critical');
    if (Number(acs.rxUnknown) > 0) reasons.push('rx-unknown');
    const pons = payload && payload.oltPon && Array.isArray(payload.oltPon.pons)
      ? payload.oltPon.pons : [];
    if (pons.some(r => r.full)) reasons.push('pon-full');
    if (pons.some(r => r.nearFull && !r.full)) reasons.push('pon-near');
    const ifaces = payload && Array.isArray(payload.interfaces) ? payload.interfaces : [];
    if (interfaceRoles.dedupeInterfaceAlarms(ifaces).roots.length) {
      reasons.push('interface-down');
    }
  }
  const cap = payload && payload.traffic && payload.traffic.stats && payload.traffic.stats.capacity;
  if (cap && (cap.status === 'critical' || cap.status === 'warning')) reasons.push('capacity-' + cap.status);
  if (payload && payload.warning) reasons.push('noc-warning-internal');
  const offline = toBool(payload && payload.offline);
  const uniqueReasons = [...new Set(reasons)];
  return {
    status: offline ? 'offline' : (uniqueReasons.length ? 'degraded' : 'operational'),
    degraded: offline || uniqueReasons.length > 0,
    reasons: uniqueReasons,
    timestamp: (payload && payload.timestamp) || now,
    ageMs: payload && payload.timestamp ? Math.max(0, now - payload.timestamp) : null
  };
}

/**
 * Kelas redaman satu ONT. Kritis/lemah/LOS hanya alarm bila
 * last_inform segar <= 15 menit; yang basi masuk hitungan basi
 * terpisah (tanpa ticker/suara segar). LOS segar = kritis.
 * weak segar: -27 < rx <= -25. opts.los untuk penanda LOS yang
 * sudah diekstrak (rx null).
 */
function evaluateOnt(rxRaw, lastInform, now = Date.now(), opts = {}) {
  const los = toBool(opts.los) || isLosRxValue(rxRaw);
  const rx = los ? null : parseOpticalRx(rxRaw);
  const informMs = lastInform ? new Date(lastInform).getTime() : NaN;
  const fresh = Number.isFinite(informMs) && (now - informMs) <= ONT_FRESH_MS && (now - informMs) >= -5 * 60 * 1000;
  const cls = classifyRx(rx, los);
  const criticalRx = cls === 'critical' || cls === 'los';
  const weakRx = cls === 'weak';
  return {
    rx,
    los,
    fresh,
    online: fresh,
    critical: criticalRx && fresh,
    staleCritical: criticalRx && !fresh,
    weak: weakRx && fresh,
    staleWeak: weakRx && !fresh
  };
}

function routerRoleKeyword(router) {
  const text = `${String(router.name || '')} ${String(router.description || '')}`.toLowerCase();
  const isVoucher = /voucher|hotspot/.test(text);
  // "Rumahan"/"Pelanggan" adalah nama MikroTik PPPoE di lapangan
  // (selaras techMonitoringService.routerRole).
  const isPppoe = /pppoe|rumahan|pelanggan/.test(text);
  if (isVoucher && !isPppoe) return 'voucher';
  if (isPppoe && !isVoucher) return 'pppoe';
  if (isVoucher && isPppoe) return 'dual';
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

  const firstSet = (...vals) => vals.find(v => String(v ?? '').trim() !== '');
  const explicitPppoe = byId(firstSet(s.noc_pppoe_router_id, s.pppoe_router_id));
  const explicitVoucher = byId(firstSet(s.noc_voucher_router_id, s.voucher_router_id, s.mikrotik_voucher_router_id));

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
    // Bukti bertabrakan: buang sisi tebakan, hormati sisi eksplisit.
    if (explicitVoucher && !explicitPppoe) { pppoe = null; pppoeSource = null; }
    else { voucher = null; voucherSource = null; }
  }

  // Satu-satunya router dan namanya jelas dua peran ("PPPoE + Voucher"):
  // memang satu MikroTik melayani keduanya, bukan pencampuran dua router.
  if (pool.length === 1 && routerRoleKeyword(pool[0]) === 'dual' &&
      !explicitPppoe && !explicitVoucher) {
    pppoe = pool[0]; pppoeSource = 'nama-router';
    voucher = pool[0]; voucherSource = 'nama-router';
  }

  if (!pppoe) {
    // Router terpilih / settings adalah tampilan utama = PPPoE secara bawaan,
    // kecuali router terpilih itu sendiri jelas MikroTik Voucher.
    if (selected && (!voucher || String(selected.id) !== String(voucher.id))) {
      pppoe = selected;
      pppoeSource = 'router-terpilih';
    } else if (String(selectedId) === 'settings_json' &&
        pool.some(r => String(r.id) === 'settings_json') &&
        !(voucher && s.mikrotik_host && voucher.host &&
          String(voucher.host) === String(s.mikrotik_host))) {
      // Router settings adalah MikroTik utama/PPPoE, kecuali host-nya
      // sama persis dengan MikroTik Voucher (berarti router yang sama).
      // Hanya bila entri settings memang ada di daftar router: bila
      // getNocRouters sudah menyaringnya (router DB nyata sudah lengkap),
      // jangan hidupkan lagi entri fiktif "MikroTik Utama" di sini.
      pppoe = { id: 'settings_json', name: s.mikrotik_name || 'MikroTik PPPoE' };
      pppoeSource = 'settings';
    } else if (pool.some(r => !voucher || String(r.id) !== String(voucher.id))) {
      pppoe = pool.find(r => !voucher || String(r.id) !== String(voucher.id));
      pppoeSource = 'router-aktif';
    } else {
      // Hanya MikroTik Voucher yang dikenal (atau tidak ada router sama
      // sekali): PPPoE jujur belum terkonfigurasi. Jangan mengarang
      // router settings fiktif yang lalu tampil OFFLINE di wallboard.
      pppoe = null;
      pppoeSource = null;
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

function extractRxFromParams(params) {
  if (!params || typeof params !== 'object') return null;
  return extractRxFromDevice({ params });
}

/**
 * Gabung perangkat antar-server ACS per serial: status kritis dinilai dari
 * last_inform TERBARU, supaya data kritis basi dari satu server tidak
 * menjadi alarm segar hanya karena server lain baru inform.
 * Baris terbaru menang UTUH: flag online baris lama tidak di-OR, karena
 * itu membuat ONT terhitung online padahal inform terbarunya sudah basi
 * (online di panel, tetapi kritisnya dihitung basi dan tidak masuk
 * daftar offline — tiga angka saling bertentangan).
 */
function mergeOntDevice(map, key, entry) {
  if (!key) return;
  const existing = map.get(key);
  if (!existing) { map.set(key, entry); return; }
  const existingMs = existing.lastInformMs || 0;
  const entryMs = entry.lastInformMs || 0;
  if (entryMs >= existingMs) map.set(key, entry);
}

/** Kunci identitas ONT ternormalisasi (serial/deviceId/label). */
function ontIdentityKeys(entry) {
  const identity = (entry && entry.identity) || {};
  const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const keys = [];
  const serial = norm(identity.serial || (entry && entry.serial));
  const deviceId = norm(identity.deviceId || (entry && entry.deviceId));
  if (serial) keys.push('sn:' + serial);
  if (deviceId && deviceId !== serial) keys.push('id:' + deviceId);
  if (!keys.length) {
    const label = norm(entry && entry.label);
    // Label generik bukan identitas: ONT tanpa serial/id tidak boleh
    // melebur jadi satu hanya karena sama-sama berlabel "ONT".
    if (label && !['ont', 'onu', 'modem', '-'].includes(label)) keys.push('label:' + label);
  }
  return keys;
}

/**
 * Dedupe daftar ONT (dalam satu server maupun gabungan antar-server):
 * perangkat yang sama dikenali lewat serial ATAU deviceId, baris dengan
 * last_inform terbaru menang. Tanpa ini total per-server (baris mentah)
 * tidak sama dengan total gabungan dan ONT yang sama terhitung dua kali
 * bila satu server mengirim serial sedangkan server lain hanya id.
 */
function dedupeOntDevices(devices) {
  const byKey = new Map();
  const result = [];
  for (const entry of Array.isArray(devices) ? devices : []) {
    if (!entry || typeof entry !== 'object') continue;
    const keys = ontIdentityKeys(entry);
    let slot = null;
    for (const k of keys) {
      if (byKey.has(k)) { slot = byKey.get(k); break; }
    }
    if (!slot) {
      slot = { entry };
      result.push(slot);
    } else if ((entry.lastInformMs || 0) >= (slot.entry.lastInformMs || 0)) {
      slot.entry = entry;
    }
    for (const k of keys) byKey.set(k, slot);
  }
  return result.map(s => s.entry);
}

/**
 * Waktu inform terakhir perangkat ACS eksternal, jalur yang sama dengan
 * Dashboard (customerDeviceService.mapDeviceData): _lastInform, lalu
 * Events.Inform, lalu LastInform TR-069. Dulu NOC hanya membaca
 * _lastInform sehingga ONT yang terbaca online di Dashboard bisa
 * terhitung offline (tanpa waktu inform) di NOC.
 */
function ontInformMs(device) {
  if (!device || typeof device !== 'object') return NaN;
  const raw = device._lastInform ||
    (device.Events && device.Events.Inform) ||
    unwrapValue(device.InternetGatewayDevice && device.InternetGatewayDevice.DeviceInfo &&
      device.InternetGatewayDevice.DeviceInfo['1'] &&
      device.InternetGatewayDevice.DeviceInfo['1'].LastInform) ||
    null;
  return raw ? new Date(raw).getTime() : NaN;
}

function tallyOntDevices(devices, now = Date.now()) {
  let online = 0, critical = 0, staleCritical = 0, rxKnown = 0, rxUnknown = 0;
  let weak = 0, staleWeak = 0, losCount = 0, losFresh = 0, losStale = 0;
  const worstRx = [];
  const weakRx = [];
  const longestOffline = [];
  const allDevices = [];
  for (const d of devices) {
    const ev = evaluateOnt(d.rx, d.lastInformMs ? new Date(d.lastInformMs) : null,
      now, { los: toBool(d.los) });
    // Satu definisi online: inform terakhir segar <=15 menit. Flag
    // online bawaan baris hanya dipakai bila waktu inform memang tidak
    // ada; bila ada, flag lama tidak boleh menimpa kesegaran inform
    // (ONT online di hitungan tetapi kritis-basi di daftar peringatan).
    const isOnline = d.lastInformMs ? ev.online : toBool(d.online);
    if (isOnline) online++;
    if (ev.critical) critical++;
    else if (ev.staleCritical) staleCritical++;
    if (ev.weak) weak++;
    else if (ev.staleWeak) staleWeak++;
    if (ev.los) {
      losCount++;
      if (ev.fresh) losFresh++; else losStale++;
    }
    // "0 kritis" hanya bermakna bila redaman memang terbaca.
    // LOS adalah keadaan terbaca, bukan RX belum terbaca.
    if (ev.rx === null && !ev.los) rxUnknown++; else rxKnown++;
    const label = String(d.label || d.serial || d.id || 'ONT').trim() || 'ONT';
    // Inform dari masa depan (jam modem meleset) bukan "0 menit lalu":
    // umurnya belum terbaca, bukan offline 0 menit yang menyesatkan.
    const ageMs = d.lastInformMs && now >= d.lastInformMs ? now - d.lastInformMs : null;
    const identity = d.identity || extractOntIdentity(d);
    const base = {
      label, deviceLabel: label, identity,
      serial: identity.serial || null, deviceId: identity.deviceId || null,
      pppoeUsername: identity.pppoeUsername || null,
      macAddress: identity.macAddress || null, tags: identity.tags || []
    };
    allDevices.push({
      ...base, rx: ev.rx, los: ev.los, weak: ev.weak,
      online: isOnline, fresh: ev.fresh,
      lastInformMs: d.lastInformMs || null, ageMs,
      offlineMs: isOnline ? null : ageMs,
      offlineMinutes: !isOnline && ageMs !== null ? Math.floor(ageMs / 60000) : null
    });
    // RX terburuk: LOS + kritis <= -27 dBm. Daftar segar dan basi
    // dipisah agar yang basi tidak menutupi/menggeser yang segar;
    // worstRx gabungan dipertahankan untuk konsumen lama.
    if (ev.los || (ev.rx !== null && ev.rx <= -27)) {
      worstRx.push({
        ...base,
        rx: ev.rx,
        los: ev.los,
        online: isOnline,
        fresh: ev.fresh,
        lastInformMs: d.lastInformMs || null,
        ageMs,
        severity: (ev.los || ev.rx <= -30) ? 'critical' : 'warning'
      });
    }
    // Lemah segar -27 < rx <= -25: daftar sendiri, bukan kritis.
    if (ev.weak) {
      weakRx.push({
        ...base, rx: ev.rx, los: false, online: isOnline, fresh: true,
        lastInformMs: d.lastInformMs || null, ageMs, severity: 'warning'
      });
    }
    if (!isOnline) {
      longestOffline.push({
        ...base,
        rx: ev.rx,
        los: ev.los,
        online: false,
        lastInformMs: d.lastInformMs || null,
        offlineMs: ageMs,
        offlineMinutes: ageMs === null ? null : Math.floor(ageMs / 60000)
      });
    }
  }
  const rxSort = (a, b) =>
    ((a.los ? -Infinity : a.rx) - (b.los ? -Infinity : b.rx)) ||
    ((b.ageMs || 0) - (a.ageMs || 0));
  worstRx.sort(rxSort);
  weakRx.sort(rxSort);
  const worstRxFresh = worstRx.filter(x => x.fresh);
  const worstRxStale = worstRx.filter(x => !x.fresh);
  longestOffline.sort((a, b) => {
    if (a.offlineMs === null && b.offlineMs === null) return 0;
    if (a.offlineMs === null) return 1;
    if (b.offlineMs === null) return -1;
    return b.offlineMs - a.offlineMs;
  });
  return {
    online, critical, staleCritical,
    weak, rxWeak: weak, staleWeak, losCount, losFresh, losStale,
    rxKnown, rxUnknown,
    worstRx: worstRx.slice(0, 8),
    worstRxFresh: worstRxFresh.slice(0, 8),
    worstRxStale: worstRxStale.slice(0, 8),
    weakRx: weakRx.slice(0, 8),
    longestOffline: longestOffline.slice(0, 8),
    devices: allDevices,
    worstRxTotal: worstRx.length,
    worstRxFreshTotal: worstRxFresh.length,
    worstRxStaleTotal: worstRxStale.length,
    weakRxTotal: weakRx.length,
    longestOfflineTotal: longestOffline.length
  };
}

/**
 * Statistik ONT TR-069 dari sumber yang benar-benar dikonfigurasi:
 * 1. ACS bawaan billing HANYA bila use_builtin_acs aktif; baris
 *    ber-URL "local" di genieacs_servers tidak menghidupkannya.
 * 2. ACS eksternal via genieacs_url/settings atau env GENIEACS_URL
 *    (NBI kompatibel GenieACS/GobesNet-ACS-Rust, label netral).
 * 3. Server ACS tambahan aktif di genieacs_servers (nama sesuai konfigurasi).
 * Daftar persisnya dari utils/acsSources, sama dengan Dashboard/Monitoring.
 * Kegagalan satu sumber ditandai available:false, bukan 0 ONT.
 */
let acsFetchPromise = null;
function fetchMultiServerAcsStats() {
  if (acsFetchPromise) return acsFetchPromise;
  acsFetchPromise = fetchMultiServerAcsStatsOnce()
    .finally(() => { acsFetchPromise = null; });
  return acsFetchPromise;
}
async function fetchMultiServerAcsStatsOnce() {
  const now = Date.now();
  const settings = getSettings() || {};
  let extraServers = [];
  try {
    extraServers = db.prepare('SELECT * FROM genieacs_servers WHERE status = ?').all('active');
  } catch (e) {
    logger.debug(`[NOC Service] Multi-server query error: ${e.message}`);
  }
  // Daftar sumber yang sama persis dengan Dashboard/Monitoring
  // (utils/acsSources): env GENIEACS_URL, kredensial env, pagar "local",
  // dedupe URL ternormalisasi. Dulu NOC meniru sendiri dan bisa bilang
  // ACS offline padahal Dashboard membaca 227 ONU dari sumber yang sama.
  const sources = resolveAcsSources({ settings, env: process.env, extraServers });
  const configured = sources.length > 0;

  // Tally kosong dibuat baru tiap server: objek bersama membuat daftar
  // RX/offline antar-server berbagi referensi yang sama.
  const emptyTally = () => tallyOntDevices([], now);
  const serverStat = (name, source, total, tally, error) => ({
    name, source, configured: true, available: !error,
    total, ...tally,
    // Pesan error mentah bisa memuat URL/IP internal; wallboard publik
    // cukup tahu sumbernya tidak terjangkau (detail ada di log server).
    ...(error ? { error: 'tidak terjangkau' } : {})
  });
  // Total per-server = ONT unik sesudah dedupe, sama definisinya dengan
  // total gabungan; baris mentah dobel tidak menggelembungkan chip ACS.
  const ingest = (devices) => {
    const unique = dedupeOntDevices(devices);
    return { devices: unique, tally: tallyOntDevices(unique, now) };
  };
  const entryFrom = (label, identity, rxInfo, informMs) => ({
    label: String(label || 'ONT'), identity,
    rx: rxInfo && typeof rxInfo === 'object' ? rxInfo.rx : rxInfo,
    los: toBool(rxInfo && typeof rxInfo === 'object' && rxInfo.los),
    lastInformMs: Number.isFinite(informMs) ? informMs : null,
    online: Number.isFinite(informMs) && (now - informMs) <= ONT_FRESH_MS &&
      (now - informMs) >= -5 * 60 * 1000
  });

  const jobs = sources.map((src) => (async () => {
    try {
      if (src.source === 'builtin') {
        const rows = db.prepare('SELECT id, serial_number, last_inform, params FROM acs_devices').all();
        const devices = rows.map((r) => {
          let params = {};
          try { params = JSON.parse(r.params || '{}'); } catch (_) {}
          return entryFrom(r.serial_number || r.id,
            extractOntIdentity({ id: r.id, serial: r.serial_number, params }),
            extractRxInfoFromDevice({ params }),
            r.last_inform ? new Date(r.last_inform).getTime() : NaN);
        });
        const ing = ingest(devices);
        return { stat: serverStat(src.name, src.source, ing.devices.length, ing.tally), devices: ing.devices };
      }
      const auth = (src.username && src.password)
        ? { username: src.username, password: src.password } : undefined;
      // Endpoint + timeout + proyeksi sama dengan Dashboard
      // (customerDevice.listAllDevices): /devices jatuh ke /api/devices,
      // 8 detik, proyeksi memuat semua jalur RX (bukan VirtualParameters
      // saja) agar RX yang terbaca Dashboard juga terbaca NOC.
      // Dua endpoint dicoba bersamaan, yang pertama menjawab daftar
      // perangkat yang dipakai. Berurutan membuat ACS lambat menunggu
      // 8+8 detik dan panel keburu ditandai offline padahal endpoint
      // Dashboard (/api/devices) sebenarnya menjawab.
      // Endpoint yang terbukti menjawab diingat per sumber: mencoba
      // /devices + /api/devices bersamaan tiap poll menggandakan
      // beban ACS eksternal (227 perangkat) dan membuatnya flapping.
      // Coba endpoint ingatan dulu, cadangan hanya bila gagal.
      const endpointKey = src.url;
      const remembered = acsEndpointMemory.get(endpointKey);
      const endpoints = remembered
        ? [remembered, ...['/devices', '/api/devices'].filter(e => e !== remembered)]
        : ['/devices', '/api/devices'];
      let rows = null;
      let lastErr = null;
      for (const endpoint of endpoints) {
        try {
          const res = await axios.get(`${src.url}${endpoint}`, {
            params: { projection: ACS_DEVICE_PROJECTION }, auth, timeout: 8000
          });
          if (!Array.isArray(res.data)) throw new Error('Respons ACS bukan daftar perangkat');
          rows = res.data;
          acsEndpointMemory.set(endpointKey, endpoint);
          break;
        } catch (e) { lastErr = e; }
      }
      if (!rows) throw lastErr || new Error('ACS tidak terjangkau');
      const devices = rows.map((d) => {
        const identity = extractOntIdentity(d);
        return entryFrom(identity.serial || identity.deviceId || d._id,
          identity, extractRxInfoFromDevice(d), ontInformMs(d));
      });
      const ing = ingest(devices);
      return { stat: serverStat(src.name, src.source, ing.devices.length, ing.tally), devices: ing.devices };
    } catch (e) {
      logger.debug(`[NOC Service] ACS ${src.name} error: ${e.message}`);
      return { stat: serverStat(src.name, src.source, 0, emptyTally(), e), devices: [] };
    }
  })());
  // Promise.all menjaga urutan sumber konfigurasi: chip per-server di
  // panel tidak bertukar posisi mengikuti siapa yang menjawab duluan.
  const results = await Promise.all(jobs);
  const serversStats = results.map(r => r.stat);
  const uniqueDevices = dedupeOntDevices(results.flatMap(r => r.devices));
  const totals = tallyOntDevices(uniqueDevices, now);
  const anyAvailable = serversStats.some(srv => srv.available);
  const anyError = serversStats.some(srv => !srv.available);
  const candidate = {
    total: uniqueDevices.length,
    ...totals,
    onlinePercent: uniqueDevices.length > 0
      ? Number(((totals.online / uniqueDevices.length) * 100).toFixed(1)) : null,
    configured,
    available: configured && anyAvailable,
    partial: configured && anyAvailable && anyError,
    pending: false,
    stale: false,
    servers: serversStats,
    lastUpdated: Date.now(),
    lastSuccessAt: anyAvailable ? Date.now() : (cachedAcsStats.lastSuccessAt || null),
    ageMs: anyAvailable ? 0 : null
  };
  candidate.redamanOk = opticalOk(candidate);
  candidate.opticalOk = candidate.redamanOk;
  // Anti putus-nyambung: satu fetch ACS gagal (timeout/sesaat) tidak
  // boleh mengosongkan panel yang barusan sehat. Data terakhir tetap
  // tampil berlabel basi selama masa tenggang; sesudah itu jujur
  // offline, tetapi daftar RX/offline terakhir tidak dihapus.
  if (configured && !anyAvailable && cachedAcsStats.available &&
      cachedAcsStats.lastSuccessAt &&
      Date.now() - cachedAcsStats.lastSuccessAt <= ACS_STALE_GRACE_MS) {
    cachedAcsStats = {
      ...cachedAcsStats,
      partial: true,
      stale: true,
      pending: false,
      servers: serversStats
    };
  } else if (configured && !anyAvailable && cachedAcsStats.total > 0 &&
      cachedAcsStats.lastSuccessAt) {
    const retained = {};
    for (const k of ['online', 'critical', 'staleCritical', 'weak', 'rxWeak',
      'staleWeak', 'losCount', 'losFresh', 'losStale', 'rxKnown', 'rxUnknown',
      'worstRx', 'worstRxFresh', 'worstRxStale', 'weakRx', 'longestOffline',
      'worstRxTotal', 'worstRxFreshTotal', 'worstRxStaleTotal', 'weakRxTotal',
      'longestOfflineTotal', 'onlinePercent']) {
      retained[k] = cachedAcsStats[k];
    }
    cachedAcsStats = {
      ...candidate,
      ...retained,
      total: cachedAcsStats.total,
      devices: cachedAcsStats.devices || [],
      redamanOk: false,
      opticalOk: false,
      // Angka yang tampil adalah data terakhir, bukan bacaan sekarang:
      // tandai partial+basi agar semua label panel menyebutnya begitu,
      // bukan sebagian panel bilang offline dan sebagian tampak live.
      partial: true,
      stale: true
    };
  } else {
    cachedAcsStats = candidate;
  }
  lastAcsFetchTime = Date.now();
  return withAcsAge(cachedAcsStats);
}

/** Salinan statistik ACS dengan umur data eksplisit; basi bila sukses
 *  terakhir melewati ambang label basi, walau flag stale belum disetel. */
function withAcsAge(stats, now = Date.now()) {
  if (!stats || typeof stats !== 'object') return stats;
  const stamp = stats.lastSuccessAt || null;
  const ageMs = stamp ? Math.max(0, now - stamp) : null;
  const next = {
    ...stats,
    ageMs,
    stale: toBool(stats.stale) || (ageMs !== null && ageMs > ACS_STALE_LABEL_MS)
  };
  next.redamanOk = opticalOk(next);
  next.opticalOk = next.redamanOk;
  return next;
}

/** Input identitas ONT dari DB (pelanggan + profil AP), sama dengan NOC. */
function ontIdentityInput() {
  let customers = [];
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(customers)').all().map(r => r.name));
    const wanted = ['id', 'name', 'status', 'pppoe_username', 'genieacs_tag', 'mac_address', 'onu_sn']
      .filter(c => cols.has(c));
    if (wanted.length) customers = db.prepare(`SELECT ${wanted.join(',')} FROM customers`).all();
  } catch (_) {}
  let apProfiles = [];
  try { apProfiles = apVoucherService.profiles(getRoleRouterId('pppoe')); } catch (_) {}
  return { customers, apProfiles, secretNames: [] };
}

/** Perkaya daftar alert ONT (nama pelanggan/AP/secret/belum cocok). */
function enrichOntAlerts(list) {
  const index = buildOntIdentityIndex(ontIdentityInput());
  return (Array.isArray(list) ? list : []).map(x => enrichOntAlert(x, index));
}

async function getAggregatedAcsStats() {
  const now = Date.now();
  if (now - lastAcsFetchTime > ACS_CACHE_TTL_MS && !isAcsFetching) {
    isAcsFetching = true;
    fetchMultiServerAcsStats().catch(() => {
      // Fetch melempar di luar kandidat: pending tidak boleh selamanya
      // (panel kanan stuck MEMUAT). Tandai selesai + jadwal coba lagi.
      cachedAcsStats = { ...cachedAcsStats, pending: false };
      lastAcsFetchTime = Date.now();
    }).finally(() => { isAcsFetching = false; });
  }
  if (lastAcsFetchTime === 0) {
    // Tunggu sebentar saja: ACS lambat tidak boleh menahan grafik traffic.
    // Payload ditandai pending, bukan "0 ONT / tidak terhubung".
    await Promise.race([
      (async () => { while (isAcsFetching) await new Promise(r => setTimeout(r, 50)); })(),
      new Promise(resolve => setTimeout(resolve, 700))
    ]);
  }
  return withAcsAge(cachedAcsStats);
}

// In-memory traffic rate tracking per router and interface
// previousTrafficSamples: routerId -> Map(ifaceName -> { bytesIn, bytesOut, running, time })
const previousTrafficSamples = new Map();
// Identitas WAN hasil bukti rute/pengaturan, diisi bundleInterfaces.
// Sampler live 1 detik cukup membaca counter interface ini saja
// (satu baris), tidak membaca 246 interface + routes tiap detik.
const liveWanIdentity = new Map(); // routerId -> { name, at }
// SATU sumber counter delta WAN (pola AliJaya): bundle poll penuh,
// sampler live 1 detik, dan discovery semuanya memberi makan rantai
// counter yang sama per router|interface lewat observeWanCounter().
// Dulu bundle dan sampler live punya baseline masing-masing, jadi
// speedometer bergantian membaca dua delta berbeda (0 / sebagian /
// gabungan) tergantung jalur mana yang terakhir menulis.
const wanCounterState = new Map(); // routerId|iface -> {bytesIn,bytesOut,time,rxSpeedBps,txSpeedBps,rateKnown}
const liveWanDiscoveryAt = new Map(); // routerId -> waktu identifikasi WAN terakhir (anti bundle tiap detik)
const liveWanConnections = new Map(); // routerId -> { conn, lastUsedAt }

// In-memory rolling history of REAL WAN samples only (no dummy/random points)
// trafficWaveHistory: routerId -> Array of { time, label, rxMbps, txMbps }
const trafficWaveHistory = new Map();
const MAX_HISTORY_POINTS = 30;

/**
 * Format interface + hitung rate dari delta byte counter.
 * rateKnown=false pada sampel pertama / counter reset / jeda terlalu lama,
 * supaya 0 tidak diklaim sebagai traffic nyata.
 */
const MAX_PLAUSIBLE_IFACE_BPS = 2500 * 1000 * 1000;

/**
 * Inti rate traffic satu-satunya, pola upstream AliJaya: delta counter
 * rx-byte/tx-byte dibagi jeda detik nyata, jendela sah 0,9-20 detik.
 * Dipakai bersama formatInterfaces (bundle) dan sampler live 1 detik
 * agar dua jalur tidak pernah beda rumus/ambang (dulu bundle 0,4-120
 * detik dan live 0,4-120 detik dengan cap masing-masing).
 * - Sampel pertama / counter reset / jeda >20 detik: rateKnown=false,
 *   sampel ini jadi baseline; sampel berikut (1-2,5 detik) langsung sah.
 * - Jeda <0,9 detik (poll bersamaan/saling menyisip): baseline TIDAK digeser, rate
 *   terakhir yang sah ditampilkan lagi (keepPrev).
 * - Artefak >2,5 Gbps: ditolak, baseline tetap maju agar sampel
 *   berikut normal, bukan Gbps palsu berulang.
 * Timestamp `at` wajib waktu query DIKIRIM (counter dibaca router di
 * awal print), bukan waktu respons selesai: print 246 interface yang
 * durasinya berubah-ubah pernah membuat byte beberapa detik dibagi
 * jeda 1 detik = artefak Gbps.
 */
function counterRate(prev, rxBytes, txBytes, at) {
  const out = { rxBps: 0, txBps: 0, rateKnown: false, keepPrev: false, intervalMs: null };
  if (!prev || !(at > prev.time)) return out;
  const intervalMs = at - prev.time;
  out.intervalMs = intervalMs;
  const countersOk = rxBytes >= prev.bytesIn && txBytes >= prev.bytesOut;
  if (!countersOk) return out; // reset: re-baseline oleh pemanggil
  const deltaSec = intervalMs / 1000;
  // Jeda <0,9 detik tidak dipakai menghitung rate: sampler live 1 detik
  // dan bundle poll 2,5 detik saling menyisip, jeda 0,3-0,7 detik
  // membuat selisih waktu proses router (CPU sibuk) menggelembungkan
  // delta byte jadi 700-900 Mbps padahal MikroTik sendiri <500 Mbps.
  // Baseline tidak digeser; rate sah terakhir tampil sampai jeda cukup.
  if (deltaSec < 0.9) {
    out.keepPrev = true;
    out.rxBps = prev.rxSpeedBps || 0;
    out.txBps = prev.txSpeedBps || 0;
    out.rateKnown = toBool(prev.rateKnown);
    return out;
  }
  if (deltaSec > 20) return out; // basi: re-baseline, jangan label live
  const rxBps = Math.round(((rxBytes - prev.bytesIn) * 8) / deltaSec);
  const txBps = Math.round(((txBytes - prev.bytesOut) * 8) / deltaSec);
  if (rxBps > MAX_PLAUSIBLE_IFACE_BPS || txBps > MAX_PLAUSIBLE_IFACE_BPS) return out;
  out.rxBps = rxBps;
  out.txBps = txBps;
  out.rateKnown = true;
  return out;
}

/**
 * Satu-satunya rantai delta counter WAN per router|interface.
 * Semua pembaca counter WAN (bundle poll penuh, sampler live 1 detik,
 * discovery) wajib lewat sini; tidak ada baseline kedua.
 * - Observasi lama/sama waktu (bundle selesai diproses belakangan):
 *   baseline tidak mundur, rate terakhir yang sah dikembalikan.
 * - Jeda <0,9 detik: baseline tidak digeser, rate terakhir tampil.
 * - Sampel pertama/reset/basi/artefak: rateKnown=false TETAPI nilai
 *   tampil adalah rate sah terakhir (bukan 0), supaya speedometer
 *   tidak jatuh 0 bergantian; flag false menjaga Peak/kapasitas
 *   tidak memakai nilai basi itu. Belum pernah ada rate sah -> 0.
 */
function observeWanCounter(routerId, ifaceName, rxBytes, txBytes, at) {
  const key = `${routerId}|${ifaceName}`;
  const prev = wanCounterState.get(key) || null;
  const lastRate = {
    rxBps: prev ? (prev.rxSpeedBps || 0) : 0,
    txBps: prev ? (prev.txSpeedBps || 0) : 0
  };
  if (prev && !(at > prev.time)) {
    // Byte yang dikembalikan byte baseline (sesuai sampledAt), bukan
    // byte snapshot lama: statistik bulan tidak boleh mundur/reset.
    return { ...lastRate, rateKnown: toBool(prev.rateKnown),
      bytesIn: prev.bytesIn, bytesOut: prev.bytesOut,
      intervalMs: null, sampledAt: prev.time, staleObservation: true };
  }
  const rate = counterRate(prev, rxBytes, txBytes, at);
  if (rate.keepPrev) {
    return { rxBps: rate.rxBps, txBps: rate.txBps,
      rateKnown: rate.rateKnown, intervalMs: rate.intervalMs,
      bytesIn: prev.bytesIn, bytesOut: prev.bytesOut,
      sampledAt: prev.time, staleObservation: false };
  }
  // Baseline selalu maju ke observasi terbaru (termasuk reset/basi/
  // artefak) agar delta berikutnya jujur; nilai tampil hanya diganti
  // bila delta ini sah, selain itu rate sah terakhir dipertahankan.
  wanCounterState.set(key, {
    bytesIn: rxBytes, bytesOut: txBytes, time: at,
    rxSpeedBps: rate.rateKnown ? rate.rxBps : lastRate.rxBps,
    txSpeedBps: rate.rateKnown ? rate.txBps : lastRate.txBps,
    rateKnown: rate.rateKnown
  });
  return {
    rxBps: rate.rateKnown ? rate.rxBps : lastRate.rxBps,
    txBps: rate.rateKnown ? rate.txBps : lastRate.txBps,
    rateKnown: rate.rateKnown, intervalMs: rate.intervalMs,
    bytesIn: rxBytes, bytesOut: txBytes,
    sampledAt: at, staleObservation: false
  };
}

function formatInterfaces(interfacesRaw, prevSamples, now, wanName) {
  const list = Array.isArray(interfacesRaw) ? interfacesRaw : [];
  // Snapshot lama yang selesai diproses belakangan (poll bersamaan
  // dari layar/background sampler) tidak boleh menimpa baseline
  // counter yang lebih baru: itu akar delta mundur lalu melonjak
  // Gbps pada poll berikutnya. Tampilkan rate terakhir yang sah.
  const staleSnapshot = Number.isFinite(prevSamples.lastSnapshotAt) &&
    now < prevSamples.lastSnapshotAt;
  const formatted = list.map(i => {
    const prev = prevSamples.get(i.name);
    const cls = classifyInterface(i, {
      isWan: wanName !== null && i.name === wanName,
      previouslyRunning: Boolean(prev && (toBool(prev.running) || toBool(prev.runningEver)))
    });

    let rxSpeedBps = 0;
    let txSpeedBps = 0;
    let rateKnown = false;
    let keepPrevSample = false;
    if (staleSnapshot && prev) {
      keepPrevSample = true;
      rxSpeedBps = prev.rxSpeedBps || 0;
      txSpeedBps = prev.txSpeedBps || 0;
      rateKnown = toBool(prev.rateKnown);
    } else if (prev) {
      const rate = counterRate(prev, cls.bytesIn, cls.bytesOut, now);
      rxSpeedBps = rate.rxBps;
      txSpeedBps = rate.txBps;
      rateKnown = rate.rateKnown;
      keepPrevSample = rate.keepPrev;
    }
    if (!keepPrevSample) {
      prevSamples.set(i.name, {
        bytesIn: cls.bytesIn, bytesOut: cls.bytesOut, running: cls.running,
        runningEver: Boolean(toBool(cls.running) || (prev && toBool(prev.runningEver))), time: now,
        rxSpeedBps, txSpeedBps, rateKnown
      });
    } else if (cls.running && prev && !prev.runningEver) {
      prev.runningEver = true;
    }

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
      speed: i.speed || i['speed'] || null,
      lastLinkUpTime: cls.lastLinkUpTime
    };
  });

  if (!staleSnapshot) {
    prevSamples.lastSnapshotAt = Math.max(now, prevSamples.lastSnapshotAt || 0);
    // Sesi PPPoE dinamis berganti terus: buang acuan interface yang
    // sudah tidak ada agar map tidak tumbuh tanpa batas.
    const currentNames = new Set(list.map(i => i.name));
    for (const name of [...prevSamples.keys()]) {
      if (!currentNames.has(name)) prevSamples.delete(name);
    }
  }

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
  // Jumlah hanya jujur bila semua sesi terhitung; sebagian belum diketahui
  // atau interface sesi kurang dari sesi aktif -> rateKnown false.
  const complete = dynamic.every(i => i.rateKnown) &&
    (sessions === null || sessions === undefined || dynamic.length >= sessions);
  return trafficShape('pppoe-in', rxBps, txBps, {
    sessions: dynamic.length,
    expectedSessions: sessions === undefined ? null : sessions,
    rateKnown: complete
  });
}

/**
 * Traffic voucher/hotspot: interface server hotspot di MikroTik Voucher
 * (/ip/hotspot -> interface). Fallback identifikasi nama/komentar
 * hotspot/voucher. Tidak teridentifikasi -> null.
 * rx = download ke klien voucher (tx interface), tx = upload dari klien.
 */
function hotspotTraffic(formattedIfaces, hotspotServersRaw, wanName = null) {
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
    // Fallback nama: interface hotspot didahulukan dan uplink/WAN tidak
    // ikut, supaya traffic voucher tidak dobel dengan traffic internet.
    const candidates = ifaces.filter(i => !i.isDynamic && i.name !== wanName &&
      /hotspot|voucher/i.test(`${i.name} ${i.comment || ''}`));
    const hotspotNamed = candidates.filter(i =>
      /hotspot/i.test(`${i.name} ${i.comment || ''}`));
    names = (hotspotNamed.length ? hotspotNamed : candidates).map(i => i.name);
  }
  if (names.length === 0) return null;
  let matched = ifaces.filter(i => names.includes(i.name));
  // Bridge hotspot sudah mengagregasi port anggotanya; menjumlah bridge
  // + ether anggota menghitung byte yang sama dua kali.
  const bridges = matched.filter(i => /bridge/i.test(String(i.type || i.name || '')));
  if (bridges.length && bridges.length < matched.length) matched = bridges;
  const rxBps = matched.reduce((sum, i) => sum + (i.txSpeedBps || 0), 0);
  const txBps = matched.reduce((sum, i) => sum + (i.rxSpeedBps || 0), 0);
  return trafficShape(matched.map(i => i.name).join(', '), rxBps, txBps, {
    rateKnown: matched.length > 0 && matched.every(i => i.rateKnown)
  });
}


/**
 * RX/TX gabungan semua MikroTik dari counter WAN/uplink tiap router:
 * WAN MikroTik PPPoE + uplink MikroTik Voucher. Satu router fisik
 * dual-role hanya dihitung sekali. Ini jumlah traffic yang ditangani
 * kedua MikroTik; traffic voucher memang melewati PPPoE, jadi label UI
 * tidak mengklaimnya sebagai total internet unik.
 */
function combinedTraffic(sources) {
  const seen = new Set();
  const clean = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || !source.iface) continue;
    // Satu peran hanya sekali: dua interface WAN dari router yang sama
    // tidak boleh menggelembungkan gabungan/Peak. Interface fisik yang
    // sama (dual-role satu router) juga hanya sekali, bukan dobel.
    const key = source.role ? `role:${source.role}` : `${source.routerId}|${source.iface.name}`;
    const ifaceKey = `${source.routerId}|${source.iface.name}`;
    if (seen.has(key) || seen.has(ifaceKey)) continue;
    seen.add(key);
    seen.add(ifaceKey);
    clean.push(source);
  }
  if (!clean.length) return null;
  const rxBps = clean.reduce((sum, x) => sum + (Number(x.iface.rxSpeedBps) || 0), 0);
  const txBps = clean.reduce((sum, x) => sum + (Number(x.iface.txSpeedBps) || 0), 0);
  const known = clean.filter(x => x.iface.rateKnown);
  return trafficShape(clean.map(x => x.iface.name).join(' + '), rxBps, txBps, {
    rateKnown: clean.every(x => x.iface.rateKnown),
    // Jumlah sebagian yang benar-benar terhitung, untuk tampil berlabel
    // "sebagian" saat satu router baru tersambung (bukan -- total).
    partialRxBps: known.reduce((sum, x) => sum + (Number(x.iface.rxSpeedBps) || 0), 0),
    partialTxBps: known.reduce((sum, x) => sum + (Number(x.iface.txSpeedBps) || 0), 0),
    knownSourceCount: known.length,
    complete: toBool(clean[0] && clean[0].dualRole) || (clean.some(x => x.role === 'pppoe') && clean.some(x => x.role === 'voucher')),
    sourceCount: clean.length,
    // Waktu sampel counter terbaru: penentu tunggal "sampel mana yang
    // lebih baru" antara SSE dan poll penuh (bukan waktu fetch mulai).
    sampledAt: Math.max(0, ...clean.map(x =>
      Number(x.iface.snapshotAt || x.sampledAt || 0) || 0)) || null,
    sources: clean.map(x => ({
      role: x.role,
      routerId: x.routerId,
      routerName: x.routerName || null,
      interface: x.iface.name,
      rxBps: Number(x.iface.rxSpeedBps) || 0,
      txBps: Number(x.iface.txSpeedBps) || 0,
      rxMbps: Number(((Number(x.iface.rxSpeedBps) || 0) / 1e6).toFixed(2)),
      txMbps: Number(((Number(x.iface.txSpeedBps) || 0) / 1e6).toFixed(2)),
      rateKnown: toBool(x.iface.rateKnown),
      wanSource: x.iface.wanSource || x.wanSource || null,
      rxBytes: Number(x.iface.bytesIn) || 0,
      txBytes: Number(x.iface.bytesOut) || 0,
      sampledAt: Number(x.iface.snapshotAt || x.sampledAt || 0) || null
    }))
  });
}

/**
 * WAN per peran HANYA dari sumber sampel gabungan yang sama, agar
 * PPPoE + Voucher selalu persis sama dengan gabungan (dulu wan dari
 * bundle lama bisa tertinggal saat gabungan diganti sampel live,
 * tampil 389 padahal speedometer 298 + 117). Peran tidak ada di
 * sampel gabungan = null, bukan angka snapshot lain.
 */
function wanShapeFromCombined(combined, role) {
  const src = combined && Array.isArray(combined.sources)
    ? combined.sources.find(x => x && x.role === role) : null;
  if (!src) return null;
  return trafficShape(src.interface || null,
    Number(src.rxBps) || 0, Number(src.txBps) || 0, {
      rateKnown: toBool(src.rateKnown),
      wanSource: src.wanSource || null,
      routerId: src.routerId !== undefined ? src.routerId : null,
      routerName: src.routerName || null,
      sampledAt: src.sampledAt || combined.sampledAt || null
    });
}

function trafficCapacityFromSettings(settings) {
  const s = settings || {};
  return {
    rxMbps: Number(s.noc_capacity_rx_mbps) || null,
    txMbps: Number(s.noc_capacity_tx_mbps) || null
  };
}

function wibPartsSafe(at) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Number(at) || Date.now()));
}
function recordCombinedTraffic(combined, settings, now, force = false) {
  const capacity = trafficCapacityFromSettings(settings);
  if (!combined) {
    return trafficStatsStore.summary(now, capacity, {});
  }
  const complete = toBool(combined.complete);
  const sourceTimes = (combined.sources || []).map(x => Number(x.sampledAt || 0)).filter(Boolean);
  const sourcesAligned = sourceTimes.length < 2 ||
    Math.max(...sourceTimes) - Math.min(...sourceTimes) <= 2500;
  // Identitas sampel = waktu counter dibaca + byte counter sumber.
  // Dulu at=max(now pemanggil, sampledAt): sampel live yang sama
  // dikirim SSE lalu poll beberapa detik kemudian tampak sampel
  // baru dan mengonfirmasi artefaknya sendiri menjadi Peak.
  const at = Math.max(Number(combined.sampledAt || 0) || 0,
    ...(sourceTimes.length ? sourceTimes : [0])) ||
    Number(now) || Date.now();
  now = at;
  const signature = (combined.sources || []).map(x =>
    `${x.routerId}|${x.interface}|${x.rxBytes}|${x.txBytes}`).join(';');
  const known = Boolean(toBool(combined.rateKnown) && complete && sourcesAligned); // Audit46 #5
  // Di atas kapasitas terisi (+10%) bukan puncak nyata, seberapa
  // pun sering sampel artefak itu berulang.
  const peakEligible = known &&
    peakPlausible(combined.rxBps, combined.txBps, capacity);
  if (known && !peakEligible) suspectTrafficPeak = null;
  let peakForStore = null;
  const duplicateSample = Boolean(lastCombinedKnownSample &&
    (at <= lastCombinedKnownSample.at ||
      signature === lastCombinedKnownSample.signature));
  if (peakEligible && !duplicateSample) {
    const total = combined.rxBps + combined.txBps;
    const prev = lastCombinedKnownSample;
    const prevFresh = prev && now - prev.at <= 30000 && now > prev.at;
    const jump = prevFresh && total > Math.max(prev.total * 4, prev.total + 500e6);
    if (!prevFresh) {
      // Sampel pertama sesudah restart/server hidup: angka tampil boleh,
      // tetapi belum boleh menjadi puncak hari. Tunggu sampel berikutnya.
      suspectTrafficPeak = { rxBps: combined.rxBps, txBps: combined.txBps, at: now, total, signature };
    } else if (jump) {
      const suspect = suspectTrafficPeak;
      if (suspect && now > suspect.at && now - suspect.at <= 30000 &&
          signature !== suspect.signature &&
          total >= suspect.total * 0.5 && total <= suspect.total * 2) {
        peakForStore = suspect.total >= total ? suspect :
          { rxBps: combined.rxBps, txBps: combined.txBps, at: now, total };
        suspectTrafficPeak = null;
      } else {
        suspectTrafficPeak = { rxBps: combined.rxBps, txBps: combined.txBps, at: now, total, signature };
      }
    } else if (suspectTrafficPeak && now > suspectTrafficPeak.at &&
        signature !== suspectTrafficPeak.signature &&
        total >= suspectTrafficPeak.total * 0.5 &&
        total <= suspectTrafficPeak.total * 2) {
      // Sampel counter BERBEDA berikutnya mengonfirmasi kandidat
      // (termasuk sampel pertama sesudah restart).
      const suspect = suspectTrafficPeak;
      peakForStore = suspect.total >= total ? suspect :
        { rxBps: combined.rxBps, txBps: combined.txBps, at: now, total };
      suspectTrafficPeak = null;
    } else {
      suspectTrafficPeak = null;
      peakForStore = { rxBps: combined.rxBps, txBps: combined.txBps, at: now, total };
    }
    lastCombinedKnownSample = { at: now, total, signature };
    if (peakForStore &&
        (!pendingTrafficPeak || peakForStore.total >
          pendingTrafficPeak.rxBps + pendingTrafficPeak.txBps)) {
      pendingTrafficPeak = peakForStore;
    }
  }
  if (!force && now - lastTrafficStatsRecordAt < 10000) {
    return trafficStatsStore.summary(now, capacity, {
      rxBps: known ? combined.rxBps : null,
      txBps: known ? combined.txBps : null
    });
  }
  lastTrafficStatsRecordAt = Math.max(lastTrafficStatsRecordAt, now);
  let peak = pendingTrafficPeak;
  pendingTrafficPeak = null;
  // Pending peak lama tidak boleh masuk agregasi hari/jam berikutnya.
  if (peak && (now - Number(peak.at || 0) > 30000 ||
      wibPartsSafe(peak.at) !== wibPartsSafe(now))) peak = null;
  try {
    return trafficStatsStore.record({
      at: now,
      sources: combined.sources.map(x => ({
        key: `${x.routerId}|${x.interface}`,
        rxBytes: x.rxBytes,
        txBytes: x.txBytes
      })),
      rxBps: combined.rxBps,
      txBps: combined.txBps,
      peakRxBps: peak ? peak.rxBps : null,
      peakTxBps: peak ? peak.txBps : null,
      peakAt: peak ? peak.at : null,
      peakConfirmed: Boolean(peak),
      rateKnown: known,
      complete,
      expectedSources: complete ? combined.sourceCount : combined.sourceCount + 1,
      capacity
    });
  } catch (err) {
    logger.warn(`[NOC Service] statistik traffic tidak tersimpan: ${err.message}`);
    return trafficStatsStore.summary(now, capacity, {
      rxBps: known ? combined.rxBps : null,
      txBps: known ? combined.txBps : null
    });
  }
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
    name: settings.mikrotik_name || 'MikroTik PPPoE',
    host: settings.mikrotik_host || '',
    description: '',
    is_active: true
  };

  // Hanya field aman yang keluar dari service ini: baris routers memuat
  // password API MikroTik dan tidak boleh ikut ke view/payload NOC.
  const routers = (Array.isArray(dbRouters) ? dbRouters : [])
    .filter(r => r && r.id !== undefined && r.id !== null)
    .map(r => ({
      id: r.id,
      name: r.name || 'MikroTik',
      host: r.host || '',
      description: r.description || '',
      is_active: r.is_active
    }));
  // Router settings.json HANYA mengisi peran PPPoE yang belum ada di
  // tabel routers. Bila router DB nyata sudah ada (mis. "Rumahan" PPPoE +
  // "Voucher"), entri settings yang host-nya beda adalah sisa konfigurasi
  // lama: dulu ia disisipkan paling depan sebagai "MikroTik Utama",
  // terpilih secara default, lalu tampil OFFLINE padahal dua router asli
  // live. Sekarang entri fiktif itu disaring keluar.
  let usage = { voucherRouterIds: new Set(), pppoeRouterIds: new Set() };
  try { usage = getRouterUsageHints(); } catch (_) {}
  const activeRouters = routers.filter(r =>
    r.is_active === undefined || toBool(r.is_active) || r.is_active === 1);
  const evidencePool = activeRouters.length ? activeRouters : routers;
  const hasEvidence = (role) => evidencePool.some(r => {
    const keyword = routerRoleKeyword(r);
    if (keyword === role || keyword === 'dual') return true;
    const mine = role === 'voucher' ? usage.voucherRouterIds : usage.pppoeRouterIds;
    const other = role === 'voucher' ? usage.pppoeRouterIds : usage.voucherRouterIds;
    return mine.has(String(r.id)) && !other.has(String(r.id));
  });
  const explicitSettingsPppoe =
    String(settings.noc_pppoe_router_id ?? settings.pppoe_router_id ?? '') === 'settings_json';
  const settingsHost = String(settings.mikrotik_host || '').trim();
  const hostMatchesDb = settingsHost !== '' &&
    routers.some(r => String(r.host || '').trim() === settingsHost);
  const includeSettings = explicitSettingsPppoe || routers.length === 0 ||
    (settingsHost !== '' && !hostMatchesDb && !hasEvidence('pppoe') &&
      ((hasEvidence('voucher') && activeRouters.length === 1) ||
        activeRouters.length === 0));
  if (includeSettings && !hostMatchesDb) routers.push(defaultRouter);
  const list = routers.length > 0 ? routers : [defaultRouter];

  // Tandai peran PPPoE/Voucher untuk label dropdown (tanpa kredensial),
  // lalu urutkan PPPoE nyata paling depan supaya pilihan default
  // wallboard adalah router PPPoE (mis. Rumahan), bukan entri lain.
  try {
    const roles = resolveRouterRoles(list, settings, list[0].id, usage);
    for (const r of list) {
      const isPppoe = roles.pppoe && String(roles.pppoe.id) === String(r.id);
      const isVoucher = roles.voucher && String(roles.voucher.id) === String(r.id);
      r.role = isPppoe && isVoucher ? 'dual' : isPppoe ? 'pppoe' : isVoucher ? 'voucher' : null;
    }
    const rank = (r) => (r.role === 'pppoe' || r.role === 'dual') ? 0
      : r.role === 'voucher' ? 1 : 2;
    list.sort((a, b) => rank(a) - rank(b));
  } catch (_) {}
  return list;
}

/**
 * ID router nyata untuk satu peran ('pppoe' | 'voucher'), untuk default
 * halaman Monitoring/Voucher/NOC. Null bila peran itu memang belum
 * terkonfigurasi; satu-satunya router dianggap melayani peran yang
 * diminta (instalasi satu MikroTik).
 */
function getRoleRouterId(role) {
  try {
    const routers = getNocRouters();
    if (!routers.length) return null;
    let settings = {};
    try { settings = getSettings() || {}; } catch (_) {}
    const roles = resolveRouterRoles(
      routers, settings, routers[0].id, getRouterUsageHints());
    const picked = role === 'voucher' ? roles.voucher : roles.pppoe;
    if (picked && picked.id !== undefined && picked.id !== null) return picked.id;
    if (routers.length === 1) return routers[0].id;
    return null;
  } catch (_) {
    return null;
  }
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
  // Audit44 #3: SQL lama rusak (kolom connection_type terpotong) selalu
  // error ditelan collect; connection_type legacy kapital/
  // spasi/strip + alias voucher kini terbaca bukti router voucher.
  // Audit45 #5: connection gabungan ('pppoe+voucher',
  // 'PPPoE / Hotspot', 'dual', 'campuran') bukti DUA peran;
  // dulu hanya exact hotspot/voucher sehingga router dual
  // hilang dari bukti voucher/pppoe.
  const connSql = "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(connection_type,''))),'-','_'),' ','_'),'+','_'),'/','_'),'&','_')";
  collect(`SELECT DISTINCT router_id FROM customers WHERE router_id IS NOT NULL AND (${connSql} LIKE '%hotspot%' OR ${connSql} LIKE '%voucher%' OR ${connSql} IN ('dual','campuran','mixed','both'))`, voucherRouterIds);
  collect(`SELECT DISTINCT router_id FROM customers WHERE router_id IS NOT NULL AND ((${connSql} LIKE '%pppoe%' OR ${connSql} IN ('dual','campuran','mixed','both')) OR (pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''))`, pppoeRouterIds);
  return { voucherRouterIds, pppoeRouterIds };
}

const MENU_PROPLISTS = {
  resource: null,
  health: null,
  interfaces: 'name,type,running,disabled,comment,mac-address,rx-byte,tx-byte,rx-packet,tx-packet,rx-error,tx-error,rx-drop,tx-drop,link-downs,last-link-up-time,last-link-down-time',
  routes: 'dst-address,gateway,immediate-gw,gateway-status,active,disabled,distance,dynamic,routing-mark',
  pppActive: 'name,service,interface,address,uptime,caller-id',
  pppSecrets: 'name,service,disabled,profile,comment',
  hotspotActive: 'user,address,mac-address,server,uptime,interface,called-station-id',
  hotspotUsers: 'name,disabled,profile',
  hotspotServers: 'name,interface,disabled',
  dhcpClients: 'interface,status,add-default-route,gateway,disabled',
  pppoeClients: 'name,interface,running,disabled,add-default-route',
  natRules: 'chain,action,out-interface,out-interface-list,disabled',
  interfaceListMembers: 'list,interface,disabled,dynamic',
  ipAddresses: 'address,interface,actual-interface,disabled',
  bridgePorts: 'interface,bridge,disabled',
  vlans: 'name,interface,vlan-id,disabled,running'
};
const INTERFACE_EVIDENCE_NEEDS = ['interfaces', 'routes', 'dhcpClients',
  'pppoeClients', 'natRules', 'interfaceListMembers', 'ipAddresses', 'bridgePorts', 'vlans'];
const MENU_PATHS = {
  resource: '/system/resource',
  health: '/system/health',
  interfaces: '/interface',
  routes: '/ip/route',
  pppActive: '/ppp/active',
  pppSecrets: '/ppp/secret',
  hotspotActive: '/ip/hotspot/active',
  hotspotUsers: '/ip/hotspot/user',
  hotspotServers: '/ip/hotspot',
  dhcpClients: '/ip/dhcp-client',
  pppoeClients: '/interface/pppoe-client',
  natRules: '/ip/firewall/nat',
  interfaceListMembers: '/interface/list/member',
  ipAddresses: '/ip/address',
  bridgePorts: '/interface/bridge/port',
  vlans: '/interface/vlan'
};

const MENU_TIMEOUT_MS = {
  interfaces: 6000, pppActive: 6000, hotspotActive: 6000,
  hotspotUsers: 6000, pppSecrets: 6000
};
async function fetchMenu(conn, key, timeoutMs) {
  const path = MENU_PATHS[key];
  const proplist = MENU_PROPLISTS[key];
  const request = (proplist && conn.api && typeof conn.api.send === 'function')
    ? conn.api.send([`${path}/print`, `=.proplist=${proplist}`])
    : conn.client.menu(path).get();
  // Tanpa batas waktu satu menu yang menggantung menahan seluruh bundle
  // dan poll berikutnya bisa membaca sisa/parsial (mis. voucher online
  // 4 padahal sesi aktif ±196). Gagal jujur per-menu, bukan angka parsial.
  let timer = null;
  try {
    return await Promise.race([
      request,
      new Promise((_, reject) => {
        const limit = Math.max(500, Math.min(
          Number(timeoutMs) || MENU_TIMEOUT_MS[key] || 3000,
          MENU_TIMEOUT_MS[key] || 3000));
        timer = setTimeout(() => { const e = new Error(`Timeout membaca ${path}`); e.code = 'NOC_MENU_TIMEOUT'; reject(e); }, limit);
        if (timer.unref) timer.unref();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Ambil bundle data satu router. Query berurutan pada satu koneksi API
 * (RouterOS API tidak aman untuk banyak perintah bersamaan di satu koneksi),
 * tiap query di-settle sendiri: satu menu gagal tidak menjatuhkan lainnya
 * dan tidak ditelan menjadi [].
 */
// Menu statis/bukti uplink jarang berubah: cache 60 detik agar
// poll 2,5 detik hanya membaca menu inti (resource, interface,
// sesi aktif). Dulu 13 menu berurutan per router tiap poll;
// satu menu lambat membuat /api/noc/data melewati batas fetch
// layar dan semua panel macet Memuat/Belum terbaca.
const MENU_CACHE_TTL_MS = {
  hotspotUsers: 60000, pppSecrets: 30000, hotspotServers: 30000,
  routes: 60000, dhcpClients: 60000, pppoeClients: 60000,
  natRules: 60000, interfaceListMembers: 60000,
  ipAddresses: 60000, bridgePorts: 60000, vlans: 60000
};
// Urutan baca: inti panel dulu, bukti statis terakhir. Deadline
// bundle memotong sisa menu (jujur belum terbaca) daripada
// menahan seluruh payload NOC.
const MENU_PRIORITY = ['resource', 'interfaces', 'pppActive',
  'hotspotActive', 'health', 'pppSecrets', 'hotspotUsers',
  'hotspotServers', 'routes', 'dhcpClients', 'pppoeClients',
  'natRules', 'interfaceListMembers', 'ipAddresses',
  'bridgePorts', 'vlans'];
const BUNDLE_DEADLINE_MS = 10000;
const menuCache = new Map();
/**
 * Hasil menu dari cache lama sesudah query gagal/deadline.
 * Berbatas umur: lewat batas menu itu hasilnya GAGAL jujur
 * (belum terbaca) berlabel stale+umur, bukan ok dengan data
 * lama tanpa batas yang tampil seolah segar.
 */
function staleMenuResult(key, hit, now = Date.now(), cause = null) {
  if (!hit) return null;
  const ageMs = Math.max(0, now - hit.at);
  const maxAgeMs = MENU_STALE_MAX_MS[key] ??
    MENU_STALE_DEFAULT_MAX_MS;
  if (ageMs > maxAgeMs) {
    return { ok: false, data: null, cached: true, stale: true,
      expired: true, fetchedAt: hit.at, ageMs, maxAgeMs,
      error: 'Data MikroTik terakhir sudah basi (' +
        fmtDataAgeLabel(ageMs) + ' lalu) dan bacaan baru gagal' +
        (cause ? ': ' + cause : '') };
  }
  return { ok: true, data: structuredClone(hit.data), error: null,
    cached: true, stale: true, fetchedAt: hit.at, ageMs, maxAgeMs };
}
async function fetchRouterBundle(routerId, needs) {
  let conn;
  try {
    // Koneksi/login MikroTik juga dibatasi: menggantung di sini
    // dulu menahan seluruh payload NOC tanpa batas.
    const connPromise = mikrotikService.getConnection(routerId);
    let connTimedOut = false;
    connPromise.then((late) => {
      // Koneksi yang baru jadi sesudah timeout ditutup, tidak bocor.
      if (connTimedOut && late && late.api &&
          typeof late.api.close === 'function') {
        try { late.api.close(); } catch (_) {}
      }
    }).catch(() => {});
    conn = await Promise.race([
      connPromise,
      new Promise((_, reject) => {
        const t = setTimeout(() => {
          connTimedOut = true;
          reject(new Error('Timeout koneksi MikroTik'));
        }, 6000);
        if (t.unref) t.unref();
      })
    ]);
  } catch (err) {
    return { routerId, connected: false, error: err && err.message ? err.message : String(err), results: {} };
  }
  if (!conn) {
    return { routerId, connected: false, error: 'Gagal terhubung ke router MikroTik', results: {} };
  }
  const results = {};
  const deadlineAt = Date.now() + BUNDLE_DEADLINE_MS;
  const orderedNeeds = [...needs].sort((a, b) =>
    MENU_PRIORITY.indexOf(a) - MENU_PRIORITY.indexOf(b));
  try {
    for (const key of orderedNeeds) {
      const ttl = MENU_CACHE_TTL_MS[key];
      const cacheKey = `${routerId}|${key}`;
      const hit = ttl ? menuCache.get(cacheKey) : null;
      if (hit && Date.now() - hit.at < ttl) {
        results[key] = { ok: true, data: structuredClone(hit.data),
          error: null, cached: true, stale: false, fetchedAt: hit.at,
          ageMs: Math.max(0, Date.now() - hit.at) };
        continue;
      }
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 500) {
        // Deadline bundle: cache lama hanya bila masih dalam
        // batas umur menu itu; lewat batas = belum terbaca.
        if (hit) results[key] = staleMenuResult(key, hit);
        continue;
      }
      results[key] = await settle(
        fetchMenu(conn, key, remainingMs), Date.now());
      if (ttl && results[key].ok) {
        menuCache.set(cacheKey, { at: Date.now(), data: structuredClone(results[key].data) });
      } else if (!results[key].ok && hit) {
        // Query gagal: data menu terakhir hanya dalam batas
        // umur, berlabel stale + umur; lewat batas gagal jujur.
        results[key] = staleMenuResult(key, hit, Date.now(),
          results[key].error);
        continue;
      }
      if (!results[key].ok) {
        logger.debug(`[NOC Service] ${key} router ${routerId} error: ${results[key].error}`);
        // Timeout meninggalkan request menggantung di koneksi yang sama;
        // query berikutnya bisa menerima respons sisa dan terbaca 0.
        // Berhenti di bundle ini, tutup koneksi, poll berikut koneksi baru.
        if (String(results[key].error || '').startsWith('Timeout membaca')) break;
      }
    }
  } finally {
    // Jangan bocorkan sesi API MikroTik tiap poll.
    try { if (conn.api && typeof conn.api.close === 'function') await conn.api.close(); } catch (_) {}
  }
  return { routerId, connected: true, error: null, results };
}

function bundleInterfaces(bundle, now, settingsOverride) {
  if (!bundle || !bundle.connected) return { formatted: [], wanName: null, wanSource: null, detectedWanName: null, evidence: null };
  const ifaceRes = bundle.results.interfaces;
  if (!ifaceRes || !ifaceRes.ok) {
    // Query interface gagal sesaat: jangan hapus sampel acuan rate.
    return { formatted: [], wanName: null, wanSource: null, detectedWanName: null, evidence: null };
  }
  const raw = ifaceRes.data;
  const okData = (key) => {
    const r = bundle.results[key];
    return r && r.ok ? r.data : null;
  };
  const evidence = interfaceRoles.detectUplinkEvidence({
    routes: okData('routes'), interfaces: raw,
    dhcpClients: okData('dhcpClients'), pppoeClients: okData('pppoeClients'),
    natRules: okData('natRules'), interfaceListMembers: okData('interfaceListMembers'),
    ipAddresses: okData('ipAddresses')
  });
  const detectedWanName = evidence.definite ? evidence.name : null;
  // Bridge/VLAN hanya konteks kandidat: anggota bridge biasanya
  // distribusi; VLAN dicatat induknya, tidak diasumsikan uplink.
  const bridgePorts = new Map((okData('bridgePorts') || [])
    .filter(r => !toBool(r.disabled))
    .map(r => [String(r.interface || ''), String(r.bridge || '')]));
  const vlanParents = new Map((okData('vlans') || [])
    .map(r => [String(r.name || ''), String(r.interface || '')]));
  const vlanIds = new Map((okData('vlans') || [])
    .map(r => [String(r.name || ''), Number(r['vlan-id'] ?? r.vlanId) || null]));
  const key = String(bundle.routerId);
  let prev = previousTrafficSamples.get(key);
  if (!prev) {
    prev = new Map();
    previousTrafficSamples.set(key, prev);
  }
  let settings = settingsOverride;
  if (!settings) {
    try { settings = getSettings() || {}; } catch (_) { settings = {}; }
  }
  const snapshotAt = Number(ifaceRes.startedAt) || Number(ifaceRes.fetchedAt) || now;
  const pppoeParents = new Map((okData('pppoeClients') || [])
    .map(r => [String(r.name || ''), String(r.interface || '') || null]));
  const formattedRaw = formatInterfaces(raw, prev, snapshotAt, detectedWanName)
    .map(i => ({ ...i, snapshotAt,
      bridgePort: bridgePorts.has(i.name) ? bridgePorts.get(i.name) : null,
      vlanParent: vlanParents.get(i.name) || null, vlanId: vlanIds.get(i.name) || null,
      parentInterface: vlanParents.get(i.name) || pppoeParents.get(i.name) || null }));
  // Dedupe alarm induk-anak SESUDAH peran manual diterapkan
  // (alarm akhir ditentukan applyRoles): matrix tetap menampilkan
  // anak down, peringatan gabungan hanya akar fisiknya.
  const formatted = interfaceRoles.dedupeInterfaceAlarms(
    interfaceRoles.applyRoles(formattedRaw, settings, bundle.routerId, evidence)
  ).interfaces;
  const wanChoice = interfaceRoles.chooseUplinkWithSource(
    formatted, settings, bundle.routerId, detectedWanName);
  const wanName = wanChoice.name;
  if (!wanName) {
    // Identitas WAN lama tidak boleh hidup terus di sampler live
    // sesudah bundle terbaru tidak menemukan WAN/LAN1 lagi.
    liveWanIdentity.delete(String(bundle.routerId));
  }
  if (wanName) {
    liveWanIdentity.set(String(bundle.routerId),
      { name: wanName, source: wanChoice.source, at: Date.now() });
    const wanIface = formatted.find(i => i.name === wanName);
    if (wanIface) {
      // Rate WAN hanya dari satu rantai counter bersama (observeWanCounter),
      // bukan delta bundle sendiri: snapshot bundle yang lebih tua dari
      // sampel live terakhir mengembalikan rate live terakhir, snapshot
      // yang lebih baru memajukan rantai yang sama untuk sampler live.
      const observed = observeWanCounter(bundle.routerId, wanName,
        wanIface.bytesIn, wanIface.bytesOut, snapshotAt);
      wanIface.rxSpeedBps = observed.rxBps;
      wanIface.txSpeedBps = observed.txBps;
      wanIface.rateKnown = observed.rateKnown;
      wanIface.intervalMs = observed.intervalMs;
      wanIface.snapshotAt = observed.sampledAt;
      wanIface.bytesIn = observed.bytesIn;
      wanIface.bytesOut = observed.bytesOut;
    }
  }
  for (const iface of formatted) {
    iface.isWan = Boolean(wanName && iface.name === wanName);
    iface.wanSource = iface.isWan ? wanChoice.source : null;
  }
  formatted.sort((a, b) => {
    if (a.isWan !== b.isWan) return a.isWan ? -1 : 1;
    if (toBool(a.isDynamic) !== toBool(b.isDynamic)) return a.isDynamic ? 1 : -1;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  return { formatted, wanName, wanSource: wanChoice.source, detectedWanName, evidence };
}

/**
 * Bentuk hardware satu MikroTik dari bundle resource/health-nya sendiri.
 * Dipakai terpisah untuk PPPoE dan Voucher agar kartu System Hardware
 * tidak lagi hanya mengikuti router yang sedang dipilih/dirotasi.
 */
function shapeRouterHardware(bundle, entry, role) {
  const routerId = entry && entry.id !== undefined ? entry.id : null;
  const routerName = entry && entry.name ? String(entry.name) : null;
  const connected = toBool(bundle && bundle.connected);
  const resourceRes = bundle && bundle.results && bundle.results.resource;
  const res = connected && resourceRes && resourceRes.ok && resourceRes.data.length
    ? resourceRes.data[0] : null;
  const _cpuRaw = res ? parseNumeric(firstDefined(res, ['cpu-load', 'cpuLoad'])) : null;
  const cpuLoad = (_cpuRaw !== null && _cpuRaw >= 0 && _cpuRaw <= 100) ? _cpuRaw : null;
  const totalMemory = res ? toCount(firstDefined(res, ['total-memory', 'totalMemory'])) : 0;
  const freeMemory = res ? toCount(firstDefined(res, ['free-memory', 'freeMemory'])) : 0;
  const usedMemory = Math.max(0, totalMemory - freeMemory);
  const totalHdd = res ? toCount(firstDefined(res, ['total-hdd-space', 'totalHddSpace'])) : 0;
  const freeHdd = res ? toCount(firstDefined(res, ['free-hdd-space', 'freeHddSpace'])) : 0;
  const usedHdd = Math.max(0, totalHdd - freeHdd);
  const healthRes = bundle && bundle.results && bundle.results.health;
  const health = parseHealth(connected && healthRes && healthRes.ok ? healthRes.data : []);
  return {
    id: routerId,
    name: routerName,
    role: role || null,
    configured: Boolean(entry),
    connected,
    resourceAvailable: Boolean(res),
    boardName: res ? String(res['board-name'] || res.boardName || routerName || 'MikroTik')
      : (routerName || 'MikroTik'),
    model: res ? String(res['model'] || res.model || res['board-name'] || 'RouterBOARD') : 'RouterBOARD',
    version: res ? String(res['version'] || res.version || 'RouterOS') : '-',
    architecture: res ? String(res['architecture-name'] || res.architectureName || '-') : '-',
    cpuType: res ? String(res['cpu'] || res.cpu || 'CPU') : 'CPU',
    cpuCount: res ? toCount(firstDefined(res, ['cpu-count', 'cpuCount'])) || 1 : null,
    cpuFrequency: res ? toCount(firstDefined(res, ['cpu-frequency', 'cpuFrequency'])) : null,
    cpuLoad,
    cpuLoadAvailable: cpuLoad !== null,
    totalMemory,
    freeMemory,
    usedMemory,
    memoryPercent: totalMemory > 0 ? Number(((usedMemory / totalMemory) * 100).toFixed(1)) : null,
    totalHdd,
    freeHdd,
    usedHdd,
    hddPercent: totalHdd > 0 ? Number(((usedHdd / totalHdd) * 100).toFixed(1)) : null,
    uptime: res ? String(res['uptime'] || res.uptime || '-') : '-',
    voltage: health.voltage,
    temperature: health.temperature,
    voltageSource: health.voltageSource,
    temperatureSource: health.temperatureSource
  };
}

async function buildOfflinePayload(effectiveRouterId, err, roles) {
  const now = Date.now();
  // Detail error (bisa memuat host/IP) hanya ke log, bukan wallboard.
  if (err && err.message) logger.error(`[NOC Service] offline: ${err.message}`);
  const warning = 'MikroTik belum terhubung';

  let routerName = 'MikroTik';
  try {
    const match = getNocRouters().find(r => String(r.id) === String(effectiveRouterId));
    if (match && match.name) routerName = String(match.name);
  } catch (_) {}

  const dashboardSnapshot = await dashboardSnapshotForNoc();
  const customerStats = nocCustomerStats(dashboardSnapshot);

  let acsStats = withAcsAge(cachedAcsStats);
  try {
    acsStats = await Promise.race([
      getAggregatedAcsStats(),
      new Promise(resolve => setTimeout(() => resolve(withAcsAge(cachedAcsStats)), 1000))
    ]);
  } catch (_) {}
  // Bentuk ACS sama dengan payload normal: tanpa daftar devices mentah
  // dan umur data eksplisit. Identitas ONT tetap diperkaya (nama
  // pelanggan/AP+secret/kategori) seperti payload normal, supaya
  // panel kanan tidak jatuh ke label serial mentah hanya karena
  // MikroTik offline padahal ACS terbaca.
  const enrichedOfflineAcs = applyPppoeOnlineToAcs(
    enrichAcsOntIdentities(acsStats || {}, ontIdentityInput()),
    freshActivePppoeNames(now));
  const { devices: _offlineOntDevices, ...acsPublicStats } = enrichedOfflineAcs || {};
  acsStats = {
    ...acsPublicStats,
    ontOfflineEvents: ontOfflineTracker.recentEvents(now),
    ontOffline: ontOfflineTracker.snapshot()
  };

  /* RAM server satu definisi dengan Monitoring (MemAvailable). */
  const _hostMem = hostMemory.getHostMemory();
  const hostTotalMem = _hostMem.totalBytes || 0;
  const hostUsedMem = _hostMem.usedBytes || 0;
  const pppoe = summarizePppoe(null, null, {
    configured: Boolean(roles && roles.pppoe),
    connected: false,
    routerId: roles && roles.pppoe ? roles.pppoe.id : null,
    routerName: roles && roles.pppoe ? roles.pppoe.name : null
  });
  const hotspot = summarizeHotspot(null, null, {
    configured: Boolean(roles && roles.voucher),
    connected: false,
    routerId: roles && roles.voucher ? roles.voucher.id : null,
    routerName: roles && roles.voucher ? roles.voucher.name : null
  });

  const oltPon = await getOltPonHealth();
  const alerts = buildNocAlerts({ acs: acsStats, oltPon, now });
  const offlineWarning = [warning, ...alertWarningMessages(alerts, [warning])]
    .join(' • ');
  return {
    ok: false,
    success: false,
    offline: true,
    warning: offlineWarning,
    alerts,
    snapshot: nocSnapshotMeta(dashboardSnapshot),
    timestamp: now,
    routers: roles || { pppoe: null, voucher: null },
    hardware: {
      pppoe: shapeRouterHardware(null, roles && roles.pppoe, 'pppoe'),
      voucher: shapeRouterHardware(null, roles && roles.voucher, 'voucher')
    },
    router: {
      id: effectiveRouterId,
      name: routerName,
      connected: false,
      resourceAvailable: false,
      boardName: routerName,
      model: 'RouterBOARD',
      version: '-',
      architecture: '-',
      cpuType: 'CPU',
      cpuCount: 1,
      cpuFrequency: 0,
      cpuLoad: null,
      cpuLoadAvailable: false,
      totalMemory: 0,
      freeMemory: 0,
      usedMemory: 0,
      memoryPercent: null,
      totalHdd: 0,
      freeHdd: 0,
      usedHdd: 0,
      hddPercent: null,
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
      combined: null,
      stats: trafficStatsStore.summary(now, trafficCapacityFromSettings(
        (() => { try { return getSettings() || {}; } catch (_) { return {}; } })()), {}),
      total: null,
      history: []
    },
    interfaces: [],
    interfacesRouter: { id: effectiveRouterId, name: routerName, role: null },
    pppoeInterfaces: [],
    voucherInterfaces: [],
    clients: {
      pppoe,
      hotspot,
      voucher: hotspot,
      voucherSource: nocVoucherSource(dashboardSnapshot),
      billing: withBillingSessionOnline(customerStats, null),
      customerPresence: customerPresenceShape(false, null, [], now),
      apVoucher: { available: false, total: null, enabled: null, online: null, offline: null, disabled: null, items: [], stale: true, ageMs: null, staleLabel: 'data AP belum terbaca' },
      categories: {
        billingCustomers: withBillingSessionOnline(customerStats, null),
        apVoucher: { available: false, total: null, online: null, offline: null },
        voucherUsersOnline: hotspot.activeUsers,
        voucherStock: dashboardSnapshot ? dashboardSnapshot.voucherStock : null,
        pppoeSecrets: { total: pppoe.total, enabled: pppoe.enabled, online: pppoe.active, offline: pppoe.offline, disabled: pppoe.disabled, disabledActive: pppoe.disabledActive ?? null, orphanActive: pppoe.orphanActive ?? null, activeUsers: pppoe.activeUsers ?? null }
      }
    },
    operations: operationsSummary(),
    topPanels: { ...topPanelsTracker.panels(now), topSellers: topSellerSales(now) },
    oltPon,
    acs: acsStats,
    attendanceEvents: recentAttendanceEvents(),
    security: { blockedCount: cachedBlockedCount || 0, available: false },
    server: {
      nodeVersion: process.version,
      hostUptime: Math.round(os.uptime()),
      hostMemPercent: Number(((hostUsedMem / hostTotalMem) * 100).toFixed(1)),
      hostMemoryUsedMb: Math.round(hostUsedMem / (1024 * 1024)),
      hostMemoryTotalMb: Math.round(hostTotalMem / (1024 * 1024)),
      hostMemoryLabel: hostMemory.HOST_MEMORY_LABEL,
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
  // Default = router PPPoE nyata (mis. Rumahan). Permintaan lama yang
  // menyebut 'settings_json' padahal entri itu sudah disaring (router DB
  // lengkap) juga diarahkan ke PPPoE nyata, bukan ke entri fiktif yang
  // tampil OFFLINE. Pilihan eksplisit yang masih ada di daftar dihormati.
  const normalizeId = (id) => (id === 'settings_json' || isNaN(Number(id))
    ? id : Number(id));
  let knownIds = [];
  try { knownIds = getNocRouters().map(r => String(r.id)); } catch (_) {}
  const requested = (routerId && routerId !== 'null' && routerId !== 'settings')
    ? routerId : null;
  const effectiveRouterId = (requested && knownIds.includes(String(requested)))
    ? normalizeId(requested)
    : normalizeId(getRoleRouterId('pppoe') ?? knownIds[0] ?? 'settings_json');
  const cacheKey = String(effectiveRouterId);

  const cached = cachedByRouter.get(cacheKey);
  if (cached && (Date.now() - cached.time < CACHE_TTL_MS)) {
    return cached.payload;
  }
  // Poll bersamaan untuk router yang sama berbagi satu fetch, supaya
  // delta counter traffic tidak terbelah antar layar/sampler.
  let pending = pendingByRouter.get(cacheKey);
  if (!pending) {
    pending = fetchNocData(effectiveRouterId)
      .finally(() => pendingByRouter.delete(cacheKey));
    pendingByRouter.set(cacheKey, pending);
  }
  if (cached && cached.payload) {
    // Stale-while-revalidate: payload terakhir langsung tampil,
    // refresh jalan di latar. Dulu poll menunggu bundle penuh;
    // MikroTik lambat membuat fetch layar abort berulang dan
    // semua panel macet Memuat/TIDAK TERHUBUNG padahal data
    // terakhir ada. Umur jujur dikirim agar header bisa
    // menandai DATA BASI bila refresh terlalu lama.
    pending.catch(() => {});
    return withPayloadAge(cached.payload);
  }
  return pending;
}

async function fetchNocData(effectiveRouterId) {
  const cacheKey = String(effectiveRouterId);
  const now = Date.now();

  let settings = {};
  try { settings = getSettings() || {}; } catch (_) {}
  const allRouters = getNocRouters();
  const roles = resolveRouterRoles(allRouters, settings, effectiveRouterId, getRouterUsageHints());
  const pppoeId = roles.pppoe ? roles.pppoe.id : null;
  const voucherId = roles.voucher ? roles.voucher.id : null;

  // Kebutuhan query per router (digabung bila router yang sama).
  const needsByRouter = new Map();
  const addNeeds = (id, keys) => {
    if (id === null || id === undefined) return;
    const k = String(id);
    if (!needsByRouter.has(k)) needsByRouter.set(k, { id, needs: new Set() });
    for (const key of keys) needsByRouter.get(k).needs.add(key);
  };
  addNeeds(effectiveRouterId, ['resource', 'health', ...INTERFACE_EVIDENCE_NEEDS]); // inti dulu
  addNeeds(pppoeId, ['resource', 'pppActive', 'pppSecrets', 'health', ...INTERFACE_EVIDENCE_NEEDS]);
  addNeeds(voucherId, ['resource', 'hotspotActive', 'hotspotUsers', 'hotspotServers', 'health', ...INTERFACE_EVIDENCE_NEEDS]);

  // ACS + snapshot + OLT jalan sejajar bundle MikroTik, bukan
  // berurutan sesudahnya: total tunggu payload = jalur terlama,
  // bukan jumlah semuanya.
  const acsPromise = getAggregatedAcsStats().catch(() => withAcsAge(cachedAcsStats));
  const snapshotPromise = dashboardSnapshotForNoc();
  const oltPonPromise = getOltPonHealth().catch(() => ({
    available: false, pending: true, configured: true, stale: false,
    partial: false, unmatchedOnuCount: 0, total: null, online: null,
    offline: null, pons: [], fetchedAt: null, ageMs: null, error: null
  }));
  const bundles = new Map();
  await Promise.all([...needsByRouter.values()].map(async ({ id, needs }) => {
    bundles.set(String(id), await fetchRouterBundle(id, [...needs]));
  }));
  const mainBundle = bundles.get(String(effectiveRouterId));
  const pppoeBundle = pppoeId !== null ? bundles.get(String(pppoeId)) : null;
  const voucherBundle = voucherId !== null ? bundles.get(String(voucherId)) : null;

  const anyConnected = [...bundles.values()].some(b => b.connected);
  if (!anyConnected) {
    const errMsg = (mainBundle && mainBundle.error) || 'router tidak terjangkau';
    logger.error(`[NOC Service] Failed to fetch data: ${errMsg}`);
    const stale = cachedByRouter.get(cacheKey);
    if (stale && stale.payload && stale.payload.ok !== false) {
      const staleAlerts = (Array.isArray(stale.payload.alerts)
        ? stale.payload.alerts : []).map(a => ({ ...a, stale: true }));
      const aged = withPayloadAge(stale.payload);
      return {
        ...aged,
        ok: false,
        offline: true,
        cached: true,
        stale: true,
        alerts: staleAlerts,
        warning: 'Koneksi MikroTik terputus (menampilkan ' +
          aged.staleLabel + ')',
        health: { status: 'offline', degraded: true,
          reasons: [...new Set(['noc-offline',
            ...staleAlerts.map(a => a.type)])],
          timestamp: stale.payload.timestamp || null,
          ageMs: stale.payload.timestamp ? Math.max(0, Date.now() - stale.payload.timestamp) : null }
      };
    }
    const offlinePayload = await buildOfflinePayload(
      effectiveRouterId, new Error(errMsg), roles);
    offlinePayload.health = nocHealth(offlinePayload);
    cachedByRouter.set(cacheKey, { payload: offlinePayload, time: Date.now() });
    return offlinePayload;
  }

  // Warning untuk wallboard: sebut router/perannya, tanpa host/IP/error mentah.
  const warnings = [];
  const mainRouterEntry = allRouters.find(r => String(r.id) === String(effectiveRouterId));
  if (mainBundle && !mainBundle.connected) {
    warnings.push(`Router terpilih${mainRouterEntry && mainRouterEntry.name ? ` (${mainRouterEntry.name})` : ''} belum terhubung`);
  }
  if (!roles.pppoe) {
    warnings.push('MikroTik PPPoE belum terkonfigurasi');
  } else if (pppoeBundle && !pppoeBundle.connected && String(pppoeId) !== String(effectiveRouterId)) {
    warnings.push(`${roleRouterWarningLabel('PPPoE', roles.pppoe.name)} belum terhubung`);
  }
  if (!roles.voucher) {
    warnings.push('MikroTik Voucher belum terkonfigurasi/nonaktif');
  } else if (voucherBundle && !voucherBundle.connected &&
      String(voucherId) !== String(effectiveRouterId)) {
    warnings.push(`${roleRouterWarningLabel('Voucher', roles.voucher.name)} belum terhubung`);
  }

  // --- Interface per router (rate dihitung per router, tidak dicampur).
  // Satu router fisik hanya dihitung sekali per poll, walau ia sekaligus
  // router terpilih + PPPoE + Voucher; hitung ulang akan menimpa sampel
  // acuan dan membuat rate jadi 0/belum diketahui. ---
  const ifacesByRouter = new Map();
  const ifacesFor = (id, bundle) => {
    if (id === null || id === undefined || !bundle) {
      return { formatted: [], wanName: null };
    }
    const k = String(id);
    if (!ifacesByRouter.has(k)) ifacesByRouter.set(k, bundleInterfaces(bundle, Date.now(), settings));
    return ifacesByRouter.get(k);
  };
  const mainIfaces = ifacesFor(effectiveRouterId, mainBundle);
  const pppoeIfaces = ifacesFor(pppoeId, pppoeBundle);
  const voucherIfaces = ifacesFor(voucherId, voucherBundle);

  // WAN dari MikroTik PPPoE (uplink utama); bila router utama adalah
  // MikroTik PPPoE, sama dengan interface matrix yang ditampilkan.
  const wanIface = pppoeIfaces.wanName
    ? pppoeIfaces.formatted.find(i => i.name === pppoeIfaces.wanName) : null;
  let wanTraffic = wanIface
    ? trafficShape(wanIface.name, wanIface.rxSpeedBps, wanIface.txSpeedBps, {
        rateKnown: wanIface.rateKnown,
        wanSource: pppoeIfaces.wanSource || null,
        routerId: pppoeId,
        routerName: roles.pppoe ? roles.pppoe.name : null,
        sampledAt: wanIface.snapshotAt || null,
        intervalMs: wanIface.intervalMs ?? null
      })
    : null;
  if (roles.pppoe && pppoeBundle && pppoeBundle.connected && !wanTraffic) {
    warnings.push('Jalur Internet MikroTik PPPoE belum teridentifikasi dari rute — traffic gabungan belum lengkap. Buka Pengaturan → MikroTik, pilih jalur kabel internet masuk sebagai Jalur Internet');
  }

  // History hanya sampel WAN nyata, terpisah per router PPPoE + interface
  // WAN-nya; ganti interface tidak mencampur grafik lama.
  const historyKey = `${pppoeId}|${wanTraffic ? wanTraffic.interface : '-'}`;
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
        // Label jam grafik WIB walau server di zona waktu lain.
        label: new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit',
          second: '2-digit', hourCycle: 'h23'
        }).format(new Date(now)),
        interface: wanTraffic.interface,
        routerId: pppoeId,
        rxMbps: wanTraffic.rxMbps,
        txMbps: wanTraffic.txMbps
      });
      if (history.length > MAX_HISTORY_POINTS) history.shift();
    }
  }

  // WAN Voucher (ether1) untuk grafik kanan NOC, terpisah dari WAN
  // PPPoE (ether1-HIMNET) grafik kiri. History sendiri per interface.
  const voucherWanIfaceEarly = voucherIfaces.wanName
    ? voucherIfaces.formatted.find(i => i.name === voucherIfaces.wanName) : null;
  let voucherWanTraffic = voucherWanIfaceEarly
    ? trafficShape(voucherWanIfaceEarly.name,
        voucherWanIfaceEarly.rxSpeedBps, voucherWanIfaceEarly.txSpeedBps, {
          rateKnown: voucherWanIfaceEarly.rateKnown,
          wanSource: voucherIfaces.wanSource || null,
          routerId: voucherId,
          routerName: roles.voucher ? roles.voucher.name : null,
          sampledAt: voucherWanIfaceEarly.snapshotAt || null,
          intervalMs: voucherWanIfaceEarly.intervalMs ?? null
        })
    : null;
  const voucherHistoryKey = `voucher|${voucherId}|${voucherWanTraffic ? voucherWanTraffic.interface : '-'}`;
  let historyVoucher = trafficWaveHistory.get(voucherHistoryKey);
  if (!historyVoucher) {
    historyVoucher = [];
    trafficWaveHistory.set(voucherHistoryKey, historyVoucher);
  }
  if (voucherWanTraffic && voucherWanTraffic.rateKnown) {
    const lastPoint = historyVoucher[historyVoucher.length - 1];
    if (!lastPoint || (now - lastPoint.time >= 1500)) {
      historyVoucher.push({
        time: now,
        label: new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit',
          second: '2-digit', hourCycle: 'h23'
        }).format(new Date(now)),
        interface: voucherWanTraffic.interface,
        routerId: voucherId,
        rxMbps: voucherWanTraffic.rxMbps,
        txMbps: voucherWanTraffic.txMbps
      });
      if (historyVoucher.length > MAX_HISTORY_POINTS) historyVoucher.shift();
    }
  }

  // --- Klien: PPPoE dari MikroTik PPPoE, Voucher dari MikroTik Voucher ---
  const pppoeClients = summarizePppoe(
    pppoeBundle ? pppoeBundle.results.pppActive : null,
    pppoeBundle ? pppoeBundle.results.pppSecrets : null,
    {
      configured: Boolean(roles.pppoe),
      connected: toBool(pppoeBundle && pppoeBundle.connected),
      routerId: pppoeId,
      routerName: roles.pppoe ? roles.pppoe.name : null,
      now
    }
  );
  // Bacaan sesi jatuh 0/parsial berkala tidak boleh menimpa angka sehat:
  // pakai bacaan bagus terakhir <=2 menit berlabel stale, dan jangan
  // beri makan presence/top-panel dengan bacaan parsial itu.
  let pppoePartialDrop = false;
  if (pppoeClients.available && Number(pppoeClients.active) >= 20) {
    lastGoodPppoeByRouter.set(String(pppoeId), { clients: { ...pppoeClients }, at: now });
  } else {
    const lastGood = lastGoodPppoeByRouter.get(String(pppoeId));
    const currentActive = Number(pppoeClients.active);
    if (lastGood && now - lastGood.at <= 120000 &&
        (!pppoeClients.available || !Number.isFinite(currentActive) ||
         currentActive < Number(lastGood.clients.active) * 0.5)) {
      pppoePartialDrop = true;
      Object.assign(pppoeClients, lastGood.clients, {
        available: true, stale: true, staleAgeMs: now - lastGood.at,
        source: 'data-terakhir'
      });
      warnings.push('Data PPPoE sesaat belum terbaca, menampilkan data terakhir');
    }
  }
  pppoeClients.presenceEvents = pppoePartialDrop ? [] : feedPresenceTracker(pppoeBundle, now);
  pppoeClients.presence = presenceTracker.snapshot();
  if (pppoeClients.stale) {
    warnings.push('Data secret PPPoE ' + pppoeClients.staleLabel +
      '; pengumuman offline ditahan sampai bacaan segar');
  }
  const hotspotClients = summarizeHotspot(
    voucherBundle ? voucherBundle.results.hotspotActive : null,
    voucherBundle ? voucherBundle.results.hotspotUsers : null,
    {
      configured: Boolean(roles.voucher),
      connected: toBool(voucherBundle && voucherBundle.connected),
      routerId: voucherId,
      routerName: roles.voucher ? roles.voucher.name : null,
      now
    }
  );
  // Waktu bacaan online voucher selalu menyertai angkanya, supaya
  // angka cache/rekonsiliasi tidak dikira bacaan detik ini.
  hotspotClients.onlineFetchedAt = new Date(now).toISOString();
  // Penjaga data-bagus-terakhir hotspot, sama seperti PPPoE: bacaan
  // jatuh 0/parsial <=2 menit menampilkan data terakhir berlabel
  // stale, bukan 0 palsu yang membeku di dashboard.
  if (hotspotClients.available && Number(hotspotClients.activeUsers) >= 20) {
    lastGoodHotspotByRouter.set(String(voucherId), { clients: { ...hotspotClients }, at: now });
  } else {
    const lastGoodHs = lastGoodHotspotByRouter.get(String(voucherId));
    const curHs = Number(hotspotClients.activeUsers);
    if (lastGoodHs && now - lastGoodHs.at <= 120000 &&
        (!hotspotClients.available || !Number.isFinite(curHs) ||
         curHs < Number(lastGoodHs.clients.activeUsers) * 0.5)) {
      Object.assign(hotspotClients, lastGoodHs.clients, {
        available: true, stale: true, staleAgeMs: now - lastGoodHs.at,
        source: 'data-terakhir'
      });
      warnings.push('Data user voucher sesaat belum terbaca, menampilkan data terakhir');
    }
  }

  if (hotspotClients.stale) {
    warnings.push('Data user voucher ' + hotspotClients.staleLabel);
  }

  // --- Traffic terpisah: WAN / PPPoE / Voucher (total = WAN, bukan
  // penjumlahan semua interface yang mencampur arah dan peran) ---
  let pppoeTr = pppoeBundle && pppoeBundle.connected
    ? pppoeTraffic(pppoeIfaces.formatted, pppoeClients.sessions) : null;
  if (pppoeTr) {
    pppoeTr = { ...pppoeTr, routerId: pppoeId, routerName: roles.pppoe ? roles.pppoe.name : null };
  }
  const hotspotServersRes = voucherBundle && voucherBundle.results.hotspotServers;
  let voucherTr = voucherBundle && voucherBundle.connected
    ? hotspotTraffic(voucherIfaces.formatted,
        hotspotServersRes && hotspotServersRes.ok ? hotspotServersRes.data : [],
        voucherIfaces.wanName)
    : null;
  if (voucherTr) {
    voucherTr = { ...voucherTr, routerId: voucherId, routerName: roles.voucher ? roles.voucher.name : null };
  } else if (roles.voucher && voucherBundle && voucherBundle.connected) {
    warnings.push('Interface layanan hotspot MikroTik Voucher belum teridentifikasi (ini beda dari Jalur Internet/uplink)');
  }

  const voucherWanIface = voucherIfaces.wanName
    ? voucherIfaces.formatted.find(i => i.name === voucherIfaces.wanName) : null;
  const dualRole = Boolean(roles.pppoe && roles.voucher &&
    String(roles.pppoe.id) === String(roles.voucher.id));
  let combinedTr = combinedTraffic([
    wanIface ? {
      role: 'pppoe', routerId: pppoeId,
      routerName: roles.pppoe ? roles.pppoe.name : null,
      iface: wanIface, dualRole
    } : null,
    voucherWanIface ? {
      role: 'voucher', routerId: voucherId,
      routerName: roles.voucher ? roles.voucher.name : null,
      iface: voucherWanIface, dualRole
    } : null
  ]);
  if (roles.voucher && voucherBundle && voucherBundle.connected && !voucherWanIface) {
    const candidate = voucherIfaces.formatted.find(i => i.candidateUplink);
    warnings.push(candidate
      ? `Jalur Internet (uplink) MikroTik Voucher belum pasti, jadi traffic gabungan baru sebagian. Kandidat ${candidate.name} hanya dari pola traffic/nama: buka Pengaturan → MikroTik dan pilih jalur kabel internet masuk, jangan asal pencet kandidat`
      : 'Jalur Internet (uplink) MikroTik Voucher belum teridentifikasi dari rute, jadi traffic gabungan baru sebagian. Buka Pengaturan → MikroTik dan pilih jalur kabel internet masuk sebagai Jalur Internet');
  }
  for (const [label, ifaces] of [['PPPoE', pppoeIfaces], ['Voucher', voucherIfaces]]) {
    for (const iface of ifaces.formatted || []) {
      // Port ditandai kosong yang link-nya menyala tetapi traffic-nya
      // 0/belum terbaca dan bukan jalur internet terbukti tidak lagi
      // diperingatkan tiap poll (kabel idle memang begitu); prompt
      // luruskan tanda tetap ada di Pengaturan. Peringatan NOC hanya
      // bila terbukti dipakai: ada traffic atau terbukti rute.
      if (iface.needsMonitorPrompt &&
          (iface.trafficMeasured || iface.recommendedUplink)) {
        warnings.push(iface.recommendedUplink
          ? `Port ${iface.name} MikroTik ${label} ditandai kosong, tetapi sebenarnya bukan kosong: terbukti jalur internet dari rute${iface.trafficMeasured ? ' dan ada traffic' : ''}. Buka Pengaturan → MikroTik lalu pencet Pakai Jalur Ini agar tandanya selaras`
          : iface.trafficMeasured
            ? `Port ${iface.name} MikroTik ${label} ditandai kosong, tetapi sebenarnya bukan kosong: sekarang aktif dan ada traffic. Buka Pengaturan → MikroTik lalu pencet Ya, Monitor bila memang dipakai`
            : `Port ${iface.name} MikroTik ${label} ditandai kosong, tetapi sebenarnya bukan kosong: sekarang aktif (link menyala, traffic ${iface.rateKnown ? 'sedang 0/kecil' : 'belum terbaca'}). Buka Pengaturan → MikroTik lalu pencet Ya, Monitor bila memang dipakai`);
      }
    }
  }
  // Satu sumber counter: bundle dan sampler live sudah satu rantai
  // delta. Poll penuh cukup memakai sampel counter TERBARU (live 1
  // detik yang sama dengan SSE) bila tidak kehilangan router yang
  // sudah terbaca bundle; perbandingan knownSourceCount lama membuat
  // pilihan berfluktuasi tiap poll (gabungan <-> sebagian <-> 0).
  try {
    const liveSample = await Promise.race([
      getLiveTrafficSample(false),
      new Promise(resolve => setTimeout(() => resolve(null), 700))
    ]);
    const liveCombined = liveSample && liveSample.combined;
    const liveAt = Number((liveCombined && liveCombined.sampledAt) ||
      (liveSample && liveSample.timestamp) || 0);
    const bundleAt = Number((combinedTr && combinedTr.sampledAt) || 0);
    if (liveCombined && liveAt >= bundleAt &&
        Number(liveCombined.sourceCount || 0) >=
          Number((combinedTr && combinedTr.sourceCount) || 0)) {
      combinedTr = liveCombined;
    }
  } catch (_) {}
  // Satu sumber: WAN per peran selalu diturunkan dari sampel
  // gabungan final, bukan bundle/live campuran. PPPoE + Voucher
  // dengan demikian persis gabungan pada payload yang sama.
  if (combinedTr && Array.isArray(combinedTr.sources) &&
      combinedTr.sources.length) {
    wanTraffic = wanShapeFromCombined(combinedTr, 'pppoe');
    voucherWanTraffic = wanShapeFromCombined(combinedTr, 'voucher');
  }
  const trafficStats = recordCombinedTraffic(combinedTr, settings, now);
  if (trafficStats.capacity.status === 'critical') {
    warnings.push(`Kapasitas traffic gabungan kritis ${fmtIdPercentText(trafficStats.capacity.percent)}`);
  } else if (trafficStats.capacity.status === 'warning') {
    warnings.push(`Kapasitas traffic gabungan ${fmtIdPercentText(trafficStats.capacity.percent)}`);
  }

  const rawAcsStats = await acsPromise;
  let identityCustomers = [];
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(customers)').all().map(r => r.name));
    const wanted = ['id','name','status','pppoe_username','genieacs_tag','mac_address','onu_sn']
      .filter(c => cols.has(c));
    if (wanted.length) identityCustomers = db.prepare(`SELECT ${wanted.join(',')} FROM customers`).all();
  } catch (_) {}
  const secretNames = pppoeBundle && pppoeBundle.results.pppSecrets &&
      pppoeBundle.results.pppSecrets.ok
    ? (pppoeBundle.results.pppSecrets.data || []).map(r => r.name).filter(Boolean) : [];
  // AP summary dibuat sesudah ACS di bawah; profil AP dibaca langsung
  // agar identitas ONT tetap cocok walau ringkasan AP belum terbentuk.
  let identityApProfiles = [];
  try { identityApProfiles = apVoucherService.profiles(pppoeId); } catch (_) {}
  const activePppoeRows = pppoeBundle && pppoeBundle.results.pppActive &&
    pppoeBundle.results.pppActive.ok
    ? pppoeBundle.results.pppActive.data : null;
  const activePppoeNames = activePppoeRows
    ? rememberActivePppoeNames(activePppoeRows)
    : freshActivePppoeNames(now);
  const enrichedAcsStats = applyPppoeOnlineToAcs(
    enrichAcsOntIdentities(rawAcsStats, {
      customers: identityCustomers,
      apProfiles: identityApProfiles,
      secretNames
    }), activePppoeNames);
  let ontOfflineEvents = ontOfflineTracker.recentEvents(now);
  if (enrichedAcsStats.available && !enrichedAcsStats.stale && Array.isArray(enrichedAcsStats.devices)) {
    const freshOntEvents = ontOfflineTracker.observe(enrichedAcsStats.devices, now);
    if (freshOntEvents.length) dispatchOntOfflineEvents(freshOntEvents);
    ontOfflineEvents = ontOfflineTracker.recentEvents(now);
    lastOntOfflineCheckAt = now;
  }
  const { devices: _ontDevices, ...acsStats } = enrichedAcsStats;
  acsStats.ontOfflineEvents = ontOfflineEvents;
  acsStats.ontOffline = ontOfflineTracker.snapshot();
  if (acsStats.configured && !acsStats.pending && !acsStats.available) {
    warnings.push('ACS TR-069 belum terhubung');
  } else if (acsStats.partial) {
    warnings.push('Sebagian server ACS TR-069 belum terhubung');
  }

  const dashboardSnapshot = await snapshotPromise;
  const customerStats = nocCustomerStats(dashboardSnapshot);
  let securityStats = { blockedCount: cachedBlockedCount || 0, available: false };
  try {
    try {
      if (now - lastBlockedCountCheck > 30000) {
        const secRow = db.prepare("SELECT COUNT(*) as c FROM audit_trail WHERE action LIKE '%BLOCK%' OR action LIKE '%BRUTE%'").get();
        if (secRow) cachedBlockedCount = secRow.c;
        lastBlockedCountCheck = now;
      }
      securityStats.blockedCount = cachedBlockedCount;
      securityStats.available = true;
    } catch (_) {}
  } catch (dbErr) {
    logger.debug(`[NOC Service] DB query error: ${dbErr.message}`);
  }

  /* RAM server satu definisi dengan Monitoring (MemAvailable). */
  const _hostMem = hostMemory.getHostMemory();
  const hostTotalMem = _hostMem.totalBytes || 0;
  const hostUsedMem = _hostMem.usedBytes || 0;

  const mainRouterName = (allRouters.find(r => String(r.id) === String(effectiveRouterId)) || {}).name;
  const mainRole = roles.pppoe && String(roles.pppoe.id) === String(effectiveRouterId) &&
      roles.voucher && String(roles.voucher.id) === String(effectiveRouterId) ? 'dual'
    : roles.pppoe && String(roles.pppoe.id) === String(effectiveRouterId) ? 'pppoe'
    : roles.voucher && String(roles.voucher.id) === String(effectiveRouterId) ? 'voucher' : null;
  const hardware = {
    pppoe: shapeRouterHardware(pppoeBundle, roles.pppoe, 'pppoe'),
    voucher: shapeRouterHardware(voucherBundle, roles.voucher, 'voucher')
  };
  const selectedHardware = shapeRouterHardware(
    mainBundle,
    { id: effectiveRouterId, name: mainRouterName || null },
    mainRole
  );
  // AP presence tidak diproses dari roster secret basi: secret AP
  // yang sudah dihapus tidak boleh diumumkan offline.
  const apVerified = toBool(pppoeBundle && pppoeBundle.connected &&
    !isStaleMenuResult(pppoeBundle.results.pppActive, now) &&
    !isStaleMenuResult(pppoeBundle.results.pppSecrets, now));
  const apVoucher = apVerified
    ? apVoucherService.summarizeFromNoc({
        routerKey: pppoeId, routerName: roles.pppoe ? roles.pppoe.name : null,
        secrets: pppoeBundle.results.pppSecrets.data || [],
        active: pppoeBundle.results.pppActive.data || [],
        interfaces: pppoeIfaces.formatted, now, available: true,
        voucherActive: voucherBundle && voucherBundle.results.hotspotActive &&
          voucherBundle.results.hotspotActive.ok
          ? (voucherBundle.results.hotspotActive.data || []) : null,
        voucherInterfaces: voucherIfaces.formatted,
        hotspotServers: voucherBundle && voucherBundle.results.hotspotServers &&
          voucherBundle.results.hotspotServers.ok
          ? (voucherBundle.results.hotspotServers.data || []) : []
      })
    : { available: false, total: null, enabled: null, online: null, offline: null, disabled: null, items: [] };
  if (apVoucher.available) {
    const secretsRes = pppoeBundle.results.pppSecrets;
    apVoucher.fetchedAt = Number(secretsRes.fetchedAt) || now;
    apVoucher.ageMs = Math.max(0, now - apVoucher.fetchedAt);
    apVoucher.stale = apAgeStale(apVoucher.ageMs);
    apVoucher.staleLabel = apVoucher.stale
      ? 'data AP terakhir ' + fmtDataAgeLabel(apVoucher.ageMs) +
        ' lalu (basi)' : null;
  }
  const customerStatsOnline = withBillingSessionOnline(customerStats, apVoucher);
  // Stok voucher dari snapshot bersama yang sama dengan
  // Dashboard/APK (timeout + label sebagian identik), bukan race
  // 4 detik sendiri yang membuat NOC "belum terbaca" lebih dulu.
  const voucherSource = dashboardSnapshot
    ? dashboardSnapshot.voucherSource : null;
  // Rekonsiliasi voucher online: stok voucher membaca /ip/hotspot/active
  // lewat jalur terpisah (cache sendiri). Bila bundle NOC sesaat hanya
  // mengembalikan segelintir sesi (mis. 4) sedangkan stok router yang
  // sama membaca ±196 online, angka bundle itu parsial dan tidak boleh
  // tampil sebagai kebenaran. Pakai bacaan stok yang lebih lengkap,
  // berlabel sumbernya; selisih kecil (fluktuasi wajar) tidak disentuh.
  if (voucherSource && voucherSource.stock && voucherSource.stock.available &&
      Number.isFinite(Number(voucherSource.stock.total))) {
    // Satu snapshot stok yang sama untuk total user: cache hotspotUsers
    // 60 detik tidak boleh tampil 5076 sementara stok segar 5075.
    hotspotClients.total = Number(voucherSource.stock.total);
    if (Number.isFinite(Number(voucherSource.stock.disabled))) {
      hotspotClients.disabled = Number(voucherSource.stock.disabled);
      hotspotClients.enabled = Math.max(0, hotspotClients.total - hotspotClients.disabled);
    }
    hotspotClients.totalSource = 'stok-voucher';
  }
  if (voucherSource && voucherSource.stock && voucherSource.stock.available &&
      Number.isFinite(Number(voucherSource.stock.onlineUsers))) {
    const stockOnline = Number(voucherSource.stock.onlineUsers);
    const bundleOnline = hotspotClients.activeUsers;
    if (bundleOnline === null || bundleOnline === undefined ||
        (stockOnline >= 20 && bundleOnline < stockOnline * 0.5)) {
      hotspotClients.activeUsers = stockOnline;
      if (Number.isFinite(Number(voucherSource.stock.onlineSessions))) {
        hotspotClients.activeSessions = Number(voucherSource.stock.onlineSessions);
        hotspotClients.active = hotspotClients.activeSessions;
      }
      hotspotClients.available = true;
      hotspotClients.onlineSource = 'stok-voucher';
      hotspotClients.onlineFetchedAt = voucherSource.fetchedAt || null;
      if (hotspotClients.enabled > 0) {
        hotspotClients.activePercent = Math.min(100,
          Number(((stockOnline / hotspotClients.enabled) * 100).toFixed(1)));
      }
    }
  }
  // Persen voucher satu tempat sesudah rekonsiliasi stok: penyebut
  // berubah tanpa penggantian online tidak boleh meninggalkan persen basi.
  hotspotClients.activePercent = hotspotClients.activeUsers !== null &&
      hotspotClients.activeUsers !== undefined && hotspotClients.enabled > 0
    ? Math.min(100, Number(((hotspotClients.activeUsers / hotspotClients.enabled) * 100).toFixed(1)))
    : null;
  const topPanels = {
    ...(pppoePartialDrop ? topPanelsTracker.panels(now) : feedTopPanels(pppoeBundle, pppoeIfaces, apVoucher, now)),
    topSellers: topSellerSales(now)
  };
  // Satu alerts[] sesudah interface + ACS + oltPon diketahui;
  // warning dan health membaca daftar yang sama.
  const oltPon = await oltPonPromise;
  const interfaceGroups = [];
  const groupSeen = new Set();
  for (const [rid, rname, ifaces] of [
    [effectiveRouterId, mainRouterName || null, mainIfaces],
    [pppoeId, roles.pppoe ? roles.pppoe.name : null, pppoeIfaces],
    [voucherId, roles.voucher ? roles.voucher.name : null, voucherIfaces]
  ]) {
    if (rid === null || rid === undefined || groupSeen.has(String(rid))) continue;
    groupSeen.add(String(rid));
    interfaceGroups.push({ routerId: rid, routerName: rname,
      interfaces: ifaces.formatted || [] });
  }
  const alerts = buildNocAlerts({
    interfaceGroups, acs: acsStats, oltPon, now,
    debounceState: interfaceDownDebounceState
  });
  const allWarnings = [...warnings, ...alertWarningMessages(alerts, warnings)];
  const payload = {
    ok: toBool(mainBundle && mainBundle.connected),
    offline: !(mainBundle && mainBundle.connected),
    warning: allWarnings.length ? allWarnings.join(' • ') : null,
    alerts,
    snapshot: nocSnapshotMeta(dashboardSnapshot),
    timestamp: now,
    routers: roles,
    hardware,
    router: selectedHardware,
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
      wanPppoe: wanTraffic,
      wanVoucher: voucherWanTraffic,
      historyPppoe: history.filter(pt => now - pt.time <= 120000),
      historyVoucher: historyVoucher.filter(pt => now - pt.time <= 120000),
      pppoe: pppoeTr,
      hotspot: voucherTr,
      voucher: voucherTr,
      combined: combinedTr,
      // Waktu sampel counter traffic (bukan waktu fetch mulai):
      // klien membandingkan ini dengan sampel SSE agar poll lama
      // tidak menimpa speedometer yang lebih baru.
      sampledAt: (combinedTr && combinedTr.sampledAt) ||
        Math.max(Number((wanTraffic && wanTraffic.sampledAt) || 0),
          Number((voucherWanTraffic && voucherWanTraffic.sampledAt) || 0)) || null,
      stats: trafficStats,
      total: wanTraffic,
      // Titik lama (layar sempat mati) tidak ditampilkan sebagai grafik kini.
      history: history.filter(pt => now - pt.time <= 120000)
    },
    interfaces: mainIfaces.formatted,
    interfacesRouter: { id: effectiveRouterId, name: mainRouterName || null, role: mainRole },
    // Interface router peran lain hanya dikirim bila bukan router terpilih
    // (tab PPPoE Dynamic tetap dari MikroTik PPPoE walau layar di Voucher).
    interfaceSetup: {
      pppoe: {
        routerId: pppoeId, routerName: roles.pppoe ? roles.pppoe.name : null,
        uplink: pppoeIfaces.wanName, uplinkSource: pppoeIfaces.wanSource || null, detectedUplink: pppoeIfaces.detectedWanName || null,
        uplinkEvidence: pppoeIfaces.evidence || null,
        recommendedUplink: (pppoeIfaces.formatted.find(i => i.recommendedUplink) || {}).name || null,
        candidateUplink: (pppoeIfaces.formatted.find(i => i.candidateUplink) || {}).name || null,
        activeUnused: pppoeIfaces.formatted.filter(i => i.needsMonitorPrompt).map(i => i.name)
      },
      voucher: {
        routerId: voucherId, routerName: roles.voucher ? roles.voucher.name : null,
        uplink: voucherIfaces.wanName, uplinkSource: voucherIfaces.wanSource || null, detectedUplink: voucherIfaces.detectedWanName || null,
        uplinkEvidence: voucherIfaces.evidence || null,
        recommendedUplink: (voucherIfaces.formatted.find(i => i.recommendedUplink) || {}).name || null,
        candidateUplink: (voucherIfaces.formatted.find(i => i.candidateUplink) || {}).name || null,
        activeUnused: voucherIfaces.formatted.filter(i => i.needsMonitorPrompt).map(i => i.name)
      }
    },
    pppoeInterfaces: String(pppoeId) === String(effectiveRouterId) ? [] : pppoeIfaces.formatted,
    voucherInterfaces: String(voucherId) === String(effectiveRouterId) ? [] : voucherIfaces.formatted,
    clients: {
      pppoe: pppoeClients,
      hotspot: hotspotClients,
      voucher: hotspotClients,
      // Tanpa omzet: hanya stok + waktu bacaan + label sebagian.
      voucherSource: nocVoucherSource(dashboardSnapshot),
      billing: customerStatsOnline,
      // Presence per pelanggan untuk Peta PPPoE: nama sesi aktif
      // terverifikasi bundle; belum terbaca = available false,
      // bukan semua pelanggan offline.
      customerPresence: customerPresenceShape(
        Boolean(activePppoeRows) ||
          (lastActivePppoeNames.at > 0 &&
            now - lastActivePppoeNames.at <=
              MIKROTIK_PRESENCE_MAX_AGE_MS),
        lastActivePppoeNames.at || null, activePppoeNames, now),
      apVoucher,
      categories: {
        billingCustomers: customerStatsOnline,
        apVoucher: apVoucherService.publicSummary(apVoucher),
        voucherUsersOnline: hotspotClients.activeUsers,
        voucherSessionsOnline: hotspotClients.activeSessions,
        voucherStock: voucherSource ? voucherSource.stock : null,
        // Privasi keuangan: omzet voucher TIDAK tampil/terkirim ke
        // NOC live (keputusan Imam). NOC hanya operasional.
        pppoeSecrets: {
          total: pppoeClients.total, enabled: pppoeClients.enabled,
          online: pppoeClients.active,
          offline: pppoeClients.offline, disabled: pppoeClients.disabled,
          disabledActive: pppoeClients.disabledActive ?? null,
          orphanActive: pppoeClients.orphanActive ?? null,
          activeUsers: pppoeClients.activeUsers ?? null,
          billingSecretTotal: apVoucher.billingSecretTotal ?? null,
          billingSecretOnline: apVoucher.billingSecretOnline ?? null
        }
      }
    },
    acs: acsStats,
    oltPon,
    operations: operationsSummary(),
    topPanels,
    attendanceEvents: recentAttendanceEvents(),
    security: securityStats,
    server: {
      nodeVersion: process.version,
      hostUptime: Math.round(os.uptime()),
      hostMemPercent: Number(((hostUsedMem / hostTotalMem) * 100).toFixed(1)),
      hostMemoryUsedMb: Math.round(hostUsedMem / (1024 * 1024)),
      hostMemoryTotalMb: Math.round(hostTotalMem / (1024 * 1024)),
      hostMemoryLabel: hostMemory.HOST_MEMORY_LABEL,
      loadAvg: os.loadavg().map(n => Number(n.toFixed(2)))
    }
  };

  payload.health = nocHealth(payload, now);
  cachedByRouter.set(cacheKey, { payload, time: Date.now() });
  return payload;
}

// Background sampler so traffic history is always warm and accurate while NOC is active
let backgroundSamplerStarted = false;
async function liveWanConnection(routerId) {
  const key = String(routerId);
  const hit = liveWanConnections.get(key);
  if (hit && hit.conn && hit.conn.api) {
    hit.lastUsedAt = Date.now();
    return hit.conn;
  }
  const conn = await mikrotikService.getConnection(routerId);
  liveWanConnections.set(key, { conn, lastUsedAt: Date.now() });
  return conn;
}
function dropLiveWanConnection(routerId) {
  const key = String(routerId);
  const hit = liveWanConnections.get(key);
  liveWanConnections.delete(key);
  if (hit && hit.conn && hit.conn.api) {
    try { hit.conn.api.close(); } catch (_) {}
  }
}
// Counter WAN satu baris via IP lokal MikroTik, delta byte persis
// seperti WinBox/Mikhmon: rate = delta byte x 8 / jeda detik nyata.
async function sampleLiveWanCounter(role, entry, dualRole) {
  const identity = liveWanIdentity.get(String(entry.id));
  if (!identity) return null; // nama divalidasi dari baris counter; jangan kedaluwarsa jadi --
  let conn;
  try {
    conn = await liveWanConnection(entry.id);
    // Timestamp tepat sebelum query dikirim (sesudah koneksi/login):
    // counter dibaca router di awal print. Dulu timestamp diambil
    // sebelum login, jeda delta menggelembung lalu menyusut bergantian.
    const startedAt = Date.now();
    const rows = await Promise.race([
      conn.api.send(['/interface/print',
        '=.proplist=name,rx-byte,tx-byte,running,disabled',
        `?name=${identity.name}`]),
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('Timeout counter WAN')), 3000);
        if (t.unref) t.unref();
      })
    ]);
    const row = (Array.isArray(rows) ? rows : [])
      .find(r => String(r.name || '') === identity.name);
    if (!row) { liveWanIdentity.delete(String(entry.id)); return null; }
    // Timestamp = waktu query dikirim, sama seperti bundle: counter
    // dibaca router di awal print satu baris ini.
    const at = startedAt;
    const rxBytes = toCount(firstDefined(row, ['rx-byte', 'rxByte']));
    const txBytes = toCount(firstDefined(row, ['tx-byte', 'txByte']));
    // Rantai delta yang sama dengan bundle (observeWanCounter).
    const rate = observeWanCounter(entry.id, identity.name, rxBytes, txBytes, at);
    // Rate tampil utama dari monitor-traffic MikroTik sendiri (angka
    // yang sama dengan yang Imam lihat langsung di WinBox LAN1):
    // router menghitung bps-nya sendiri, jadi selisih waktu proses
    // API tidak bisa menggelembungkan delta byte jadi 700-900 Mbps.
    // rx = download masuk LAN1, tx = upload keluar LAN1, terpisah.
    // Gagal/timeout -> rate delta counter di atas tetap dipakai.
    try {
      const mtRows = await Promise.race([
        conn.api.send(['/interface/monitor-traffic',
          `=interface=${identity.name}`, '=once=']),
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('Timeout monitor-traffic')), 2000);
          if (t.unref) t.unref();
        })
      ]);
      const mt = (Array.isArray(mtRows) ? mtRows : [])[0] || null;
      const mtRx = Number(firstDefined(mt || {}, ['rx-bits-per-second', 'rxBitsPerSecond']));
      const mtTx = Number(firstDefined(mt || {}, ['tx-bits-per-second', 'txBitsPerSecond']));
      if (mt && Number.isFinite(mtRx) && Number.isFinite(mtTx) &&
          mtRx >= 0 && mtTx >= 0 &&
          mtRx <= MAX_PLAUSIBLE_IFACE_BPS && mtTx <= MAX_PLAUSIBLE_IFACE_BPS) {
        rate.rxBps = Math.round(mtRx);
        rate.txBps = Math.round(mtTx);
        rate.rateKnown = true;
        rate.rateSource = 'monitor-traffic';
        // Rate sah terakhir di rantai counter ikut rate router, agar
        // bundle/keepPrev menampilkan angka yang sama, bukan delta lama.
        const state = wanCounterState.get(`${entry.id}|${identity.name}`);
        if (state) {
          state.rxSpeedBps = rate.rxBps;
          state.txSpeedBps = rate.txBps;
          state.rateKnown = true;
        }
      }
    } catch (_) { /* delta counter tetap jadi cadangan jujur */ }
    return {
      role, routerId: entry.id, routerName: entry.name || null, dualRole,
      sampledAt: rate.sampledAt, intervalMs: rate.intervalMs,
      iface: {
        name: identity.name, rxSpeedBps: rate.rxBps, txSpeedBps: rate.txBps,
        rateKnown: rate.rateKnown, bytesIn: rate.bytesIn, bytesOut: rate.bytesOut,
        snapshotAt: rate.sampledAt, intervalMs: rate.intervalMs,
        wanSource: identity.source || null
      }
    };
  } catch (_) {
    dropLiveWanConnection(entry.id);
    return null;
  }
}
async function sampleCombinedTrafficOnce() {
  let settings = {};
  try { settings = getSettings() || {}; } catch (_) {}
  const roles = resolveRouterRoles(
    getNocRouters(), settings, getRoleRouterId('pppoe'), getRouterUsageHints());
  const entries = [
    roles.pppoe ? { role: 'pppoe', entry: roles.pppoe } : null,
    roles.voucher ? { role: 'voucher', entry: roles.voucher } : null
  ].filter(Boolean);
  const seen = new Set();
  const unique = entries.filter(({ entry }) => {
    if (seen.has(String(entry.id))) return false;
    seen.add(String(entry.id)); return true;
  });
  const dualRole = Boolean(roles.pppoe && roles.voucher &&
    String(roles.pppoe.id) === String(roles.voucher.id));
  // Jalur cepat 1 detik: counter WAN saja, dua MikroTik bersamaan,
  // koneksi API persisten per router (tanpa login ulang tiap detik).
  let fetched = await Promise.all(unique.map(({ role, entry }) =>
    sampleLiveWanCounter(role, entry, dualRole)));
  // Identitas WAN belum ada/basi/gagal: identifikasi sekali lewat
  // bundle interfaces+routes, lalu detik berikutnya jalur cepat lagi.
  if (fetched.some(x => !x)) {
    fetched = await Promise.all(unique.map(async ({ role, entry }, idx) => {
      if (fetched[idx]) return fetched[idx];
      // Identifikasi gagal tidak diulang tiap detik SSE: bundle
      // interfaces+routes itu berat dan berebut CPU MikroTik dengan
      // sampler/poll, membuat counter live ikut lambat/artefak.
      // Poll penuh 2,5 detik tetap mengisi identitas; discovery di
      // sini cukup 1x per 10 detik per router.
      const lastDiscovery = liveWanDiscoveryAt.get(String(entry.id)) || 0;
      if (Date.now() - lastDiscovery < 10000) return null;
      liveWanDiscoveryAt.set(String(entry.id), Date.now());
      const bundle = await fetchRouterBundle(entry.id, ['interfaces', 'routes']);
      const ifaces = bundleInterfaces(bundle, Date.now(), settings);
      const wan = ifaces.wanName
        ? ifaces.formatted.find(i => i.name === ifaces.wanName) : null;
      if (!wan) return null;
      // bundleInterfaces sudah memberi makan rantai counter bersama;
      // tidak ada seed baseline kedua untuk jalur cepat.
      return {
        role, routerId: entry.id, routerName: entry.name || null, dualRole,
        sampledAt: wan.snapshotAt || Date.now(),
        intervalMs: wan.intervalMs ?? null, iface: wan
      };
    }));
  }
  // Koneksi persisten yang tidak dipakai >30 detik ditutup.
  for (const [key, hit] of liveWanConnections) {
    if (Date.now() - hit.lastUsedAt > 30000) dropLiveWanConnection(key);
  }
  const sources = fetched.filter(Boolean);
  const sampledAt = sources.length
    ? Math.max(...sources.map(x => x.sampledAt || Date.now())) : Date.now();
  const combined = combinedTraffic(sources);
  // Kapasitas dari snapshot combined yang SAMA dengan speedometer/
  // KPI sampel SSE ini: ticker + kartu kapasitas klien wajib memakai
  // angka siklus ini, bukan persen poll penuh sebelumnya (audit
  // 20261223: jarum 192 Mbps tetapi ticker/kartu masih 84%).
  const liveTrafficStats = combined
    ? recordCombinedTraffic(combined, settings, sampledAt) : null;
  // History grafik dari sampel live yang sama (1 detik), terpisah
  // PPPoE/Voucher, agar grafik kanan/kiri tetap jalan walau poll
  // penuh lambat. Kunci sama dengan fetchNocData.
  for (const src of sources) {
    if (!src.iface.rateKnown) continue;
    const histKey = src.role === 'voucher'
      ? `voucher|${src.routerId}|${src.iface.name}`
      : `${src.routerId}|${src.iface.name}`;
    let hist = trafficWaveHistory.get(histKey);
    if (!hist) { hist = []; trafficWaveHistory.set(histKey, hist); }
    const lastPt = hist[hist.length - 1];
    if (!lastPt || src.sampledAt - lastPt.time >= 1500) {
      hist.push({
        time: src.sampledAt,
        label: new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit',
          second: '2-digit', hourCycle: 'h23'
        }).format(new Date(src.sampledAt)),
        interface: src.iface.name,
        routerId: src.routerId,
        rxMbps: Number((src.iface.rxSpeedBps / 1e6).toFixed(2)),
        txMbps: Number((src.iface.txSpeedBps / 1e6).toFixed(2))
      });
      if (hist.length > MAX_HISTORY_POINTS) hist.shift();
    }
  }
  const wanOf = (role) => {
    const src = sources.find(x => x.role === role);
    return src ? trafficShape(src.iface.name, src.iface.rxSpeedBps, src.iface.txSpeedBps, {
      rateKnown: src.iface.rateKnown, wanSource: src.iface.wanSource || null,
      routerId: src.routerId, routerName: src.routerName,
      sampledAt: src.sampledAt || sampledAt, intervalMs: src.intervalMs ?? null
    }) : null;
  };
  return {
    timestamp: sampledAt,
    combined,
    wanPppoe: wanOf('pppoe'),
    wanVoucher: wanOf('voucher'),
    capacity: liveTrafficStats ? liveTrafficStats.capacity || null : null
  };
}

let sampleCombinedPending = null;
function sampleCombinedTrafficOnly() {
  if (sampleCombinedPending) return sampleCombinedPending;
  sampleCombinedPending = sampleCombinedTrafficOnce()
    .finally(() => { sampleCombinedPending = null; });
  return sampleCombinedPending;
}

// Sampel traffic live bersama untuk SSE 1 detik: semua layar berbagi
// satu bacaan MikroTik (dedupe 250ms), bukan tiap layar query sendiri.
let liveTrafficCache = { at: 0, data: null };
let liveTrafficPending = null;
async function getLiveTrafficSample(isUserRequest = true) {
  // Hanya SSE layar yang menandai aktif; poll penuh latar (cek ONT
  // 5 menit) tidak boleh membuat sampler selamanya mode aktif.
  if (isUserRequest) lastClientActivityTime = Date.now();
  const now = Date.now();
  if (liveTrafficCache.data && now - liveTrafficCache.at < 250) {
    return liveTrafficCache.data;
  }
  if (liveTrafficPending) return liveTrafficPending;
  liveTrafficPending = (async () => {
    try {
      const sample = await sampleCombinedTrafficOnly();
      const data = sample && sample.combined !== undefined ? sample
        : { timestamp: Date.now(), combined: sample || null, wanPppoe: null, wanVoucher: null };
      // Sampel dengan sumber terbaca selalu dipakai walau delta-nya
      // sedang re-baseline (rateKnown false, nilai = rate sah
      // terakhir): mengembalikan cache lama bertimestamp tua membuat
      // klien menolaknya dan speedometer membeku/bergantian.
      const usable = data.combined &&
        Number(data.combined.sourceCount || 0) > 0;
      if (!usable && liveTrafficCache.data && liveTrafficCache.data.combined &&
          Number(liveTrafficCache.data.combined.sourceCount || 0) > 0 &&
          Date.now() - liveTrafficCache.at < 30000) {
        return liveTrafficCache.data;
      }
      if (usable) liveTrafficCache = { at: Date.now(), data };
      return data;
    } catch (_) {
      return liveTrafficCache.data ||
        { timestamp: Date.now(), combined: null, wanPppoe: null, wanVoucher: null };
    } finally {
      liveTrafficPending = null;
    }
  })();
  return liveTrafficPending;
}

function ensureBackgroundSampler() {
  if (backgroundSamplerStarted) return;
  backgroundSamplerStarted = true;
  const timer = setInterval(async () => {
    const now = Date.now();
    try {
      if (now - lastClientActivityTime > 2 * 60 * 1000) {
        // Layar tertutup: sampler ringan 60 detik khusus counter WAN.
        // Tiap 5 menit cek NOC penuh agar ONT offline >15 menit tetap
        // jadi notifikasi aplikasi + pengingat 1 jam walau wallboard mati.
        if (now - lastOntOfflineCheckAt >= 5 * 60 * 1000) {
          let samplerId = 'settings_json';
          try {
            const pppoeId = getRoleRouterId('pppoe');
            if (pppoeId !== null && pppoeId !== undefined) samplerId = pppoeId;
          } catch (_) {}
          await getNocData(samplerId, false);
        } else if (now - lastTrafficStatsRecordAt >= 60000) {
          await getLiveTrafficSample(false);
        }
        return;
      }
      // Layar aktif: cukup counter WAN dua MikroTik (pola sampler
      // upstream 2,5 detik), lewat jalur sampel bersama yang sama
      // dengan SSE agar cache/baseline tidak maju diam-diam di
      // belakang layar. Bundle penuh sudah dibaca poll UI.
      await getLiveTrafficSample(false);
    } catch (_) {}
  }, 2500);
  if (timer.unref) timer.unref();
}
ensureBackgroundSampler();

// Proyeksi allowlist untuk wallboard publik/kiosk tanpa sesi admin/kasir.
// Admin tetap menerima payload penuh. Publik tidak menerima username sesi
// PPPoE, comment interface, MAC, detail host/Node, nama server ACS,
// jumlah terisolir, atau hitungan blokir keamanan.
function publicInterfaces(list) {
  let sessionNo = 0;
  const annotated = interfaceRoles.dedupeInterfaceAlarms(
    Array.isArray(list) ? list : []).interfaces;
  return annotated.map((i) => {
    const dynamic = toBool(i && i.isDynamic);
    if (dynamic) sessionNo++;
    return {
      name: dynamic ? `Sesi PPPoE ${sessionNo}` : 'Interface jaringan',
      type: dynamic ? 'pppoe-session' : String((i && i.type) || 'ether'),
      running: toBool(i && i.running),
      disabled: toBool(i && i.disabled),
      status: (i && i.status) || null,
      statusLabel: (i && i.statusLabel) || null,
      inUse: toBool(i && i.inUse),
      alarm: toBool(i && i.alarm),
      comment: '',
      mac: '',
      isWan: toBool(i && i.isWan),
      isDynamic: dynamic,
      rxSpeedBps: Number(i && i.rxSpeedBps) || 0,
      txSpeedBps: Number(i && i.txSpeedBps) || 0,
      rateKnown: toBool(i && i.rateKnown),
      manualRole: dynamic ? null : ((i && i.manualRole) || null),
      effectiveRole: dynamic ? null : ((i && i.effectiveRole) || null),
      roleLabel: dynamic ? null : ((i && i.roleLabel) || null),
      recommendedUplink: toBool(i && i.recommendedUplink),
      candidateUplink: toBool(i && i.candidateUplink),
      needsMonitorPrompt: toBool(i && i.needsMonitorPrompt),
      alarmRoot: dynamic ? null : ((i && i.alarmRoot) || null),
      alarmSuppressedBy: dynamic ? null : ((i && i.alarmSuppressedBy) || null)
    };
  });
}
function publicTrafficShape(tr) {
  if (!tr || typeof tr !== 'object') return null;
  return {
    interface: tr.interface && !String(tr.interface).startsWith('<') ? String(tr.interface) : null,
    rxBps: tr.rxBps ?? null, txBps: tr.txBps ?? null,
    rxMbps: tr.rxMbps ?? null, txMbps: tr.txMbps ?? null,
    rateKnown: tr.rateKnown === undefined || toBool(tr.rateKnown), // Audit46 #5
    sessions: tr.sessions ?? null,
    routerName: tr.routerName || null,
    sampledAt: tr.sampledAt ?? null
  };
}
function publicHardware(h) {
  const x = h && typeof h === 'object' ? h : {};
  return {
    id: x.id ?? null, name: x.name || null, role: x.role || null,
    configured: (x.configured === undefined || toBool(x.configured)) && Boolean(x.id !== null && x.id !== undefined), // Audit46 #5
    connected: toBool(x.connected), resourceAvailable: toBool(x.resourceAvailable),
    // Keputusan Imam 28 Des 2026: papan, versi RouterOS, dan
    // frekuensi CPU ditampilkan juga di /noc publik.
    boardName: x.boardName || 'MikroTik', model: 'RouterBOARD',
    version: x.version || '-',
    architecture: '-', cpuType: 'CPU',
    cpuCount: x.cpuCount ?? null, cpuFrequency: x.cpuFrequency ?? null,
    cpuLoad: x.cpuLoad ?? null,
    cpuLoadAvailable: x.cpuLoad !== null && x.cpuLoad !== undefined,
    totalMemory: x.totalMemory ?? null, freeMemory: x.freeMemory ?? null,
    usedMemory: x.usedMemory ?? null, memoryPercent: x.memoryPercent ?? null,
    totalHdd: x.totalHdd ?? null, freeHdd: x.freeHdd ?? null,
    usedHdd: x.usedHdd ?? null, hddPercent: x.hddPercent ?? null,
    uptime: x.uptime || '-', voltage: x.voltage ?? null,
    temperature: x.temperature ?? null,
    voltageSource: x.voltageSource || null,
    temperatureSource: x.temperatureSource || null
  };
}
function publicOntAlerts(list) {
  return (Array.isArray(list) ? list : []).slice(0, 8).map((x) => {
    return {
      label: x && x.matched ? 'ONT pelanggan/AP' : 'Belum cocok akun PPPoE',
      displayLabel: x && x.matched ? 'ONT pelanggan/AP' : 'Belum cocok akun PPPoE',
      speechLabel: 'satu ONT',
      matched: toBool(x && x.matched), category: x && x.category ? x.category : 'unknown',
      rx: x && x.rx !== undefined ? x.rx : null,
      los: toBool(x && x.los),
      online: toBool(x && x.online),
      fresh: toBool(x && x.fresh),
      ageMs: x && x.ageMs !== undefined ? x.ageMs : null,
      offlineMs: x && x.offlineMs !== undefined ? x.offlineMs : null,
      offlineMinutes: x && x.offlineMinutes !== undefined ? x.offlineMinutes : null,
      severity: x && x.severity ? x.severity : null
    };
  });
}
function publicCombinedTraffic(tr) {
  if (!tr || typeof tr !== 'object') return null;
  return {
    rxBps: tr.rxBps ?? null, txBps: tr.txBps ?? null,
    rxMbps: tr.rxMbps ?? null, txMbps: tr.txMbps ?? null,
    rateKnown: tr.rateKnown === undefined || toBool(tr.rateKnown), // Audit46 #5
    partialRxBps: tr.partialRxBps ?? null,
    partialTxBps: tr.partialTxBps ?? null,
    knownSourceCount: tr.knownSourceCount ?? null,
    complete: toBool(tr.complete),
    sourceCount: tr.sourceCount ?? null,
    sampledAt: tr.sampledAt ?? null,
    sources: (Array.isArray(tr.sources) ? tr.sources : []).map(x => ({
      role: x.role || null,
      routerName: x.routerName || null,
      rxBps: x.rxBps ?? null, txBps: x.txBps ?? null,
      rxMbps: x.rxMbps ?? null, txMbps: x.txMbps ?? null,
      rateKnown: x.rateKnown === undefined || toBool(x.rateKnown),
      wanSource: x.wanSource || null
    }))
  };
}
function publicTrafficStats(stats) {
  if (!stats || typeof stats !== 'object') return null;
  return {
    available: toBool(stats.available),
    startedAt: stats.startedAt || null,
    lastRecordedAt: stats.lastRecordedAt || null,
    monthComplete: toBool(stats.monthComplete),
    today: stats.today || null,
    peakToday: stats.peakToday || null,
    month: stats.month || null,
    capacity: stats.capacity || null
  };
}
// Agregat anonim klien untuk publik internet: hanya hitungan,
// tanpa nama/secret/daftar user.
function publicClientAggregate(x) {
  if (!x || typeof x !== 'object') return null;
  return {
    configured: x.configured === undefined || toBool(x.configured),
    connected: toBool(x.connected),
    available: x.available !== false,
    active: x.active ?? x.activeUsers ?? x.activeSessions ?? null,
    activeUsers: x.activeUsers ?? x.active ?? null,
    activeSessions: x.activeSessions ?? null,
    offline: x.offline ?? null,
    disabled: x.disabled ?? null,
    total: x.total ?? null,
    enabled: x.enabled ?? null,
    activePercent: x.activePercent ?? null,
    disabledActive: x.disabledActive ?? null,
    orphanActive: x.orphanActive ?? null,
    onlineFetchedAt: x.onlineFetchedAt || null,
    stale: toBool(x.stale),
    staleAgeMs: x.staleAgeMs ?? null,
    staleLabel: x.staleLabel || null,
    fetchedAt: x.fetchedAt || null,
    presenceEvents: (Array.isArray(x.presenceEvents) ? x.presenceEvents : []).map(e => ({
      id: e.id, type: e.type, label: 'Pelanggan', at: e.at,
      ...(e.count !== undefined ? { count: e.count } : {})
    }))
  };
}
function publicTopPanels(tp) {
  if (!tp || typeof tp !== 'object') return null;
  // Panel nama/secret/seller hanya staf/LAN TV; publik hanya
  // ketersediaan + jumlah baris, tanpa identitas.
  return {
    available: toBool(tp.available),
    day: tp.day || null,
    fetchedAt: tp.fetchedAt || null,
    tracked: tp.tracked ?? null,
    topBandwidth: [],
    longestOffline: [],
    frequentOffline: [],
    topSellers: null,
    counts: {
      topBandwidth: Array.isArray(tp.topBandwidth) ? tp.topBandwidth.length : 0,
      longestOffline: Array.isArray(tp.longestOffline) ? tp.longestOffline.length : 0,
      frequentOffline: Array.isArray(tp.frequentOffline) ? tp.frequentOffline.length : 0,
      topSellers: Array.isArray(tp.topSellers) ? tp.topSellers.length : 0
    }
  };
}
function toPublicNocData(payload) {
  const d = payload && typeof payload === 'object' ? payload : {};
  const r = d.router || {};
  const clients = d.clients || {};
  const billing = clients.billing || {};
  const acs = d.acs || {};
  const traffic = d.traffic || {};
  const role = (x) => x ? { id: x.id, name: x.name || null, role: x.role || null, source: x.source || null } : null;
  return {
    ok: toBool(d.ok),
    success: (d.success === undefined || toBool(d.success)) && toBool(d.ok),
    offline: toBool(d.offline),
    cached: toBool(d.cached),
    stale: toBool(d.stale),
    ageMs: d.ageMs ?? null,
    health: d.health && d.health.status
      ? { status: d.health.status, degraded: toBool(d.health.degraded),
          // Alasan bisa memuat nama port/router/pelanggan: publik
          // hanya jumlah alasan, bukan isinya.
          reasons: [],
          reasonCount: Array.isArray(d.health.reasons) ? d.health.reasons.length : 0,
          timestamp: d.health.timestamp || d.timestamp || null,
          ageMs: d.health.ageMs ?? null }
      : (() => { const h = nocHealth(d); return { ...h, reasons: [],
          reasonCount: Array.isArray(h.reasons) ? h.reasons.length : 0 }; })(),
    // Alert publik hanya kode/jumlah: tanpa nama port/pelanggan.
    alerts: (Array.isArray(d.alerts) ? d.alerts : []).map(a => ({
      id: a.id || a.type, type: a.type, severity: a.severity,
      count: a.count ?? null, stale: toBool(a.stale)
    })),
    publicView: true,
    warning: d.warning ? 'Sebagian data jaringan belum terbaca.' : null,
    snapshot: null,
    timestamp: d.timestamp || Date.now(),
    routers: d.routers ? { pppoe: role(d.routers.pppoe), voucher: role(d.routers.voucher) } : { pppoe: null, voucher: null },
    hardware: {
      pppoe: publicHardware(d.hardware && d.hardware.pppoe),
      voucher: publicHardware(d.hardware && d.hardware.voucher)
    },
    router: publicHardware(r),
    traffic: {
      wanInterface: traffic.wanInterface || null,
      wanRxBps: traffic.wanRxBps ?? 0, wanTxBps: traffic.wanTxBps ?? 0,
      wanRxMbps: traffic.wanRxMbps ?? 0, wanTxMbps: traffic.wanTxMbps ?? 0,
      totalRxBps: traffic.totalRxBps ?? 0, totalTxBps: traffic.totalTxBps ?? 0,
      totalRxMbps: traffic.totalRxMbps ?? 0, totalTxMbps: traffic.totalTxMbps ?? 0,
      wan: publicTrafficShape(traffic.wan),
      wanPppoe: publicTrafficShape(traffic.wanPppoe || traffic.wan),
      wanVoucher: publicTrafficShape(traffic.wanVoucher),
      historyPppoe: Array.isArray(traffic.historyPppoe) ? traffic.historyPppoe : [],
      historyVoucher: Array.isArray(traffic.historyVoucher) ? traffic.historyVoucher : [],
      pppoe: publicTrafficShape(traffic.pppoe),
      hotspot: publicTrafficShape(traffic.hotspot),
      voucher: publicTrafficShape(traffic.voucher),
      combined: publicCombinedTraffic(traffic.combined),
      sampledAt: traffic.sampledAt ??
        (traffic.combined && traffic.combined.sampledAt) ?? null,
      stats: publicTrafficStats(traffic.stats),
      total: publicTrafficShape(traffic.total),
      history: Array.isArray(traffic.history) ? traffic.history : []
    },
    interfaces: publicInterfaces(d.interfaces),
    interfacesRouter: d.interfacesRouter
      ? { id: d.interfacesRouter.id, name: d.interfacesRouter.name || null, role: d.interfacesRouter.role || null }
      : { id: r.id ?? null, name: r.name || null, role: r.role || null },
    pppoeInterfaces: publicInterfaces(d.pppoeInterfaces),
    voucherInterfaces: publicInterfaces(d.voucherInterfaces),
    clients: {
      pppoe: publicClientAggregate(clients.pppoe),
      hotspot: publicClientAggregate(clients.hotspot),
      voucher: publicClientAggregate(clients.voucher || clients.hotspot),
      billing: { total: billing.total ?? null, active: billing.active ?? null, suspended: billing.suspended ?? null, ditangguhkan: billing.ditangguhkan ?? null, inactive: billing.inactive ?? null, isolatedOnline: billing.isolatedOnline ?? null, deferredOnline: billing.deferredOnline ?? null, inactiveOnline: billing.inactiveOnline ?? null, available: billing.available !== false },
      apVoucher: apVoucherService.publicSummary(clients.apVoucher),
      categories: {
        billingCustomers: { total: billing.total ?? null, active: billing.active ?? null, suspended: billing.suspended ?? null, ditangguhkan: billing.ditangguhkan ?? null, inactive: billing.inactive ?? null, isolatedOnline: billing.isolatedOnline ?? null, deferredOnline: billing.deferredOnline ?? null, inactiveOnline: billing.inactiveOnline ?? null, available: billing.available !== false },
        apVoucher: apVoucherService.publicSummary(clients.apVoucher),
        voucherUsersOnline: clients.hotspot ? clients.hotspot.activeUsers : null,
        voucherOnlineFetchedAt: clients.hotspot
          ? (clients.hotspot.onlineFetchedAt || null) : null,
        voucherStock: clients.voucherSource && clients.voucherSource.stock ? {
          available: !!clients.voucherSource.stock.available,
          partial: toBool(clients.voucherSource.stockPartial),
          partialLabel: clients.voucherSource.stockPartialLabel || null,
          total: clients.voucherSource.stock.total ?? null,
          availableStock: clients.voucherSource.stock.availableStock ?? null,
          used: clients.voucherSource.stock.used ?? null,
          onlineUsers: clients.voucherSource.stock.onlineUsers ?? null,
          disabled: clients.voucherSource.stock.disabled ?? null
        } : (clients.voucherSource ? {
          available: false, partial: true,
          partialLabel: clients.voucherSource.stockPartialLabel || null,
          total: null, availableStock: null, used: null,
          onlineUsers: null, disabled: null
        } : null),
        pppoeSecrets: clients.pppoe ? {
          total: clients.pppoe.total, enabled: clients.pppoe.enabled,
          online: clients.pppoe.active, offline: clients.pppoe.offline,
          disabled: clients.pppoe.disabled,
          disabledActive: clients.pppoe.disabledActive ?? null,
          orphanActive: clients.pppoe.orphanActive ?? null,
          activeUsers: clients.pppoe.activeUsers ?? null
        } : null
      }
    },
    acs: {
      total: acs.total ?? null, online: acs.online ?? null,
      onlineViaPppoe: acs.onlineViaPppoe ?? null,
      critical: acs.critical ?? null, staleCritical: acs.staleCritical ?? null,
      weak: acs.weak ?? acs.rxWeak ?? null, rxWeak: acs.rxWeak ?? acs.weak ?? null,
      staleWeak: acs.staleWeak ?? null,
      losCount: acs.losCount ?? null, losFresh: acs.losFresh ?? null,
      losStale: acs.losStale ?? null,
      redamanOk: toBool(acs.redamanOk), opticalOk: toBool(acs.opticalOk),
      rxKnown: acs.rxKnown ?? null, rxUnknown: acs.rxUnknown ?? null,
      worstRx: publicOntAlerts(acs.worstRx),
      worstRxFresh: publicOntAlerts(acs.worstRxFresh),
      worstRxStale: publicOntAlerts(acs.worstRxStale),
      weakRx: publicOntAlerts(acs.weakRx),
      longestOffline: publicOntAlerts(acs.longestOffline),
      worstRxTotal: acs.worstRxTotal ?? null,
      worstRxFreshTotal: acs.worstRxFreshTotal ?? null,
      worstRxStaleTotal: acs.worstRxStaleTotal ?? null,
      weakRxTotal: acs.weakRxTotal ?? null,
      longestOfflineTotal: acs.longestOfflineTotal ?? null,
      ontOfflineEvents: (Array.isArray(acs.ontOfflineEvents) ? acs.ontOfflineEvents : []).map(e => ({
        id: e.id, type: e.type, label: 'ONT', speechLabel: 'satu ONT',
        count: e.count || 1, offlineMs: e.offlineMs ?? null, at: e.at
      })),
      stale: toBool(acs.stale),
      onlinePercent: acs.onlinePercent ?? null,
      configured: acs.configured === undefined || toBool(acs.configured), available: acs.available === undefined || toBool(acs.available), // Audit46 #5
      partial: toBool(acs.partial), pending: toBool(acs.pending),
      servers: [], lastUpdated: acs.lastUpdated || null, lastSuccessAt: acs.lastSuccessAt || null,
      ageMs: acs.ageMs ?? (acs.lastSuccessAt ? Math.max(0, Date.now() - acs.lastSuccessAt) : null)
    },
    oltPon: d.oltPon ? {
      available: toBool(d.oltPon.available), pending: toBool(d.oltPon.pending),
      configured: d.oltPon.configured === undefined || toBool(d.oltPon.configured), stale: toBool(d.oltPon.stale),
      partial: toBool(d.oltPon.partial),
      total: d.oltPon.total ?? null, online: d.oltPon.online ?? null,
      offline: d.oltPon.offline ?? null,
      pons: (Array.isArray(d.oltPon.pons) ? d.oltPon.pons : []).map(r => ({
        oltName: r.oltName || 'OLT', ponPort: r.ponPort, ponType: r.ponType || null,
        onuCount: r.onuCount, online: r.online, offline: r.offline,
        capacity: r.capacity ?? null, freePorts: r.freePorts ?? null,
        usedPercent: r.usedPercent ?? null, full: toBool(r.full), nearFull: toBool(r.nearFull)
      })),
      unmatchedOnuCount: d.oltPon.unmatchedOnuCount ?? null,
      ponOnuCount: d.oltPon.ponOnuCount ?? null,
      fetchedAt: d.oltPon.fetchedAt || null, ageMs: d.oltPon.ageMs ?? null,
      refreshError: d.oltPon.refreshError ? 'Data OLT belum terbaca.' : null,
      lastRefreshFailedAt: d.oltPon.lastRefreshFailedAt || null,
      error: d.oltPon.error ? 'Data OLT belum terbaca.' : null
    } : null,
    // Absensi (nama/jam) hanya staf/LAN TV; publik internet hanya
    // jumlah kejadian tanpa identitas.
    attendanceEvents: [],
    attendanceEventCount: Array.isArray(d.attendanceEvents) ? d.attendanceEvents.length : 0,
    operations: d.operations ? {
      openTickets: d.operations.openTickets ?? null,
      staleTickets24h: d.operations.staleTickets24h ?? null,
      lastBackup: d.operations.lastBackup || { modifiedAt: null, ageHours: null }
    } : null,
    topPanels: publicTopPanels(d.topPanels),
    security: d.security ? { blockedCount: d.security.blockedCount ?? null, available: d.security.available !== false } : { blockedCount: null, available: false },
    server: { nodeVersion: null, hostUptime: null, hostMemPercent: null, hostMemoryUsedMb: null, hostMemoryTotalMb: null, loadAvg: [] }
  };
}

async function getMikrotikInterfaceSetup() {
  let settings = {};
  try { settings = getSettings() || {}; } catch (_) {}
  const routers = getNocRouters();
  const roles = resolveRouterRoles(routers, settings, getRoleRouterId('pppoe'), getRouterUsageHints());
  const wanted = [
    roles.pppoe ? { role: 'pppoe', entry: roles.pppoe, label: 'MikroTik PPPoE' } : null,
    roles.voucher ? { role: 'voucher', entry: roles.voucher, label: 'MikroTik Voucher' } : null
  ].filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const item of wanted) {
    if (seen.has(String(item.entry.id))) continue;
    seen.add(String(item.entry.id));
    const bundle = await fetchRouterBundle(item.entry.id, INTERFACE_EVIDENCE_NEEDS);
    const ifaces = bundleInterfaces(bundle, Date.now(), settings);
    out.push({
      role: item.role,
      label: item.label,
      routerId: item.entry.id,
      routerName: item.entry.name || item.label,
      connected: toBool(bundle && bundle.connected),
      error: bundle && bundle.connected ? null : 'MikroTik belum terhubung',
      uplink: ifaces.wanName,
      uplinkManual: Boolean(ifaces.formatted.find(i => i.manualRole === 'uplink')),
      detectedUplink: ifaces.detectedWanName || null,
      uplinkEvidence: ifaces.evidence || null,
      recommendedUplink: (ifaces.formatted.find(i => i.recommendedUplink) || {}).name || null,
      candidateUplink: (ifaces.formatted.find(i => i.candidateUplink) || {}).name || null,
      interfaces: ifaces.formatted.filter(i => !i.isDynamic).map(i => ({
        name: i.name, type: i.type, comment: i.comment || '',
        running: i.running, disabled: i.disabled,
        status: i.status, statusLabel: i.statusLabel, alarm: i.alarm,
        rxSpeedBps: i.rxSpeedBps, txSpeedBps: i.txSpeedBps, rateKnown: i.rateKnown,
        bytesIn: i.bytesIn, bytesOut: i.bytesOut,
        manualRole: i.manualRole, effectiveRole: i.effectiveRole, roleLabel: i.roleLabel,
        recommendedRole: i.recommendedRole, recommendedUplink: i.recommendedUplink,
        candidateUplink: i.candidateUplink,
        recommendationReason: i.recommendationReason,
        bridgePort: i.bridgePort || null, vlanParent: i.vlanParent || null, vlanId: i.vlanId || null,
        parentInterface: i.parentInterface || null,
        alarmRoot: i.alarmRoot || null, alarmSuppressedBy: i.alarmSuppressedBy || null,
        needsMonitorPrompt: i.needsMonitorPrompt,
        activeUnused: toBool(i.activeUnused), isLogical: toBool(i.isLogical),
        logicalUnusedIgnored: toBool(i.logicalUnusedIgnored),
        trafficMeasured: toBool(i.trafficMeasured),
        activeUnusedReason: i.activeUnusedReason || null
      }))
    });
  }
  return {
    routers: out,
    capacity: trafficCapacityFromSettings(settings),
    note: 'Penandaan hanya di aplikasi Billing, tidak mengubah port MikroTik.'
  };
}

async function setMikrotikInterfaceRole(routerId, interfaceName, role) {
  const setup = await getMikrotikInterfaceSetup();
  const router = setup.routers.find(r => String(r.routerId) === String(routerId));
  if (!router) throw new Error('Router MikroTik PPPoE/Voucher tidak dikenal.');
  if (!router.connected) throw new Error('MikroTik belum terhubung, pilihan belum disimpan.');
  const iface = router.interfaces.find(i => i.name === String(interfaceName || '').trim());
  if (!iface) throw new Error('Interface tidak ditemukan di MikroTik tersebut.');
  let settings = {};
  try { settings = getSettings() || {}; } catch (_) {}
  const roles = interfaceRoles.setRole(settings, router.routerId, iface.name, role);
  if (typeof settingsManager.saveSettings !== 'function') {
    throw new Error('Penyimpanan pengaturan belum tersedia.');
  }
  const ok = settingsManager.saveSettings({ mikrotik_interface_roles: roles });
  if (!ok) throw new Error('Gagal menyimpan pilihan interface.');
  cachedByRouter.clear();
  return getMikrotikInterfaceSetup();
}

async function setMikrotikInterfaceRoles(routerId, assignments) {
  const list = Array.isArray(assignments) ? assignments : [];
  if (!list.length || list.length > 200) throw new Error('Pilihan port tidak valid.');
  const setup = await getMikrotikInterfaceSetup();
  const router = setup.routers.find(r => String(r.routerId) === String(routerId));
  if (!router) throw new Error('Router MikroTik PPPoE/Voucher tidak dikenal.');
  if (!router.connected) throw new Error('MikroTik belum terhubung, pilihan belum disimpan.');
  let settings = {};
  try { settings = getSettings() || {}; } catch (_) {}
  // Validasi semua dulu, simpan sekali: bulk tidak setengah jadi.
  const prepared = list.map(a => {
    const name = String(a && (a.interfaceName || a.name) || '').trim();
    const iface = router.interfaces.find(i => i.name === name);
    if (!iface) throw new Error('Interface tidak ditemukan di MikroTik tersebut: ' + name);
    // Jalur massal hanya untuk port mati. Penandaan satu per satu tetap
    // boleh untuk port aktif atas keputusan Imam, tetapi bulk tidak boleh
    // menyapu port aktif/rekomendasi rute menjadi Port Kosong.
    if (String(a.role || '').trim().toLowerCase() === 'unused' &&
        (iface.running || iface.recommendedUplink || iface.candidateUplink)) {
      throw new Error('Port ' + iface.name + ' sedang aktif/terbukti dipakai, tidak ditandai kosong secara massal. Tandai satu per satu di Pengaturan bila memang disengaja.');
    }
    return { name: iface.name, role: a.role };
  });
  let roles = interfaceRoles.rolesFromSettings(settings);
  for (const a of prepared) {
    roles = interfaceRoles.setRole({ mikrotik_interface_roles: roles }, router.routerId, a.name, a.role);
  }
  if (typeof settingsManager.saveSettings !== 'function') throw new Error('Penyimpanan pengaturan belum tersedia.');
  const ok = settingsManager.saveSettings({ mikrotik_interface_roles: roles });
  if (!ok) throw new Error('Gagal menyimpan pilihan interface.');
  cachedByRouter.clear();
  return getMikrotikInterfaceSetup();
}

module.exports = {
  getNocRouters,
  getNocData,
  // Sampel counter WAN live 1 detik untuk SSE speedometer/kartu
  // gabungan. WAJIB diekspor: route SSE memanggilnya langsung;
  // dulu hanya ada di _internals sehingga SSE selalu error dan
  // mengirim combined:null tiap detik (speedometer --).
  getLiveTrafficSample,
  toPublicNocData,
  isLanTvRequest,
  // Statistik ACS dari sumber terkonfigurasi yang sama dengan NOC
  // (dipakai briefing WA; jangan hitung acs_devices lokal basi).
  getAcsStatsFresh: fetchMultiServerAcsStats,
  getAcsStatsCached: getAggregatedAcsStats,
  // Statistik ACS cache yang sudah diperkaya identitas ONT (Dashboard):
  // label offline = nama pelanggan/AP/secret atau "Belum cocok akun PPPoE",
  // sama dengan NOC, bukan serial/N/A/kosong.
  getAcsStatsCachedEnriched: async () => {
    const stats = await getAggregatedAcsStats();
    const input = ontIdentityInput();
    // Angka Dashboard = angka NOC: online termasuk ONT ber-inform
    // basi yang sesi PPPoE-nya aktif (cache bundle NOC, <=2 menit).
    return applyPppoeOnlineToAcs(
      enrichAcsOntIdentities(stats, input), freshActivePppoeNames());
  },
  // ACS cache-saja ter-enrich (tick warmer snapshot): tidak memicu
  // fetch ACS saat idle; belum pernah terbaca = fetch sekali.
  getAcsStatsCachedOnlyEnriched: async () => {
    if (lastAcsFetchTime === 0 ||
        (!cachedAcsStats.lastSuccessAt && !(cachedAcsStats.total > 0))) {
      const stats = await fetchMultiServerAcsStats();
      return applyPppoeOnlineToAcs(
        enrichAcsOntIdentities(withAcsAge(stats), ontIdentityInput()),
        freshActivePppoeNames());
    }
    return applyPppoeOnlineToAcs(
      enrichAcsOntIdentities(withAcsAge(cachedAcsStats),
        ontIdentityInput()),
      freshActivePppoeNames());
  },
  // ACS segar ter-enrich untuk Refresh manual / penonton aktif:
  // fetch-nya satu promise bersama (acsFetchPromise), enrich sama
  // persis jalur cache agar angka tidak beda definisi.
  getAcsStatsFreshEnriched: async () => {
    const stats = await fetchMultiServerAcsStats();
    const input = ontIdentityInput();
    return applyPppoeOnlineToAcs(
      enrichAcsOntIdentities(withAcsAge(stats), input),
      freshActivePppoeNames());
  },
  enrichOntAlerts,
  // Snapshot NOC terakhir dari cache saja (tanpa probe baru): dipakai
  // status publik agar pengunjung tidak memicu beban MikroTik/ACS dan
  // umur datanya eksplisit. null bila belum pernah ada snapshot.
  getCachedNocSnapshot: () => {
    let best = null;
    for (const entry of cachedByRouter.values()) {
      if (entry && entry.payload && (!best || entry.time > best.time)) best = entry;
    }
    if (!best) return null;
    const ageMs = Math.max(0,
      Date.now() - (best.payload.timestamp || best.time));
    return {
      payload: withPayloadAge(best.payload),
      cachedAt: best.time,
      ageMs,
      stale: ageMs > MIKROTIK_PRESENCE_MAX_AGE_MS,
      staleLabel: 'data terakhir ' + fmtDataAgeLabel(ageMs) +
        ' lalu' + (ageMs > MIKROTIK_PRESENCE_MAX_AGE_MS
          ? ' (basi)' : '')
    };
  },
  getMikrotikInterfaceSetup,
  setMikrotikInterfaceRole,
  setMikrotikInterfaceRoles,
  getRoleRouterId,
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
    counterRate,
    observeWanCounter,
    pppoeTraffic,
    hotspotTraffic,
    tallyOntDevices,
    mergeOntDevice,
    dedupeOntDevices,
    ontInformMs,
    bundleInterfaces,
    settle,
    shapeRouterHardware,
    combinedTraffic,
    wanShapeFromCombined,
    recordCombinedTraffic,
    trafficStatsStore,
    publicCombinedTraffic,
    publicTrafficStats,
    publicHardware,
    toPublicNocData,
    publicInterfaces,
    presenceTracker,
    feedPresenceTracker,
    topPanelsTracker,
    feedTopPanels,
    topSellerSales,
    operationsSummary, getRouterUsageHints, // Audit44 #3
    getLiveTrafficSample,
    ontOfflineTracker,
    enrichAcsOntIdentities,
    applyPppoeOnlineToAcs,
    rememberActivePppoeNames,
    freshActivePppoeNames,
    enrichOntAlerts,
    withAcsAge,
    nocHealth,
    dispatchOntOfflineEvents,
    recentAttendanceEvents,
    roleRouterWarningLabel,
    fmtIdPercentText,
    shapePonHealth,
    buildNocAlerts,
    alertWarningMessages,
    opticalOk,
    hasRoleKeyword,
    withOltPonAge,
    refreshOltPonHealth,
    staleMenuResult,
    isStaleMenuResult,
    withPayloadAge,
    customerPresenceShape,
    fmtDataAgeLabel,
    MIKROTIK_PRESENCE_MAX_AGE_MS,
    getOltPonHealth,
    _setOltPonCacheForTest: (cache) => { oltPonCache = cache; },
    _getOltPonCacheForTest: () => oltPonCache,
    interfaceDownDebounceState
  }
};
