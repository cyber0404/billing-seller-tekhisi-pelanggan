/* Audit42 #15: token uang legacy beda huruf/spasi tetap terhitung sekali. */
'use strict';
/**
 * AP Voucher GobesNet.
 * Aturan Imam: secret PPPoE yang TIDAK diinput di Billing = AP voucheran;
 * yang diinput = pelanggan PPPoE tagihan. Klasifikasi tidak menebak nama.
 * AP tidak pernah dibuatkan tagihan/invoice/isolir/broadcast tagihan.
 */
const db = require('../config/database');
const { logger } = require('../config/logger');

const OFFLINE_ALERT_MS = 15 * 60 * 1000;
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
let tablesReady = false;
// Router yang sudah melewati scan baseline pada proses ini. Scan
// pertama sesudah server start/restart hanya menyelaraskan state:
// AP yang ternyata sudah online tidak diumumkan "pulih" beruntun,
// AP yang masih offline lama tidak diumumkan massal. Perubahan
// sesudah baseline barulah event nyata.
const baselineDoneRouters = new Set();

function ensureTables() {
  if (tablesReady) return true;
  try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ap_voucher_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      router_key TEXT NOT NULL DEFAULT '',
      secret_name TEXT NOT NULL,
      location_name TEXT DEFAULT '',
      seller_agent_id INTEGER REFERENCES agents(id) ON DELETE SET NULL,
      seller_name TEXT DEFAULT '',
      latitude REAL,
      longitude REAL,
      notes TEXT DEFAULT '',
      ap_mode TEXT NOT NULL DEFAULT 'voucher',
      ssid_pppoe TEXT DEFAULT '', ssid_voucher TEXT DEFAULT '',
      vlan_pppoe INTEGER, vlan_voucher INTEGER,
      odp_id INTEGER REFERENCES odps(id) ON DELETE SET NULL,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(router_key, secret_name)
    );
    CREATE TABLE IF NOT EXISTS ap_voucher_dispatch_outbox (
      dedupe_key TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL DEFAULT '{}',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_ts INTEGER NOT NULL DEFAULT 0,
      created_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS ap_voucher_state (
      router_key TEXT NOT NULL DEFAULT '',
      secret_name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'unknown',
      since_ts INTEGER NOT NULL DEFAULT 0,
      last_seen_ts INTEGER NOT NULL DEFAULT 0,
      offline_since_ts INTEGER NOT NULL DEFAULT 0,
      notified_offline_ts INTEGER NOT NULL DEFAULT 0,
      last_alert_ts INTEGER NOT NULL DEFAULT 0,
      updated_ts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(router_key, secret_name)
    );
  `);
  // Migrasi aman database lama: tambah kolom AP campuran bila belum ada.
  const cols = new Set(db.prepare('PRAGMA table_info(ap_voucher_profiles)').all().map(r => r.name));
  const add = {
    ap_mode: "ALTER TABLE ap_voucher_profiles ADD COLUMN ap_mode TEXT NOT NULL DEFAULT 'voucher'",
    ssid_pppoe: "ALTER TABLE ap_voucher_profiles ADD COLUMN ssid_pppoe TEXT DEFAULT ''",
    ssid_voucher: "ALTER TABLE ap_voucher_profiles ADD COLUMN ssid_voucher TEXT DEFAULT ''",
    vlan_pppoe: 'ALTER TABLE ap_voucher_profiles ADD COLUMN vlan_pppoe INTEGER',
    vlan_voucher: 'ALTER TABLE ap_voucher_profiles ADD COLUMN vlan_voucher INTEGER',
    odp_id: 'ALTER TABLE ap_voucher_profiles ADD COLUMN odp_id INTEGER REFERENCES odps(id) ON DELETE SET NULL',
    cable_path: "ALTER TABLE ap_voucher_profiles ADD COLUMN cable_path TEXT DEFAULT ''"
  };
  for (const [col, sql] of Object.entries(add)) if (!cols.has(col)) db.exec(sql);
  tablesReady = true;
  return true;
  } catch (e) {
    try { logger.warn('[APVoucher] tabel belum siap: ' + e.message); } catch (_) {}
    return false;
  }
}
function norm(v) { return String(v || '').trim(); }
function key(v) { return norm(v).toLowerCase(); }
function boolVal(v) {
  if (v === true || v === 1) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}
function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const AP_MODES = {
  voucher: 'Voucher saja', mixed: 'Campuran PPPoE+Voucher', pppoe: 'PPPoE saja'
};
// Preset GobesNet dari Imam. Hanya mengisi kolom kosong AP campuran;
// SSID PPPoE sengaja kosong karena bebas sesuai keinginan konsumen.
const AP_MIXED_PRESET = Object.freeze({
  ssidPppoe: '', vlanPppoe: 100,
  ssidVoucher: 'gobes.net.wifi.id', vlanVoucher: 200
});
function apMode(v) {
  const m = key(v);
  return AP_MODES[m] ? m : 'voucher';
}
// Audit43 #11: VLAN ketat 1-4094 integer; boolean/array/
// '200.5'/9999/'200abc' bukan VLAN (dulu Number(true)=1 dan
// finiteOrNull menerima pecahan/di luar rentang untuk peta).
function strictVlan(v) {
  if (typeof v === 'number') {
    return Number.isInteger(v) && v >= 1 && v <= 4094 ? v : null;
  }
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return n >= 1 && n <= 4094 ? n : null;
  }
  return null;
}
function vlanOrNull(v, label) {
  if (v === null || v === undefined ||
      (typeof v === 'string' && v.trim() === '')) return null;
  const n = strictVlan(v);
  if (n === null) throw new Error(`${label} harus angka 1-4094.`);
  return n;
}
function ssidOrEmpty(v, label) {
  const out = norm(v);
  if (out.length > 32) throw new Error(`${label} maksimal 32 karakter.`);
  return out;
}
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m} menit`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} jam ${m % 60} menit`;
  return `${Math.floor(h / 24)} hari ${h % 24} jam`;
}
function billingCustomers() {
  try {
    return db.prepare(`SELECT id, name, status, pppoe_username FROM customers
      WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username) <> ''`).all();
  } catch (_) { return []; }
}
function profiles(routerKey) {
  ensureTables();
  try {
    return db.prepare(`SELECT p.*, a.name AS agent_name, a.phone AS agent_phone, o.name AS odp_name, o.lat AS odp_lat, o.lng AS odp_lng,
        a.is_active AS agent_active
      FROM ap_voucher_profiles p LEFT JOIN agents a ON a.id = p.seller_agent_id LEFT JOIN odps o ON o.id=p.odp_id
      WHERE p.router_key = ?`).all(String(routerKey ?? ''));
  } catch (_) { return []; }
}
function compareName(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'id-ID',
    { numeric: true, sensitivity: 'base' });
}
function sellers(opts = {}) {
  try {
    // Seller aktif dulu, lalu urutan nama wajar (bukan biner SQLite:
    // "Seller 2" sebelum "Seller 10", kapital tidak memisah urutan).
    // Audit 13 #37: teknisi menerima seller TANPA phone/username.
    const includePhone = opts.includePhone !== false;
    return db.prepare(`SELECT id, name, username, phone, is_active FROM agents`).all()
      .sort((a, b) => Number(b.is_active || 0) - Number(a.is_active || 0) ||
        compareName(a.name, b.name) || Number(a.id) - Number(b.id))
      .map(a => includePhone ? a : { id: a.id, name: a.name, is_active: a.is_active });
  } catch (_) { return []; }
}
function salesBySeller() {
  // Relasi penjualan yang benar-benar ada: transaksi voucher seller/agent.
  // Tidak ada relasi transaksi->AP fisik, jadi laporan AP memakai seller
  // yang dipetakan Imam dan wajib diberi label "berdasarkan seller AP".
  const map = new Map();
  try {
    const rows = db.prepare(`SELECT agent_id,
        SUM(CASE WHEN date(datetime(created_at,'+7 hours'))=date(datetime('now','+7 hours')) THEN 1 ELSE 0 END) AS today_count,
        SUM(CASE WHEN date(datetime(created_at,'+7 hours'))=date(datetime('now','+7 hours')) THEN amount_sell ELSE 0 END) AS today_amount,
        SUM(CASE WHEN strftime('%Y-%m',datetime(created_at,'+7 hours'))=strftime('%Y-%m',datetime('now','+7 hours')) THEN 1 ELSE 0 END) AS month_count,
        SUM(CASE WHEN strftime('%Y-%m',datetime(created_at,'+7 hours'))=strftime('%Y-%m',datetime('now','+7 hours')) THEN amount_sell ELSE 0 END) AS month_amount
      FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale' GROUP BY agent_id`).all();
    for (const r of rows) map.set(Number(r.agent_id), {
      todayCount: Number(r.today_count || 0), todayAmount: Number(r.today_amount || 0),
      monthCount: Number(r.month_count || 0), monthAmount: Number(r.month_amount || 0),
      basis: 'seller_ap'
    });
  } catch (_) {}
  return map;
}
function interfaceForSecret(interfaces, secretName) {
  return interfacesForSecret(interfaces, secretName, [])[0] || null;
}

/**
 * Interface sesi milik satu secret AP.
 * Sumber utama adalah kolom `interface` pada baris /ppp/active (sudah
 * diambil NOC): nama interface statis/binding tidak selalu berbentuk
 * <pppoe-secret>, dan menebak dari pola nama saja membuat AP online
 * seperti AP Remote tampil "belum terukur". Pola <pppoe-...>/pppoe-...
 * hanya cadangan, dengan kecocokan persis (termasuk huruf besar/kecil)
 * didahulukan agar secret bernama mirip tidak saling mengambil traffic.
 * Satu secret boleh login bersamaan (only-one=no), jadi semua sesi
 * dikembalikan untuk dijumlah, bukan hanya sesi pertama.
 */
function interfacesForSecret(interfaces, secretName, activeSessions) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  const byExactName = new Map();
  for (const i of list) {
    const name = norm(i && i.name);
    if (name && !byExactName.has(name)) byExactName.set(name, i);
  }
  const picked = [];
  const pickedNames = new Set();
  const add = (iface) => {
    const name = norm(iface && iface.name);
    if (iface && name && !pickedNames.has(name)) {
      pickedNames.add(name);
      picked.push(iface);
    }
  };
  // 1) Nama interface persis dari sesi aktif MikroTik.
  for (const session of activeSessions || []) {
    const ifaceName = norm(session && session.interface);
    if (ifaceName) add(byExactName.get(ifaceName));
  }
  if (picked.length) return picked;
  // 2) Cadangan pola nama sesi PPPoE, persis dulu baru abaikan kapital.
  const wantedExact = norm(secretName);
  const wanted = key(secretName);
  const patternMatches = [];
  for (const i of list) {
    const name = norm(i && i.name);
    const m = name.match(/^<pppoe-(.+)>$/i) || name.match(/^pppoe-(.+)$/i);
    if (m && key(m[1]) === wanted) patternMatches.push({ iface: i, exact: m[1] === wantedExact });
  }
  const exact = patternMatches.filter(x => x.exact);
  // Tanpa kecocokan persis, varian kapital yang ambigu (>1 interface
  // berbeda hanya kapital) tidak dipilih salah satu secara acak.
  const chosen = exact.length ? exact
    : (patternMatches.length === 1 ? patternMatches : []);
  for (const x of chosen) add(x.iface);
  return picked;
}

function distanceMeters(lat1,lng1,lat2,lng2){
  const a=finiteOrNull(lat1),b=finiteOrNull(lng1),c=finiteOrNull(lat2),d=finiteOrNull(lng2);
  if(a===null||b===null||c===null||d===null)return null;
  const rad=x=>x*Math.PI/180, dLat=rad(c-a), dLng=rad(d-b);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(a))*Math.cos(rad(c))*Math.sin(dLng/2)**2;
  return Math.round(6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h)));
}
/** Klasifikasi murni, mudah diuji tanpa jaringan. */
function classify(input = {}) {
  const now = Number(input.now) || Date.now();
  const customers = input.customers || [];
  const billingByUser = new Map();
  for (const c of customers) {
    const u = key(c.pppoe_username || c.pppoeUsername || c.username);
    if (u && !billingByUser.has(u)) billingByUser.set(u, c);
  }
  const activeRows = (input.active || []).filter(r => {
    const svc = key(r.service);
    return svc === 'pppoe' || svc === '';
  });
  const activeByUser = new Map();
  const sessionsByUser = new Map();
  for (const r of activeRows) {
    const u = norm(r.name || r.user);
    if (!u) continue;
    if (!activeByUser.has(key(u))) activeByUser.set(key(u), r);
    // only-one=no: satu secret bisa punya beberapa sesi bersamaan;
    // traffic AP adalah jumlah semua sesinya.
    if (!sessionsByUser.has(key(u))) sessionsByUser.set(key(u), []);
    sessionsByUser.get(key(u)).push(r);
  }
  const profileBySecret = new Map((input.profiles || []).map(p => [key(p.secret_name), p]));
  const odpById = new Map((input.odps || []).map(o => [Number(o.id), o]));
  const stateBySecret = new Map((input.states || []).map(s => [key(s.secret_name), s]));
  const sales = input.salesBySeller || new Map();
  // Pemetaan user voucher per AP hanya bila identitasnya unik dan nyata:
  // VLAN voucher unik + interface/server hotspot menunjuk VLAN itu, atau
  // SSID voucher unik + Called-Station-Id membawa SSID tersebut. VLAN/SSID
  // yang sama di banyak AP sengaja tidak dipetakan agar tidak mengarang.
  const voucherRows = Array.isArray(input.voucherActive) ? input.voucherActive : null;
  // Penyebut keunikan = SEMUA AP voucher dari secret, bukan hanya
  // profil yang sudah disimpan. Audit 2026-12-23: satu AP (IDIL)
  // yang profilnya terisi SSID/VLAN voucher dianggap "unik" karena
  // AP lain belum berprofil, lalu menampung seluruh user hotspot
  // padahal SSID/VLAN yang sama dipakai semua AP. AP tanpa profil/
  // kolom kosong = identitasnya belum diketahui, jadi belum ada
  // bukti per AP dan hasilnya wajib null.
  const voucherApProfiles = [];
  {
    const seenAp = new Set();
    for (const secret of input.secrets || []) {
      const svc = key(secret.service);
      if (!(svc === 'pppoe' || svc === 'any' || svc === '')) continue;
      const name = norm(secret.name);
      if (!name || seenAp.has(key(name)) || billingByUser.has(key(name))) continue;
      seenAp.add(key(name));
      const pr = profileBySecret.get(key(name)) || {};
      if (apMode(pr.ap_mode) !== 'pppoe') voucherApProfiles.push(pr);
    }
  }
  const countBy = (fn) => {
    const m = new Map();
    for (const pr of voucherApProfiles) { const k = fn(pr); if (k) m.set(k, (m.get(k) || 0) + 1); }
    return m;
  };
  const vlanUse = countBy(pr => strictVlan(pr.vlan_voucher) ? String(strictVlan(pr.vlan_voucher)) : '');
  const ssidUse = countBy(pr => key(pr.ssid_voucher));
  const vlanComplete = voucherApProfiles.length > 0 &&
    voucherApProfiles.every(pr => strictVlan(pr.vlan_voucher));
  const ssidComplete = voucherApProfiles.length > 0 &&
    voucherApProfiles.every(pr => key(pr.ssid_voucher));
  const ifaceVlan = new Map();
  for (const i of input.voucherInterfaces || []) {
    const vid = strictVlan(i.vlanId ?? i['vlan-id']) ||
      strictVlan((String(i.name || '').match(/vlan(\d+)/i) || [])[1]);
    if (i.name && vid) ifaceVlan.set(key(i.name), String(vid));
  }
  const serverIface = new Map((input.hotspotServers || [])
    .filter(r => r.name && r.interface).map(r => [key(r.name), key(r.interface)]));
  function voucherUsersFor(profile) {
    if (!voucherRows) return { count: null, note: 'Belum bisa dipetakan per AP dari data hotspot.' };
    const vid = strictVlan(profile.vlan_voucher) ? String(strictVlan(profile.vlan_voucher)) : '';
    const ssid = key(profile.ssid_voucher);
    const uniqueVlan = vid && vlanComplete && vlanUse.get(vid) === 1;
    const uniqueSsid = ssid && ssidComplete && ssidUse.get(ssid) === 1;
    if (!uniqueVlan && !uniqueSsid) {
      return { count: null, note: 'Belum bisa dipetakan per AP: perlu VLAN voucher unik per AP atau Called-Station-Id berisi SSID unik, dan identitas semua AP voucher terisi. VLAN/SSID sama di banyak AP atau profil AP lain belum lengkap tidak dihitung per AP; total user hotspot tampil di kartu atas.' };
    }
    // Identitas harus terlihat pada SEMUA sesi beruser untuk metode
    // yang dipakai: baris yang hanya membawa Called-Station-Id tidak
    // membuktikan pemetaan VLAN (dan sebaliknya). Audit akhir v162:
    // satu baris beridentitas AP lain + baris lain tanpa identitas
    // dulu menghasilkan 0/1 berlabel "dipetakan", padahal sesi tanpa
    // identitas bisa milik AP mana pun. Cakupan parsial = null.
    const rows = [];
    for (const r of voucherRows) {
      const identity = key(r.user || r.name) ||
        key(r['mac-address'] || r.macAddress);
      if (!identity) continue; // baris tanpa user+MAC bukan user hantu
      const rowVlan = strictVlan(r.vlanId ?? r['vlan-id'] ?? r.vlan)
        ? String(strictVlan(r.vlanId ?? r['vlan-id'] ?? r.vlan))
        : ifaceVlan.get(key(r.interface)) ||
          ifaceVlan.get(serverIface.get(key(r.server)) || '') || '';
      const called = norm(r['called-station-id'] || r.calledStationId);
      // SSID dari Called-Station-Id: sesudah MAC 6 oktet
      // (AA:BB:CC:DD:EE:FF:SSID), persis SSID, atau akhiran
      // ":SSID" yang bukan oktet MAC. MAC saja bukan identitas AP.
      let calledSsidValue = '';
      if (ssid && (key(called) === ssid || key(called).endsWith(':' + ssid))) {
        calledSsidValue = ssid;
      }
      const macSsid = calledSsidValue ? null
        : called.match(/^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}[:\-](.+)$/i);
      if (macSsid) calledSsidValue = key(macSsid[1]);
      else if (!calledSsidValue && called &&
          !/^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(called)) {
        const tail = called.includes(':')
          ? called.slice(called.lastIndexOf(':') + 1) : called;
        if (tail && !/^[0-9a-f]{2}$/i.test(tail)) calledSsidValue = key(tail);
        else if (!called.includes(':')) calledSsidValue = key(called);
      }
      rows.push({ identity, rowVlan, calledSsidValue });
    }
    const vlanMapped = Boolean(uniqueVlan && rows.length > 0 &&
      rows.every((r) => r.rowVlan));
    const ssidMapped = Boolean(uniqueSsid && rows.length > 0 &&
      rows.every((r) => r.calledSsidValue));
    if (!vlanMapped && !ssidMapped) {
      return { count: null, note: 'Belum bisa dipetakan per AP: hotspot tidak mengirim identitas ' +
        (uniqueVlan ? 'VLAN' : 'SSID (Called-Station-Id)') +
        ' pada semua sesi aktif, jadi jumlah per AP belum terbaca (bukan 0).' };
    }
    const users = new Set();
    for (const r of rows) {
      // Kapital diabaikan (user sama beda huruf bukan dua user).
      if ((vlanMapped && r.rowVlan === vid) ||
          (ssidMapped && r.calledSsidValue === ssid)) {
        users.add(r.identity);
      }
    }
    return { count: users.size, note: vlanMapped
      ? `User voucher dipetakan dari VLAN voucher unik ${vid}.`
      : 'User voucher dipetakan dari Called-Station-Id SSID unik.' };
  }
  const seen = new Set();
  // Secret yang hanya beda kapital ("AP1" vs "ap1") = ambigu:
  // sesi/profil/state berkunci huruf kecil tidak bisa dibuktikan
  // milik yang mana. Keduanya tampil berlabel ambigu, tidak
  // dihitung online/offline dari tebakan (audit 14).
  const secretKeyCounts = new Map();
  for (const secret of input.secrets || []) {
    const svc0 = key(secret.service);
    if (!(svc0 === 'pppoe' || svc0 === 'any' || svc0 === '')) continue;
    const n0 = norm(secret.name);
    if (n0) secretKeyCounts.set(key(n0), (secretKeyCounts.get(key(n0)) || 0) + 1);
  }
  const ambiguousSecretKeys = new Set(
    [...secretKeyCounts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  const aps = [];
  let billingSecretOnline = 0, billingSecretTotal = 0, disabledTotal = 0;
  let secretOnline = 0, secretDisabledOnline = 0;

  for (const secret of input.secrets || []) {
    const svc = key(secret.service);
    if (!(svc === 'pppoe' || svc === 'any' || svc === '')) continue;
    const name = norm(secret.name);
    if (!name) continue;
    const ambiguousSecret = ambiguousSecretKeys.has(key(name));
    if (!ambiguousSecret && seen.has(key(name))) continue;
    if (seen.has(name)) continue; // duplikat persis sama
    seen.add(key(name)); seen.add(name);
    const disabled = boolVal(secret.disabled);
    if (disabled) disabledTotal++;
    if (ambiguousSecret) {
      // Tetap tampil satu baris per secret persis, status ambigu.
      aps.push({
        profileId: null, cablePath: '', secretName: name,
        displayName: (/^ap(?:[\s_-]|$)/i.test(name) ? name : 'AP ' + name),
        profileName: norm(secret.profile) || null, comment: null,
        disabled, status: 'unknown', online: false, ambiguousSecret: true,
        hasActiveSession: false, sessionCount: 0, address: null,
        uptime: null, callerId: null, locationName: null,
        sellerAgentId: null, sellerName: null, sellerActive: null,
        latitude: null, longitude: null, notes: null,
        apMode: 'voucher', apModeLabel: AP_MODES.voucher,
        ssidPppoe: null, ssidVoucher: null, vlanPppoe: null,
        vlanVoucher: null, odpId: null, odpName: null,
        odpCapacity: null, odpUsed: null, odpRemaining: null,
        odpDistanceMeters: null, configured: false,
        lastSeenTs: null, offlineSinceTs: null, offlineDuration: null,
        offlineMs: null, voucherUsersOnline: null,
        voucherUsersNote: 'Secret AP duplikat hanya beda huruf besar/kecil: identitas ambigu, periksa nama secret di MikroTik.',
        traffic: null, sales: null,
        salesNote: 'Secret ambigu, penjualan tidak dipetakan.'
      });
      continue;
    }
    // Penyebut/pembilang secret harus satu definisi dengan AP/pelanggan:
    // secret nonaktif tidak masuk online (sesi lamanya dicatat terpisah),
    // supaya online + offline = enabled dan total = enabled + nonaktif.
    if (activeByUser.has(key(name))) {
      if (disabled) secretDisabledOnline++; else secretOnline++;
    }
    if (billingByUser.has(key(name))) {
      billingSecretTotal++;
      if (!disabled && activeByUser.has(key(name))) billingSecretOnline++;
      continue;
    }
    const active = activeByUser.get(key(name)) || null;
    const profile = profileBySecret.get(key(name)) || {};
    const state = stateBySecret.get(key(name)) || {};
    const sessionIfaces = interfacesForSecret(
      input.interfaces, name, sessionsByUser.get(key(name)) || []);
    const sellerAgentId = profile.seller_agent_id ? Number(profile.seller_agent_id) : null;
    const sale = sellerAgentId ? sales.get(sellerAgentId) : null;
    const status = disabled ? 'disabled' : active ? 'online' : 'offline';
    const offlineSince = status === 'offline'
      ? (Number(state.offline_since_ts) || null) : null;
    const locationName = norm(profile.location_name) || null;
    aps.push({
      profileId: profile.id ? Number(profile.id) : null,
      cablePath: profile.cable_path || '',
      secretName: name,
      // Nama tampilan satu sumber: secret angka telanjang "004"
      // tampil "AP 004"; lokasi terisi tetap nama lokasi.
      displayName: locationName ||
        (/^ap(?:[\s_-]|$)/i.test(name) ? name : 'AP ' + name),
      profileName: norm(secret.profile) || null,
      comment: norm(secret.comment) || null,
      disabled,
      status,
      online: status === 'online',
      // Secret nonaktif tetapi sesinya masih hidup di MikroTik bukan
      // "offline" dan bukan "online" penuh: label wajib menyebut
      // keduanya agar angka AP online tidak meragukan (audit
      // 2026-12-23). sessionCount >1 sah (only-one=no), AP tetap 1.
      hasActiveSession: Boolean(active),
      sessionCount: (sessionsByUser.get(key(name)) || []).length,
      address: active ? (active.address || null) : null,
      uptime: active ? (active.uptime || null) : null,
      callerId: active ? (active['caller-id'] || active.callerId || null) : null,
      locationName,
      sellerAgentId,
      // Badge seller hanya dari seller yang benar-benar terpilih.
      // seller_name lama tanpa seller_agent_id (seller dihapus/
      // dilepas) adalah riwayat, bukan seller sekarang: dropdown
      // menampilkan "Belum dipilih", badge tidak boleh beda.
      sellerName: sellerAgentId
        ? (norm(profile.agent_name || profile.seller_name) || null) : null,
      sellerActive: profile.agent_active === undefined || profile.agent_active === null
        ? null : boolVal(profile.agent_active),
      latitude: finiteOrNull(profile.latitude),
      longitude: finiteOrNull(profile.longitude),
      notes: norm(profile.notes) || null,
      apMode: apMode(profile.ap_mode),
      apModeLabel: AP_MODES[apMode(profile.ap_mode)],
      ssidPppoe: norm(profile.ssid_pppoe) || null,
      ssidVoucher: norm(profile.ssid_voucher) || null,
      vlanPppoe: strictVlan(profile.vlan_pppoe),
      vlanVoucher: strictVlan(profile.vlan_voucher),
      odpId: profile.odp_id ? Number(profile.odp_id) : null,
      odpName: norm(profile.odp_name || (odpById.get(Number(profile.odp_id)) || {}).name) || null,
      odpCapacity: finiteOrNull((odpById.get(Number(profile.odp_id)) || {}).port_capacity),
      odpUsed: finiteOrNull((odpById.get(Number(profile.odp_id)) || {}).used_count),
      odpRemaining: finiteOrNull((odpById.get(Number(profile.odp_id)) || {}).remaining_ports),
      odpDistanceMeters: distanceMeters(profile.latitude, profile.longitude,
        profile.odp_lat ?? (odpById.get(Number(profile.odp_id)) || {}).lat,
        profile.odp_lng ?? (odpById.get(Number(profile.odp_id)) || {}).lng),
      configured: Boolean(norm(profile.location_name) || sellerAgentId ||
        finiteOrNull(profile.latitude) !== null || norm(profile.ssid_pppoe) ||
        norm(profile.ssid_voucher) || strictVlan(profile.vlan_pppoe) !== null ||
        strictVlan(profile.vlan_voucher) !== null || Boolean(profile.odp_id)),
      lastSeenTs: status === 'online' ? now : (Number(state.last_seen_ts) || null),
      offlineSinceTs: offlineSince,
      offlineDuration: offlineSince ? fmtDuration(now - offlineSince) : null,
      offlineMs: offlineSince ? Math.max(0, now - offlineSince) : null,
      // User voucher per AP: hotspot active tidak membawa identitas AP
      // PPPoE, jadi tidak dipetakan/dikarang. Total user voucher ada di
      // ringkasan hotspot MikroTik Voucher.
      ...(() => { const v = voucherUsersFor(profile); return {
        voucherUsersOnline: v.count, voucherUsersNote: v.note }; })(),
      traffic: (() => {
        if (!sessionIfaces.length) {
          // AP online tetapi interface sesinya tidak ketemu: sebut
          // alasannya, jangan tampil seolah traffic memang 0/belum ada.
          return active && !disabled ? {
            interface: null, interfaces: [], sessions: (sessionsByUser.get(key(name)) || []).length,
            downloadBps: null, uploadBps: null,
            downloadMbps: null, uploadMbps: null,
            rateKnown: false, partial: false,
            scope: 'total_jalur_ap',
            scopeNote: 'AP online, tetapi interface sesinya belum ditemukan di daftar interface MikroTik PPPoE, jadi traffic belum bisa diukur.',
            bytesIn: null, bytesOut: null
          } : null;
        }
        const known = sessionIfaces.filter(i => i.rateKnown);
        const allKnown = known.length === sessionIfaces.length;
        // Interface sesi: tx = download ke AP, rx = upload dari AP.
        // Sebagian sesi belum terukur: tampilkan jumlah yang benar-benar
        // terukur berlabel sebagian, bukan "belum terukur" seluruhnya.
        const downloadBps = known.length
          ? known.reduce((sum, i) => sum + Number(i.txSpeedBps || 0), 0) : null;
        const uploadBps = known.length
          ? known.reduce((sum, i) => sum + Number(i.rxSpeedBps || 0), 0) : null;
        const sumBytes = (field) => sessionIfaces.every(i => finiteOrNull(i[field]) !== null)
          ? sessionIfaces.reduce((sum, i) => sum + Number(i[field]), 0) : null;
        return {
          interface: sessionIfaces.map(i => i.name).join(', '),
          interfaces: sessionIfaces.map(i => i.name),
          sessions: sessionIfaces.length,
          downloadBps, uploadBps,
          downloadMbps: downloadBps === null ? null
            : Number((downloadBps / 1e6).toFixed(2)),
          uploadMbps: uploadBps === null ? null
            : Number((uploadBps / 1e6).toFixed(2)),
          rateKnown: allKnown,
          partial: known.length > 0 && !allKnown,
          scope: 'total_jalur_ap',
          scopeNote: allKnown
            ? 'Traffic total jalur AP dari interface sesi secret; tidak dipisah PPPoE dan Voucher.'
            : known.length
              ? 'Traffic baru sebagian sesi AP yang terukur; sesi lain belum terbaca. Total jalur AP, tidak dipisah PPPoE dan Voucher.'
              : 'Interface sesi AP ditemukan, tetapi laju traffic belum terbaca (sampel pertama/sesi baru).',
          bytesIn: sumBytes('bytesIn'), bytesOut: sumBytes('bytesOut')
        };
      })(),
      sales: sale ? { ...sale } : null,
      salesNote: sellerAgentId
        ? 'Penjualan berdasarkan seller yang dipetakan ke AP ini.'
        : 'Pilih seller AP untuk melihat penjualan seller tersebut.'
    });
  }
  aps.sort((a, b) =>
    (a.status === 'offline' ? 0 : a.status === 'online' ? 1 : 2) -
    (b.status === 'offline' ? 0 : b.status === 'online' ? 1 : 2) ||
    compareName(a.locationName || a.secretName, b.locationName || b.secretName) ||
    compareName(a.secretName, b.secretName));
  /* Nama tampilan ganda (lokasi sama di beberapa AP) dibedakan
     dengan akun PPPoE-nya sekali, bukan digabung/dihapus: AP
     berbeda tetap baris berbeda dan bisa dibedakan di peta. */
  {
    const hitungNama = new Map();
    for (const ap of aps) {
      const k = key(ap.displayName);
      hitungNama.set(k, (hitungNama.get(k) || 0) + 1);
    }
    for (const ap of aps) {
      if (hitungNama.get(key(ap.displayName)) > 1 &&
          !key(ap.displayName).includes(key(ap.secretName))) {
        ap.displayName = ap.displayName + ' (' + ap.secretName + ')';
        ap.displayNameDuplicate = true;
      }
    }
  }
  const enabled = aps.filter(a => !a.disabled);
  // Sesi pelanggan per status tagihan (satu bahasa Dashboard/NOC/
  // Peta): isolir = suspended+isolated, ditangguhkan dan nonaktif
  // terpisah. Sesi yang masih hidup walau secret nonaktif tetap
  // dihitung di sini berlabel "sesi masih online", tidak hilang
  // dari angka online dan tidak dicampur ke pelanggan aktif.
  const billingSessionOnline = {
    active: 0, isolated: 0, deferred: 0, inactive: 0, other: 0
  };
  for (const [username, customer] of billingByUser) {
    if (!activeByUser.has(username)) continue;
    const status = key(customer.status);
    if (status === 'active') billingSessionOnline.active++;
    else if (status === 'suspended' || status === 'isolated') {
      billingSessionOnline.isolated++;
    } else if (status === 'ditangguhkan' || status === 'deferred') {
      billingSessionOnline.deferred++;
    } else if (status === 'inactive') billingSessionOnline.inactive++;
    else billingSessionOnline.other++;
  }
  return {
    available: input.available !== false,
    routerKey: input.routerKey ?? null,
    routerName: input.routerName || null,
    total: aps.length,
    unknown: aps.filter(a => a.status === 'unknown').length,
    enabled: enabled.length,
    online: enabled.filter(a => a.online).length,
    offline: enabled.filter(a => a.status === 'offline').length,
    disabled: aps.filter(a => a.disabled).length,
    disabledWithSession: aps.filter(a => a.disabled && a.hasActiveSession).length,
    modes: {
      voucher: aps.filter(a => a.apMode === 'voucher').length,
      mixed: aps.filter(a => a.apMode === 'mixed').length,
      pppoe: aps.filter(a => a.apMode === 'pppoe').length
    },
    configured: aps.filter(a => a.configured).length,
    unconfigured: aps.filter(a => !a.configured).length,
    secretTotal: secretKeyCounts.size +
      [...ambiguousSecretKeys].reduce((a, k) => a + (secretKeyCounts.get(k) - 1), 0),
    secretEnabled: (secretKeyCounts.size +
      [...ambiguousSecretKeys].reduce((a, k) => a + (secretKeyCounts.get(k) - 1), 0)) - disabledTotal,
    secretOnline,
    secretDisabledOnline,
    secretOffline: ((secretKeyCounts.size +
      [...ambiguousSecretKeys].reduce((a, k) => a + (secretKeyCounts.get(k) - 1), 0)) - disabledTotal) - secretOnline,
    billingSecretTotal,
    billingSecretOnline,
    billingSessionOnline,
    billingActiveOnline: billingSessionOnline.active,
    billingIsolatedOnline: billingSessionOnline.isolated,
    billingDeferredOnline: billingSessionOnline.deferred,
    billingInactiveOnline: billingSessionOnline.inactive,
    billingNonActiveOnline: billingSessionOnline.isolated +
      billingSessionOnline.deferred + billingSessionOnline.inactive +
      billingSessionOnline.other,
    disabledSecretTotal: disabledTotal,
    items: aps
  };
}

function stateRows(routerKey) {
  ensureTables();
  try {
    return db.prepare('SELECT * FROM ap_voucher_state WHERE router_key=?')
      .all(String(routerKey ?? ''));
  } catch (_) { return []; }
}

/**
 * Catat presence AP dan buat event offline lama/pulih.
 * Baseline pertama diam. Fetch tidak terverifikasi tidak memanggil ini.
 */
function processPresence(summary, opts = {}) {
  ensureTables();
  // Scan tidak terverifikasi / secret kosong tidak boleh menghapus state.
  if (!summary || summary.available === false || !(Number(summary.secretTotal) > 0)) return [];
  const now = Number(opts.now) || Date.now();
  const routerKey = String(summary.routerKey ?? '');
  const prevRows = stateRows(routerKey);
  // Baseline persisten (audit 14): state yang sudah ada di DB =
  // baseline sudah lewat sebelum restart; bukan baseline baru.
  const isBaselineScan = !baselineDoneRouters.has(routerKey) && prevRows.length === 0;
  baselineDoneRouters.add(routerKey);
  const prevBy = new Map(prevRows.map(r => [key(r.secret_name), r]));
  const events = [];
  const upsert = db.prepare(`INSERT INTO ap_voucher_state
    (router_key,secret_name,state,since_ts,last_seen_ts,offline_since_ts,
     notified_offline_ts,last_alert_ts,updated_ts)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(router_key,secret_name) DO UPDATE SET
      state=excluded.state,since_ts=excluded.since_ts,
      last_seen_ts=excluded.last_seen_ts,offline_since_ts=excluded.offline_since_ts,
      notified_offline_ts=excluded.notified_offline_ts,
      last_alert_ts=excluded.last_alert_ts,updated_ts=excluded.updated_ts`);
  const tx = db.transaction(() => {
    // Secret yang sudah diinput Billing/dihapus bukan AP lagi: state
    // turunannya dibersihkan agar hitungan tabel tidak 77 vs AP 76.
    // Profil lokasi/seller dan data asli tidak disentuh.
    const currentKeys = new Set((summary.items || []).map(ap => key(ap.secretName)));
    const deleteState = db.prepare('DELETE FROM ap_voucher_state WHERE router_key=? AND secret_name=?');
    for (const prev of prevRows) {
      if (!currentKeys.has(key(prev.secret_name))) deleteState.run(routerKey, prev.secret_name);
    }
    for (const ap of summary.items || []) {
      const prev = prevBy.get(key(ap.secretName));
      const status = ap.status;
      if (!prev) {
        upsert.run(routerKey, ap.secretName, status, now,
          status === 'online' ? now : 0,
          status === 'offline' ? now : 0, 0, 0, now);
        continue;
      }
      let offlineSince = Number(prev.offline_since_ts) || 0;
      let notified = Number(prev.notified_offline_ts) || 0;
      let lastAlert = Number(prev.last_alert_ts) || 0;
      let lastSeen = Number(prev.last_seen_ts) || 0;
      if (status === 'online') {
        if (!isBaselineScan && prev.state === 'offline' && notified) {
          events.push({
            type: 'ap_voucher_online', secretName: ap.secretName, routerKey,
            locationName: ap.locationName, sellerName: ap.sellerName,
            offlineSince, duration: offlineSince ? fmtDuration(now - offlineSince) : null,
            dedupeKey: `ap_voucher_online:${opaqueSecretKey(routerKey, ap.secretName, offlineSince)}`
          });
        }
        offlineSince = 0; notified = 0; lastSeen = now;
      } else if (status === 'offline') {
        if (prev.state !== 'offline' || !offlineSince) offlineSince = now;
        const due = now - offlineSince >= OFFLINE_ALERT_MS;
        const cooldownOk = !lastAlert || now - lastAlert >= ALERT_COOLDOWN_MS;
        if (isBaselineScan && due) {
          // Sudah offline lama sebelum restart: state diketahui,
          // bukan kabar baru. Tandai ternotifikasi diam-diam agar
          // scan berikutnya tidak meledak massal; pulih sesudah ini
          // tetap event nyata (satu, diringkas bila massal).
          notified = notified || now; lastAlert = lastAlert || now;
        } else if (due && cooldownOk) {
          events.push({
            type: 'ap_voucher_offline', secretName: ap.secretName, routerKey,
            locationName: ap.locationName, sellerName: ap.sellerName,
            offlineSince, duration: fmtDuration(now - offlineSince),
            dedupeKey: `ap_voucher_offline:${opaqueSecretKey(routerKey, ap.secretName, offlineSince + ':' + Math.floor(now / ALERT_COOLDOWN_MS))}`
          });
          notified = now; lastAlert = now;
        }
      } else if (status === 'unknown') {
        // Ambigu/belum terbaca: timer offline/notified lama
        // dipertahankan, state lama tidak direset (audit 14).
        upsert.run(routerKey, ap.secretName, prev.state || 'unknown',
          Number(prev.since_ts) || now, lastSeen, offlineSince,
          notified, lastAlert, now);
        continue;
      } else {
        offlineSince = 0; notified = 0;
      }
      upsert.run(routerKey, ap.secretName, status,
        prev.state === status ? (Number(prev.since_ts) || now) : now,
        lastSeen, offlineSince, notified, lastAlert, now);
    }
    // Outbox dispatch SATU transaksi dengan state/notified
    // (audit 15): crash sesudah commit tidak menghilangkan event
    // yang sudah ditandai ternotifikasi.
    if (opts.dispatch) enqueueDispatchOutbox(buildDispatchUnits(events), now);
  });
  tx();
  return events;
}

function opaqueSecretKey(routerKey, secretName, extra) {
  return require('crypto').createHash('sha256')
    .update(`${routerKey}|${key(secretName)}|${extra || ''}`)
    .digest('hex').slice(0, 16);
}
/**
 * Dispatch AP dengan outbox persisten (audit 14): event ditulis ke
 * outbox DULU, dihapus hanya sesudah adminNotify terbukti menerima
 * (baru dibuat atau duplikat dedupe yang sama). Gagal kirim tidak
 * menghilangkan event walau presence sudah menandai notified;
 * panggilan berikutnya mengulang outbox yang jatuh tempo.
 * Label aman teknisi: nama secret AP tidak tampil di judul/isi/
 * speech; hanya lokasi (bila ada) atau "AP Voucher", kunci buram
 * hash di payload/dedupe.
 */
function safeApLabel(ev) {
  const loc = norm(ev && ev.locationName);
  const secret = norm(ev && ev.secretName);
  if (!loc) return 'AP Voucher';
  if (secret && loc.toLowerCase().includes(secret.toLowerCase())) return 'AP Voucher';
  return loc.slice(0, 160);
}
function stableApHash(routerKey, secretName) {
  return opaqueSecretKey(routerKey || '', secretName, 'ap-identity');
}
function buildDispatchUnits(events) {
  const units = [];
  const byType = new Map();
  for (const ev of events || []) {
    if (!ev || !ev.type) continue;
    if (!byType.has(ev.type)) byType.set(ev.type, []);
    byType.get(ev.type).push(ev);
  }
  for (const [type, list] of byType) {
    const offline = type === 'ap_voucher_offline';
    if (list.length > 5) {
      const names = list.slice(0, 5).map(safeApLabel).join(', ');
      const hashes = list.map(ev => stableApHash(ev.routerKey, ev.secretName));
      const listKey = require('crypto').createHash('sha256')
        .update(list.map(ev => ev.dedupeKey).sort().join('|'))
        .digest('hex').slice(0, 16);
      units.push({
        dedupeKey: `${type}_mass:${listKey}`,
        type, severity: offline ? 'warning' : 'info',
        title: offline ? `📡 ${list.length} AP Voucher offline` : `🟢 ${list.length} AP Voucher pulih`,
        body: `${list.length} AP voucher ${offline ? 'offline lebih dari 15 menit' : 'online kembali'}, antara lain ${names}. Ini AP voucher, bukan pelanggan tagihan.`,
        speech: offline ? `Peringatan. ${list.length} AP voucher offline.` : `${list.length} AP voucher online kembali.`,
        // Payload HANYA hash buram, tanpa secretName terang.
        payload: { count: list.length, secretKeyHashes: hashes }
      });
      continue;
    }
    for (const ev of list) {
      const label = safeApLabel(ev);
      units.push({
        dedupeKey: `${ev.type}:${opaqueSecretKey(ev.routerKey || '', ev.secretName, ev.dedupeKey)}`,
        type: ev.type,
        severity: offline ? 'warning' : 'info',
        title: offline ? `📡 AP Voucher offline: ${label}` : `🟢 AP Voucher pulih: ${label}`,
        body: offline
          ? `AP voucher ${label} offline ${ev.duration || 'lebih dari 15 menit'}${ev.sellerName ? `. Seller: ${ev.sellerName}` : ''}. Ini AP voucher, bukan pelanggan tagihan.`
          : `AP voucher ${label} online kembali${ev.duration ? ` sesudah offline ${ev.duration}` : ''}.`,
        speech: offline ? `Peringatan. AP voucher ${label} offline.` : `AP voucher ${label} online kembali.`,
        payload: { locationName: label === 'AP Voucher' ? null : label,
          secretKeyHash: stableApHash(ev.routerKey, ev.secretName) }
      });
    }
  }
  return units;
}
function enqueueDispatchOutbox(units, now = Date.now()) {
  const ins = db.prepare(`INSERT OR IGNORE INTO ap_voucher_dispatch_outbox
    (dedupe_key, payload_json, attempts, next_retry_ts, created_ts)
    VALUES (?, ?, 0, 0, ?)`);
  for (const u of units || []) {
    const json = JSON.stringify(u);
    const info = ins.run(u.dedupeKey, json, now);
    if (info.changes === 0) {
      // Dedupe sama isi beda tidak tertelan: perbarui + reset retry.
      const row = db.prepare(
        'SELECT payload_json FROM ap_voucher_dispatch_outbox WHERE dedupe_key = ?').get(u.dedupeKey);
      if (row && row.payload_json !== json) {
        db.prepare(`UPDATE ap_voucher_dispatch_outbox
          SET payload_json = ?, attempts = 0, next_retry_ts = 0 WHERE dedupe_key = ?`)
          .run(json, u.dedupeKey);
      }
    }
  }
}
function dispatchEvents(events, opts = {}) {
  ensureTables();
  const now = Number(opts.now) || Date.now();
  try { enqueueDispatchOutbox(buildDispatchUnits(events), now); }
  catch (e) { logger.warn('[APVoucher] outbox tulis: ' + e.message); }
  let app = 0;
  let pending = [];
  try {
    pending = db.prepare(`SELECT * FROM ap_voucher_dispatch_outbox
      WHERE next_retry_ts <= ? ORDER BY created_ts ASC LIMIT 100`).all(now);
  } catch (_) {}
  for (const row of pending) {
    let unit = null;
    try { unit = JSON.parse(row.payload_json || '{}'); } catch (_) {}
    if (!unit || !unit.dedupeKey) {
      // Karantina, bukan hapus diam-diam: payload dipertahankan
      // untuk diperiksa, tidak dicoba kirim berulang.
      try {
        db.prepare(`UPDATE ap_voucher_dispatch_outbox
          SET attempts = 999, next_retry_ts = ? WHERE dedupe_key = ?`)
          .run(now + 30 * 24 * 3600 * 1000, row.dedupe_key);
      } catch (_) {}
      continue;
    }
    let proven = false;
    try {
      const adminNotify = require('./adminNotifyService');
      const created = adminNotify.notify(unit);
      proven = created === true || created === false;
      if (created) app++;
    } catch (e) {
      logger.warn('[APVoucher] notif aplikasi gagal, outbox dipertahankan: ' + e.message);
    }
    try {
      if (proven) {
        db.prepare(`DELETE FROM ap_voucher_dispatch_outbox
          WHERE dedupe_key = ? AND payload_json = ?`).run(row.dedupe_key, row.payload_json);
      } else {
        const attempts = Number(row.attempts || 0) + 1;
        db.prepare(`UPDATE ap_voucher_dispatch_outbox
          SET attempts = ?, next_retry_ts = ? WHERE dedupe_key = ? AND payload_json = ?`)
          .run(attempts, now + Math.min(attempts, 15) * 60 * 1000, row.dedupe_key, row.payload_json);
      }
    } catch (_) {}
  }
  return { app, whatsappQueued: 0, telegramViaAdminNotify: true };
}

/** Ringkasan dari bundle NOC yang sudah terverifikasi. */
function summarizeFromNoc(input = {}) {
  const routerKey = input.routerKey ?? '';
  const summary = classify({
    ...input,
    customers: input.customers || billingCustomers(),
    profiles: input.profiles || profiles(routerKey),
    states: input.states || stateRows(routerKey),
    salesBySeller: input.salesBySeller || salesBySeller(),
    odps: input.odps || (() => { try { return require('./odpService').getAllOdps(); } catch (_) { return []; } })()
  });
  if (input.available !== false && input.processPresence !== false) {
    try {
      const events = processPresence(summary,
        { now: input.now, dispatch: input.dispatch !== false });
      summary.events = events;
      if (input.dispatch !== false) dispatchEvents([]); // flush outbox
      // Durasi offline sesudah state pertama dicatat.
      const fresh = classify({
        ...input, customers: input.customers || billingCustomers(),
        profiles: input.profiles || profiles(routerKey),
        states: stateRows(routerKey),
        salesBySeller: input.salesBySeller || salesBySeller(),
        odps: input.odps || (() => { try { return require('./odpService').getAllOdps(); } catch (_) { return []; } })()
      });
      fresh.events = events;
      return fresh;
    } catch (e) {
      logger.warn('[APVoucher] presence: ' + e.message);
    }
  }
  return summary;
}

function saveProfile(input = {}) {
  ensureTables();
  const routerKey = String(input.routerKey ?? '');
  const secretName = norm(input.secretName || input.secret_name);
  if (!secretName) throw new Error('Secret AP wajib dipilih.');
  // Profil lama tidak ditimpa oleh field yang tidak dikirim (undefined).
  // Form web selalu mengirim field-nya, jadi pengosongan sengaja tetap berlaku,
  // kecuali preset AP campuran di bawah yang hanya mengisi kolom kosong.
  const existing = db.prepare(`SELECT * FROM ap_voucher_profiles
    WHERE router_key=? AND secret_name=?`).get(routerKey, secretName) || null;
  const pick = (camel, snake, old) =>
    input[camel] !== undefined ? input[camel] :
    input[snake] !== undefined ? input[snake] : old;
  const locationName = norm(pick('locationName', 'location_name', existing?.location_name)).slice(0, 120);
  const sellerRaw = pick('sellerAgentId', 'seller_agent_id', existing?.seller_agent_id);
  const sellerAgentId = sellerRaw ? Number(sellerRaw) : null;
  if (sellerAgentId && (!Number.isInteger(sellerAgentId) || sellerAgentId <= 0)) {
    throw new Error('Seller tidak valid.');
  }
  let sellerName = norm(pick('sellerName', 'seller_name',
    sellerRaw === '' || sellerRaw === null ? '' : existing?.seller_name)).slice(0, 120);
  if (sellerAgentId) {
    const agent = db.prepare('SELECT id,name FROM agents WHERE id=?').get(sellerAgentId);
    if (!agent) throw new Error('Seller tidak ditemukan.');
    sellerName = agent.name;
  }
  const latitude = finiteOrNull(input.latitude !== undefined ? input.latitude : existing?.latitude);
  const longitude = finiteOrNull(input.longitude !== undefined ? input.longitude : existing?.longitude);
  if ((latitude === null) !== (longitude === null)) {
    throw new Error('Latitude dan longitude harus diisi berpasangan.');
  }
  if (latitude !== null && (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180)) {
    throw new Error('Koordinat peta tidak valid.');
  }
  const notes = norm(input.notes !== undefined ? input.notes : existing?.notes).slice(0, 500);
  const odpRaw = pick('odpId', 'odp_id', existing?.odp_id);
  const odpId = odpRaw ? Number(odpRaw) : null;
  if (odpId) {
    let odpRow = null;
    try { odpRow = db.prepare('SELECT id,name,node_kind FROM odps WHERE id=?').get(odpId); }
    catch (_) { odpRow = db.prepare('SELECT id,name FROM odps WHERE id=?').get(odpId); }
    if (!Number.isInteger(odpId) || !odpRow) throw new Error('ODP AP tidak ditemukan.');
    if (odpRow.node_kind === 'odc') throw new Error('“' + odpRow.name + '” adalah ODC. AP harus disambungkan ke ODP.');
  }
  const mode = apMode(pick('apMode', 'ap_mode', existing?.ap_mode));
  const ssidPppoe = ssidOrEmpty(pick('ssidPppoe', 'ssid_pppoe', existing?.ssid_pppoe), 'SSID PPPoE');
  let ssidVoucher = ssidOrEmpty(pick('ssidVoucher', 'ssid_voucher', existing?.ssid_voucher), 'SSID Voucher');
  let vlanPppoe = vlanOrNull(pick('vlanPppoe', 'vlan_pppoe', existing?.vlan_pppoe), 'VLAN PPPoE');
  let vlanVoucher = vlanOrNull(pick('vlanVoucher', 'vlan_voucher', existing?.vlan_voucher), 'VLAN Voucher');
  if (mode === 'mixed') {
    // Preset hanya untuk kolom kosong. Nilai lama/custom tidak ditimpa,
    // dan SSID PPPoE tetap kosong/bebas konsumen.
    if (!ssidVoucher) ssidVoucher = AP_MIXED_PRESET.ssidVoucher;
    if (vlanPppoe === null) vlanPppoe = AP_MIXED_PRESET.vlanPppoe;
    if (vlanVoucher === null) vlanVoucher = AP_MIXED_PRESET.vlanVoucher;
  }
  if (mode === 'mixed' && vlanPppoe !== null && vlanPppoe === vlanVoucher) {
    throw new Error('VLAN PPPoE dan VLAN Voucher AP campuran harus berbeda.');
  }
  db.prepare(`INSERT INTO ap_voucher_profiles
    (router_key,secret_name,location_name,seller_agent_id,seller_name,latitude,longitude,notes,
     ap_mode,ssid_pppoe,ssid_voucher,vlan_pppoe,vlan_voucher,odp_id,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NOW_LOCAL())
    ON CONFLICT(router_key,secret_name) DO UPDATE SET
      location_name=excluded.location_name,seller_agent_id=excluded.seller_agent_id,
      seller_name=excluded.seller_name,latitude=excluded.latitude,
      longitude=excluded.longitude,notes=excluded.notes,ap_mode=excluded.ap_mode,
      ssid_pppoe=excluded.ssid_pppoe,ssid_voucher=excluded.ssid_voucher,
      vlan_pppoe=excluded.vlan_pppoe,vlan_voucher=excluded.vlan_voucher,odp_id=excluded.odp_id,
      updated_at=NOW_LOCAL()`)
    .run(routerKey, secretName, locationName, sellerAgentId, sellerName, latitude, longitude, notes,
      mode, ssidPppoe, ssidVoucher, vlanPppoe, vlanVoucher, odpId);
  return db.prepare(`SELECT p.*,a.name AS agent_name FROM ap_voucher_profiles p
    LEFT JOIN agents a ON a.id=p.seller_agent_id
    WHERE p.router_key=? AND p.secret_name=?`).get(routerKey, secretName);
}

/**
 * Riwayat gangguan AP untuk popup peta: dibaca dari notifikasi
 * admin yang sudah tercatat (offline >15 menit / pulih), bukan
 * pengukuran baru dan tidak mengirim apa pun. AP yang belum pernah
 * tercatat gangguan menjawab daftar kosong, bukan karangan.
 * Kunci hasil = secret_name huruf kecil, maks 5 kejadian/AP.
 */
function outageHistory(limit = 300) {
  const out = {};
  try {
    const rows = db.prepare(`SELECT type, title, body, payload_json, created_ts
      FROM admin_notifications
      WHERE type IN ('ap_voucher_offline','ap_voucher_online')
      ORDER BY created_ts DESC LIMIT ?`).all(Math.min(1000, Math.max(1, Number(limit) || 300)));
    for (const row of rows) {
      let payload = {};
      try { payload = JSON.parse(row.payload_json || '{}') || {}; } catch (_) {}
      const hashes = Array.isArray(payload.secretKeyHashes) && payload.secretKeyHashes.length
        ? payload.secretKeyHashes
        : (payload.secretKeyHash ? [payload.secretKeyHash]
          : (Array.isArray(payload.secretNames) ? payload.secretNames : [payload.secretName])
            .filter(Boolean).map(n => stableApHash('', n)));
      for (const k of [...new Set(hashes)]) {
        if (!k) continue;
        if (!out[k]) out[k] = [];
        if (out[k].length >= 5) continue;
        const at = Number(row.created_ts) || null;
        /* Kejadian sama yang tercatat dobel (notifikasi aplikasi/
           Telegram/WA dari event yang sama, selisih <=2 menit)
           tampil sekali di riwayat, bukan berulang. */
        const dobel = out[k].some((h) => h.type === row.type &&
          at !== null && h.at !== null && Math.abs(h.at - at) <= 120000);
        if (dobel) continue;
        out[k].push({
          type: row.type,
          label: row.type === 'ap_voucher_offline' ? 'Terputus (gangguan)' : 'Terhubung kembali',
          title: row.title || '',
          at
        });
      }
    }
  } catch (_) { /* tabel notifikasi belum ada: riwayat kosong jujur */ }
  return out;
}
function attachOutageHistory(summary) {
  if (!summary || !Array.isArray(summary.items)) return summary;
  const history = outageHistory();
  for (const item of summary.items) {
    /* Gabung riwayat berkunci router + berkunci umum, dedupe
       kejadian sama (jenis + waktu <=2 menit), urut terbaru. */
    const gabung = [
      ...(history[stableApHash(summary.routerKey ?? '', item.secretName)] || []),
      ...(history[stableApHash('', item.secretName)] || [])
    ].sort((a, b) => (b.at || 0) - (a.at || 0));
    const unik = [];
    for (const h of gabung) {
      if (unik.some((x) => x.type === h.type && x.at !== null &&
          h.at !== null && Math.abs(x.at - h.at) <= 120000)) continue;
      unik.push(h);
      if (unik.length >= 5) break;
    }
    item.outageHistory = unik;
  }
  return summary;
}

function publicSummary(summary) {
  if (!summary) return null;
  return {
    available: Boolean(summary.available), total: summary.total ?? null,
    enabled: summary.enabled ?? null, online: summary.online ?? null,
    offline: summary.offline ?? null, disabled: summary.disabled ?? null,
    disabledWithSession: summary.disabledWithSession ?? null,
    stale: Boolean(summary.stale),
    ageMs: summary.ageMs ?? null,
    fetchedAt: summary.fetchedAt ?? summary.snapshotTs ?? null,
    staleLabel: summary.staleLabel || null
  };
}
function stripSales(summary) {
  // Untuk teknisi: bukan hanya penjualan yang dibuang, secret AP dan
  // nama turunan secret juga tidak boleh bocor.
  return require('../utils/techMapPrivacy').safeTechApSummary(summary);
}

module.exports = {
  ensureTables, classify, summarizeFromNoc, processPresence, dispatchEvents,
  saveProfile, sellers, profiles, salesBySeller, publicSummary, stripSales,
  outageHistory, attachOutageHistory,
  OFFLINE_ALERT_MS, ALERT_COOLDOWN_MS, AP_MODES, AP_MIXED_PRESET,
  _internals: { strictVlan, vlanOrNull, interfaceForSecret, interfacesForSecret, fmtDuration, billingCustomers, distanceMeters, buildDispatchUnits, enqueueDispatchOutbox, stableApHash, safeApLabel,
    resetPresenceBaseline: () => baselineDoneRouters.clear() }
};
