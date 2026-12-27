'use strict';
/**
 * Privasi peta teknisi (audit 15): ALLOWLIST field operasional.
 * Nominal uang, NIK/KK/DOB, password/token/secret AP, dan field
 * asing tidak pernah masuk payload teknisi. Total OPERASIONAL
 * (totalCustomers/totalOnline/secretTotal hitungan) dipertahankan;
 * total UANG dibuang. Secret dibersihkan dari SEMUA label string,
 * case-insensitive, dari semua sumber yang terlihat.
 */
const CUSTOMER_FIELDS = [
  'id', 'name', 'phone', 'address', 'area', 'status',
  'pppoe_username', 'pppoe_remote_address', 'static_ip',
  'lat', 'lng', 'latitude', 'longitude',
  'odp_id', 'odp_name', 'package_name', 'genieacs_tag',
  'rx_power', 'rxPower', 'onu_distance_m', 'cable_path',
  'pppoeOnline', 'pppoeStatusAt', 'is_online', 'online'
];
function safeTechMapCustomer(c) {
  const out = {};
  for (const f of CUSTOMER_FIELDS) if (c && c[f] !== undefined) {
    out[f] = typeof c[f] === 'string' ? scrubMacText(c[f]) : c[f];
  }
  return out;
}
function safeTechMapCustomers(rows) { return (rows || []).map(safeTechMapCustomer); }

function opaqueApKey(item, index) {
  const pid = Number(item && item.profileId);
  return Number.isSafeInteger(pid) && pid > 0 ? `ap-${pid}` : `ap-${index + 1}`;
}
function secretValuesOf(item) {
  if (!item || typeof item !== 'object') return [];
  return [item.secretName, item.secret_name, item.secret]
    .map(v => String(v || '').trim()).filter(Boolean);
}
function safeApDisplayName(item, index) {
  const secrets = secretValuesOf(item);
  const candidates = [item && item.locationName, item && item.displayName,
    item && item.displayLabel, item && item.label, item && item.name];
  for (const cand of candidates) {
    const name = String(cand || '').trim();
    if (!name) continue;
    if (secrets.some(s => name.toLowerCase().includes(s.toLowerCase()))) continue;
    // Audit46 #3: nama AP yang memuat MAC (format apa pun)
    // tidak tampil ke teknisi; MAC-nya disamarkan, nama
    // lokasinya tetap terbaca.
    return scrubMacText(name).slice(0, 160);
  }
  return `AP Voucher ${index + 1}`;
}

// Total operasional dipertahankan; total uang dibuang.
const OPERATIONAL_TOTAL = /^(total_?(customers|online|offline|users|secrets|aps|routers|onus|ports|count)|secret_?total|pppoe_?secrets|secrets|total_?count)$/i;
const MONEY_KEY = /(sales|revenue|omzet|amount|price|harga|nominal|unpaid|paid|income|expense|balance|saldo|fee|profit|keuntungan|komisi|commission|tunggakan|discount|diskon|pengeluaran|pemasukan|grand_?total|total_?(amount|sales|revenue|omzet|price|harga|paid|income|expense|balance))$/i;
// Semua label rahasia: accessToken, apSecret, wifiKey, credential,
// kataSandi, secretName, refreshToken, dst (tanpa underscore pun).
const SENSITIVE_KEY = /(password|passwd|kata_?sandi|secret|token|api_?key|private_?key|credential|wifi_?key|voucher_?code|auth_?key)/i;
// Audit42 #2: MAC/callerId tidak pernah tampil ke teknisi,
// varian kunci apa pun (callerId/caller-id/macAddress/dst).
// Audit44 #5: varian kunci MAC lebih luas (clientMac,
// wifi_mac, called-station-id, macAddr, stationMac, dst)
// + nilai MAC di teks bebas semua format (colon/strip/
// titik Cisco/tanpa pemisah/spasi) tidak tampil teknisi.
// Audit46 #3: bssid/hwAddress/physicalAddress/eui64 dan
// kunci bertitik/spasi (mac.address) juga kunci MAC.
const MAC_KEY = /^(caller[-_.\s]?id|active[-_.\s]?caller[-_.\s]?id|called[-_.\s]?station[-_.\s]?id|bssid|eui[-_]?64|hw[-_.\s]?address|hardware[-_.\s]?address|physical[-_.\s]?address|mac([-_.\s]?address(es)?|[-_.\s]?addr)?|(device|onu|ap|client|wifi|station|eth|lan|wan|hotspot|user|customer|modem|router)[-_.\s]?mac|mac[-_.\s]?(device|client|wifi|station|address|addr))$/i;
function isMacKey(k) { return MAC_KEY.test(String(k || '').trim()); }
// Audit45 #3: MAC titik per pasangan (AA.BB.CC...) dan
// underscore (AA_BB_CC.../AABB_CCDD_EEFF) juga tidak
// tampil teknisi, termasuk menempel sesudah label_ .
// Audit46 #3: slash (AA/BB/...), Cisco strip
// (AABB-CCDD-EEFF), dan 0xAABBCCDDEEFF sama disamarkan.
const MAC_TEXT = /(?<![0-9a-f])(?:[0-9a-f]{2}[:\-_.\/ ]){5}[0-9a-f]{2}(?![0-9a-f])|(?<![0-9a-f])(?:[0-9a-f]{4}[._\-]){2}[0-9a-f]{4}(?![0-9a-f])|\b0x[0-9a-f]{12}\b|\b[0-9a-f]{12}\b/gi;
function scrubMacText(value) {
  return String(value ?? '').replace(MAC_TEXT, '••:••:••:••:••:••');
}
function isMoneyKey(k) { return !OPERATIONAL_TOTAL.test(k) && MONEY_KEY.test(k); }
function stripMoneyKeys(value, depth = 0) {
  if (depth > 6) return undefined;
  if (Array.isArray(value)) return value.slice(0, 200).map(v => stripMoneyKeys(v, depth + 1));
  if (typeof value === 'string') return scrubMacText(value).slice(0, 2000); // Audit44 #5
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isMoneyKey(k) || SENSITIVE_KEY.test(k) || isMacKey(k)) continue;
      const val = stripMoneyKeys(v, depth + 1);
      if (val !== undefined) out[k] = val;
    }
    return out;
  }
  return value;
}

// Allowlist field AP operasional (dari classify apVoucherService).
const AP_FIELDS = [
  'profileId', 'cablePath', 'profileName', 'disabled', 'status', 'online',
  'ambiguousSecret', 'hasActiveSession', 'sessionCount', 'address', 'uptime',
  'sellerAgentId', 'sellerName', 'sellerActive', 'latitude',
  'longitude', 'apMode', 'apModeLabel', 'ssidPppoe', 'ssidVoucher',
  'vlanPppoe', 'vlanVoucher', 'odpId', 'odpName', 'odpCapacity', 'odpUsed',
  'odpRemaining', 'odpDistanceMeters', 'configured', 'lastSeenTs',
  'offlineSinceTs', 'offlineDuration', 'offlineMs', 'voucherUsersOnline',
  'voucherUsersNote', 'salesNote', 'outageHistory', 'routerKey', 'routerName'
];
const TRAFFIC_FIELDS = ['interface', 'interfaces', 'sessions', 'downloadBps',
  'uploadBps', 'downloadMbps', 'uploadMbps', 'rateKnown', 'partial', 'scope',
  'scopeNote', 'bytesIn', 'bytesOut'];
function safeTechApItem(item, index = 0) {
  if (!item || typeof item !== 'object') return item;
  const key = opaqueApKey(item, index);
  const displayName = safeApDisplayName(item, index);
  const secrets = secretValuesOf(item);
  const out = {};
  for (const f of AP_FIELDS) {
    if (item[f] === undefined) continue;
    let v = item[f];
    if (typeof v === 'string') {
      v = scrubMacText(v); // Audit44 #5 MAC di label AP
      // Secret tidak boleh menempel di label mana pun.
      for (const s of secrets) {
        v = v.replace(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').trim();
      }
      v = v.slice(0, 500);
    } else if (Array.isArray(v)) {
      v = stripMoneyKeys(v);
    } else if (v && typeof v === 'object') {
      v = stripMoneyKeys(v);
    }
    out[f] = v;
  }
  if (item.traffic && typeof item.traffic === 'object') {
    const t = {};
    for (const f of TRAFFIC_FIELDS) if (item.traffic[f] !== undefined) t[f] = item.traffic[f];
    // Nama interface bisa memuat secret AP: bersihkan.
    for (const f of ['interface']) {
      if (typeof t[f] === 'string') {
        t[f] = scrubMacText(t[f]); // Audit46 #3
        for (const s of secrets) t[f] = t[f].replace(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').trim();
      }
    }
    if (Array.isArray(t.interfaces)) {
      t.interfaces = t.interfaces.map(x => {
        let v = scrubMacText(String(x || '')); // Audit46 #3
        for (const s of secrets) v = v.replace(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').trim();
        return v;
      }).filter(Boolean);
    }
    out.traffic = t;
  } else out.traffic = null;
  out.displayName = displayName;
  out.locationName = displayName;
  out.name = displayName;
  out.label = displayName;
  out.displayLabel = displayName;
  out.secretName = key;
  out.secret_name = key;
  out.secret = key;
  out.sales = null;
  return out;
}
function safeTechApSummary(summary) {
  if (!summary || typeof summary !== 'object') return summary;
  const out = stripMoneyKeys({ ...summary, items: undefined });
  delete out.items;
  out.items = (summary.items || []).map((item, i) => safeTechApItem(item, i));
  return out;
}
/**
 * Presence untuk teknisi (audit 22 #1): onlineUsernames mentah dari
 * NOC berisi SEMUA sesi PPPoE aktif, termasuk nama secret AP
 * voucher yang bukan pelanggan terdaftar. Teknisi hanya boleh
 * menerima status pelanggan terdaftar (username PPPoE pelanggan
 * memang tampil di peta), dan nama AP dibuang eksplisit walau
 * kebetulan sama dengan username pelanggan (ambigu = jangan
 * bocorkan nama AP; status AP sendiri tampil lewat ringkasan AP
 * berkunci buram). available/at dipertahankan agar peta tidak
 * mengarang offline saat presence belum terbaca.
 * registered: baris pelanggan / string username terdaftar.
 * apSummary: ringkasan AP MENTAH (sebelum safeTechApSummary).
 */
function safeTechCustomerPresence(presence, registered, apSummary) {
  if (!presence || typeof presence !== 'object') return null;
  const norm = v => String(v || '').trim().toLowerCase();
  const registeredSet = new Set((registered || [])
    .map(r => norm(typeof r === 'string' ? r : r && r.pppoe_username))
    .filter(Boolean));
  const apSecretSet = new Set();
  const items = apSummary && Array.isArray(apSummary.items)
    ? apSummary.items : [];
  for (const item of items) {
    for (const s of secretValuesOf(item)) apSecretSet.add(norm(s));
  }
  const onlineUsernames = [];
  const seen = new Set();
  for (const raw of (Array.isArray(presence.onlineUsernames)
    ? presence.onlineUsernames : [])) {
    const name = norm(raw);
    if (!name || seen.has(name)) continue;
    if (!registeredSet.has(name) || apSecretSet.has(name)) continue;
    seen.add(name);
    onlineUsernames.push(name);
  }
  return {
    available: Boolean(presence.available),
    at: presence.at || null,
    ageMs: presence.ageMs ?? null,
    stale: Boolean(presence.stale),
    expired: Boolean(presence.expired),
    label: presence.label || null,
    onlineUsernames: presence.expired ? [] : onlineUsernames
  };
}
function safeTechMapSettings(settings) {
  const s = settings || {};
  return {
    company_header: s.company_header || '', company_name: s.company_name || '',
    office_lat: s.office_lat || '', office_lng: s.office_lng || ''
  };
}

/**
 * Daftar secret PPPoE untuk teknisi (audit 23 #2): MikroTik
 * mencampur secret pelanggan + secret AP voucher (secret yang
 * tidak terdaftar sebagai pelanggan = AP) + semua wilayah.
 * Teknisi hanya menerima secret pelanggan terdaftar di wilayah
 * tugasnya; AP/asing/ambigu dibuang:
 * - username tidak terpetakan ke pelanggan = AP/asing, buang;
 * - username sama dengan secret AP terkonfigurasi = ambigu, buang
 *   (sama presence audit 22 #1);
 * - username terpetakan ke pelanggan di luar wilayah (termasuk
 *   campuran dalam+luar wilayah) = buang, gagal tertutup;
 * - duplikat secret hanya beda huruf besar/kecil = ambigu, buang.
 * MAC (callerId) tidak dipakai APK teknisi: dikosongkan. IP hanya
 * IP sesi aktif terbukti; IP statis remote-address pelanggan
 * terputus/belum terbaca tidak dikirim. Comment + id MikroTik
 * juga dikosongkan (edit/hapus khusus Admin).
 * rows: baris hasil map endpoint secrets. customers: baris
 * {pppoe_username, area}. apSecretNames: string/baris secret AP.
 * areaFilter: {isRestricted, areas[]} dari getTechAreaWhere.
 */
function filterTechPppoeSecrets(rows, customers, apSecretNames, areaFilter) {
  const norm = v => String(v || '').trim().toLowerCase();
  // Audit44 #4: wilayah peta hyphen/underscore/spasi ganda
  // sama normalizeAreaName server.
  const normArea = v => String(v || '').trim().toLowerCase()
    .replace(/[\s_\-.\/\\\u2013\u2014]+/g, ' ').trim(); // Audit45 #6 titik/slash/dash=spasi
  const byUsername = new Map();
  for (const c of customers || []) {
    const name = norm(c && c.pppoe_username);
    if (!name) continue;
    if (!byUsername.has(name)) byUsername.set(name, []);
    byUsername.get(name).push(normArea(c && c.area));
  }
  const apSecrets = new Set((apSecretNames || [])
    .map(s => norm(typeof s === 'string' ? s
      : s && (s.secret_name || s.secretName || s.secret)))
    .filter(Boolean));
  const restricted = Boolean(areaFilter && areaFilter.isRestricted);
  const areas = new Set(((areaFilter && areaFilter.areas) || [])
    .map(normArea).filter(Boolean));
  const list = Array.isArray(rows) ? rows : [];
  const nameCounts = new Map();
  for (const row of list) {
    const name = norm(row && row.name);
    if (name) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }
  const out = [];
  for (const row of list) {
    const name = norm(row && row.name);
    if (!name || nameCounts.get(name) !== 1) continue;
    if (apSecrets.has(name)) continue;
    const ownerAreas = byUsername.get(name);
    if (!ownerAreas || !ownerAreas.length) continue;
    if (restricted && !ownerAreas.every(a => a && areas.has(a))) continue;
    const active = row.active === true;
    out.push({
      ...row,
      id: '',
      comment: '',
      callerId: '',
      activeCallerId: '',
      activeIp: active ? String(row.activeIp || '') : '',
      activeUptime: active ? String(row.activeUptime || '-') : '-'
    });
  }
  return out;
}

/**
 * Secret PPPoE yang masih BEBAS untuk pelanggan baru (audit 24
 * #1, datalist web teknisi /tech/api/mikrotik/pppoe-users).
 * Kebalikan filterTechPppoeSecrets (audit 23 #2): di sini yang
 * dicari secret belum terpakai, jadi yang dibuang:
 * - secret AP voucher terkonfigurasi (ap_voucher_profiles);
 * - secret yang sudah terdaftar pelanggan mana pun, wilayah
 *   mana pun (termasuk luar wilayah teknisi dan wilayahnya
 *   sendiri: sudah terpakai, tidak boleh ditawarkan lagi);
 * - duplikat hanya beda huruf besar/kecil = ambigu, buang.
 * Semua pencocokan case-insensitive + trim. Secret bebas tidak
 * punya wilayah (belum terpetakan pelanggan), jadi teknisi
 * terbatas tetap menerimanya untuk pemasangan baru di
 * wilayahnya; yang tidak boleh bocor adalah identitas AP dan
 * pelanggan terdaftar. Keluaran allowlist {name, profile,
 * disabled}: password/id/comment/MAC/IP MikroTik tidak dikirim.
 * customers: baris {pppoe_username} yang relevan router tujuan
 * (pemanggil menentukan lingkup router; router kosong = semua
 * pelanggan, gagal tertutup).
 */
function filterTechAvailablePppoeSecrets(rows, customers, apSecretNames) {
  const norm = v => String(v || '').trim().toLowerCase();
  const registered = new Set((customers || [])
    .map(c => norm(typeof c === 'string' ? c : c && c.pppoe_username))
    .filter(Boolean));
  const apSecrets = new Set((apSecretNames || [])
    .map(s => norm(typeof s === 'string' ? s
      : s && (s.secret_name || s.secretName || s.secret)))
    .filter(Boolean));
  const list = Array.isArray(rows) ? rows : [];
  const nameCounts = new Map();
  for (const row of list) {
    const name = norm(row && row.name);
    if (name) nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }
  const out = [];
  for (const row of list) {
    const name = norm(row && row.name);
    if (!name || nameCounts.get(name) !== 1) continue;
    if (apSecrets.has(name) || registered.has(name)) continue;
    out.push({
      name: String(row.name).trim(),
      profile: String(row.profile || ''),
      disabled: row.disabled === true || row.disabled === 'true'
    });
  }
  return out;
}

/**
 * Saring peta teknisi per wilayah tugas (audit 24 #2).
 * Teknisi tanpa batas wilayah menerima semua apa adanya.
 * Teknisi terbatas hanya menerima:
 * - pelanggan yang areanya termasuk wilayah tugas;
 * - AP yang ODP-nya melayani pelanggan wilayah tugas (AP/ODP
 *   tidak punya kolom area; wilayah diturunkan dari pelanggan
 *   yang dilayani ODP itu), atau AP ber-area eksplisit cocok.
 *   AP tanpa ODP / ODP tanpa pelanggan wilayah tugas dibuang
 *   (gagal tertutup: wilayahnya tidak terbukti);
 * - ODP seperlunya wilayah: ODP pelanggan/AP yang lolos, ODP
 *   ber-area eksplisit cocok, plus rantai induk ODP/ODC-nya
 *   agar garis topologi tidak putus. ODP lain (termasuk ODP
 *   kosong dan ODP khusus wilayah lain) tidak dikirim.
 * customers: SEMUA pelanggan (area + odp_id) untuk menurunkan
 * wilayah ODP. odps: baris ODP (id, parent_type, parent_id,
 * area?). apItems: item ringkasan AP (odpId, area?).
 */
function filterTechMapArea(data, areaFilter) {
  const customers = (data && data.customers) || [];
  const odps = (data && data.odps) || [];
  const apItems = (data && data.apItems) || [];
  if (!areaFilter || !areaFilter.isRestricted) {
    return { customers, odps, apItems };
  }
  // Audit44 #4: sama normalizeAreaName (hyphen=spasi).
  const norm = v => String(v || '').trim().toLowerCase()
    .replace(/[\s_\-.\/\\\u2013\u2014]+/g, ' ').trim(); // Audit45 #6 titik/slash/dash=spasi
  const areas = new Set((areaFilter.areas || []).map(norm).filter(Boolean));
  const inArea = v => areas.has(norm(v));
  const keptCustomers = customers.filter(c => c && inArea(c.area));
  // Wilayah tiap ODP dari seluruh pelanggan yang dilayaninya.
  const odpAreas = new Map();
  for (const c of customers) {
    const odpId = Number(c && (c.odp_id ?? c.odpId));
    if (!Number.isInteger(odpId) || odpId <= 0 || !norm(c && c.area)) continue;
    if (!odpAreas.has(odpId)) odpAreas.set(odpId, new Set());
    odpAreas.get(odpId).add(norm(c.area));
  }
  const odpInArea = odpId => {
    const set = odpAreas.get(Number(odpId));
    return Boolean(set && [...set].some(a => areas.has(a)));
  };
  const keptApItems = apItems.filter(item => item &&
    (inArea(item.area) || odpInArea(item.odpId ?? item.odp_id)));
  const odpById = new Map(odps.map(o => [Number(o && o.id), o]));
  const keptOdpIds = new Set();
  const keepOdp = id => {
    let cur = Number(id);
    const seen = new Set();
    while (Number.isInteger(cur) && cur > 0 && odpById.has(cur) &&
           !seen.has(cur)) {
      seen.add(cur);
      keptOdpIds.add(cur);
      const row = odpById.get(cur);
      const parentType = norm(row.parent_type);
      cur = (parentType === 'odp' || parentType === 'odc')
        ? Number(row.parent_id) : 0;
    }
  };
  for (const c of keptCustomers) keepOdp(c.odp_id ?? c.odpId);
  for (const item of keptApItems) keepOdp(item.odpId ?? item.odp_id);
  for (const o of odps) if (o && inArea(o.area)) keepOdp(o.id);
  return {
    customers: keptCustomers,
    odps: odps.filter(o => o && keptOdpIds.has(Number(o.id))),
    apItems: keptApItems
  };
}

/**
 * ODP yang LANGSUNG melayani wilayah teknisi (audit 25 #1).
 * Berbeda filterTechMapArea (peta: rantai induk ODC ikut agar
 * garis topologi utuh), permukaan pilihan/aksi (form pelanggan,
 * options, nearest, ports, validasi odp_id/update_odp) hanya
 * boleh ODP yang terbukti wilayahnya sendiri:
 * - area eksplisit ODP cocok wilayah tugas, atau
 * - melayani pelanggan wilayah tugas, atau
 * - melayani AP ber-area eksplisit cocok.
 * ODP kosong (belum melayani siapa pun), ODP khusus wilayah
 * lain, dan ODC induk semata DIBUANG untuk teknisi terbatas
 * (gagal tertutup: wilayahnya tidak terbukti). Teknisi tanpa
 * batas wilayah menerima semua apa adanya.
 */
function directTechOdps(odps, customers, areaFilter, apItems) {
  const list = Array.isArray(odps) ? odps : [];
  if (!areaFilter || !areaFilter.isRestricted) return list;
  // Audit44 #4: sama normalizeAreaName (hyphen=spasi).
  const norm = v => String(v || '').trim().toLowerCase()
    .replace(/[\s_\-.\/\\\u2013\u2014]+/g, ' ').trim(); // Audit45 #6 titik/slash/dash=spasi
  const areas = new Set((areaFilter.areas || []).map(norm).filter(Boolean));
  const directIds = new Set();
  for (const c of customers || []) {
    const odpId = Number(c && (c.odp_id ?? c.odpId));
    if (Number.isInteger(odpId) && odpId > 0 && areas.has(norm(c && c.area))) {
      directIds.add(odpId);
    }
  }
  for (const item of apItems || []) {
    const odpId = Number(item && (item.odpId ?? item.odp_id));
    if (Number.isInteger(odpId) && odpId > 0 && areas.has(norm(item && item.area))) {
      directIds.add(odpId);
    }
  }
  return list.filter(o => o &&
    (areas.has(norm(o.area)) || directIds.has(Number(o.id))));
}
function filterTechOdps(odps, customers, areaFilter, apItems) {
  return filterTechMapArea(
    { customers: customers || [], odps: odps || [], apItems: apItems || [] },
    areaFilter).odps;
}
function isTechOdpInArea(odpId, odps, customers, areaFilter, apItems) {
  const id = Number(odpId);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (!areaFilter || !areaFilter.isRestricted) return true;
  return directTechOdps(odps, customers, areaFilter, apItems)
    .some(o => Number(o.id) === id);
}

/**
 * Hitung ulang total ringkasan AP dari item yang lolos saring
 * wilayah (audit 24 #2): total global semua wilayah tidak
 * dikirim ke teknisi terbatas dan angka tampil cocok dengan
 * item yang benar-benar diterima. Hitungan secret/pelanggan
 * global yang tidak bisa diturunkan per wilayah menjadi null
 * (belum terbaca per wilayah), bukan angka semua wilayah.
 */
function recountTechApSummary(summary, items) {
  if (!summary || typeof summary !== 'object') return summary;
  const list = Array.isArray(items) ? items : [];
  const enabled = list.filter(a => a && !a.disabled);
  return {
    ...summary,
    items: list,
    total: list.length,
    unknown: list.filter(a => a && a.status === 'unknown').length,
    enabled: enabled.length,
    online: enabled.filter(a => a.online).length,
    offline: enabled.filter(a => a.status === 'offline').length,
    disabled: list.filter(a => a && a.disabled).length,
    disabledWithSession: list.filter(a => a && a.disabled &&
      a.hasActiveSession).length,
    modes: {
      voucher: list.filter(a => a && a.apMode === 'voucher').length,
      mixed: list.filter(a => a && a.apMode === 'mixed').length,
      pppoe: list.filter(a => a && a.apMode === 'pppoe').length
    },
    configured: list.filter(a => a && a.configured).length,
    unconfigured: list.filter(a => a && !a.configured).length,
    secretTotal: null, secretEnabled: null, secretOnline: null,
    secretOffline: null, secretDisabledOnline: null,
    disabledSecretTotal: null,
    billingSecretTotal: null, billingSecretOnline: null,
    billingSessionOnline: null, billingActiveOnline: null,
    billingIsolatedOnline: null, billingDeferredOnline: null,
    billingInactiveOnline: null, billingNonActiveOnline: null
  };
}

/** Kumpulkan secret dari semua cabang (AP items, daftar modem,
 *  label) lalu bersihkan dari semua string, case-insensitive. */
function collectSecrets(data) {
  const set = new Set();
  const seen = new Set();
  const walk = (v, depth) => {
    if (depth > 6 || !v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return; }
    const isApLike = Boolean(v.apLocation) || v.apMode !== undefined ||
      v.voucherUsersOnline !== undefined || /^AP\b/.test(String(v.displayLabel || v.name || ''));
    if (isApLike || 'secretName' in v || 'secret_name' in v) for (const s of secretValuesOf(v)) set.add(s);
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(data, 0);
  // Urut terpanjang dulu agar secret pendek tidak memotong yang panjang.
  return [...set].sort((a, b) => b.length - a.length);
}
function scrubTechMonitoring(data) {
  if (!data || typeof data !== 'object') return data;
  const apSecrets = collectSecrets(data);
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cleanString = (value) => {
    let out = scrubMacText(value); // Audit44 #5
    for (const secret of apSecrets) {
      out = out.replace(new RegExp(esc(secret), 'gi'), '');
    }
    out = out.replace(/\s*•\s*$/, '').replace(/\s{2,}/g, ' ').trim();
    return out;
  };
  const walk = (value, depth) => {
    if (typeof value === 'string') return cleanString(value).slice(0, 2000);
    if (depth > 6) return undefined;
    if (Array.isArray(value)) return value.slice(0, 500).map(v => walk(v, depth + 1));
    if (value && typeof value === 'object') {
      const label = String(value.displayLabel || value.name || value.label || '');
      const isAp = Boolean(value.apLocation) || value.apMode !== undefined || /^AP\b/.test(label);
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (isMacKey(k)) continue;
        if (SENSITIVE_KEY.test(k) && !OPERATIONAL_TOTAL.test(k)) {
          // Hitungan secret (pppoeSecrets/secrets angka) dipertahankan.
          if ((k === 'pppoeSecrets' || k === 'secrets') && typeof v === 'number') { out[k] = v; continue; }
          if (k === 'secret' && typeof v === 'string' && !isAp &&
              !apSecrets.some(s => s.toLowerCase() === v.trim().toLowerCase())) {
            out[k] = v; continue; // akun PPPoE pelanggan operasional
          }
          continue;
        }
        if (isMoneyKey(k) && k !== 'salesNote') continue;
        // Audit 22 #1 sapu kelas sama: daftar presence tidak boleh
        // membawa nama secret AP (entri dibuang, bukan dikosongkan).
        if (k === 'onlineUsernames' && Array.isArray(v)) {
          out[k] = v.map(x => String(x || '').trim())
            .filter(x => x && !apSecrets.some(
              s => s.toLowerCase() === x.toLowerCase()));
          continue;
        }
        const val = walk(v, depth + 1);
        if (val !== undefined) out[k] = val;
      }
      return out;
    }
    return value;
  };
  const out = walk(data, 0);
  if (data.apVoucher && Array.isArray(data.apVoucher.items)) {
    out.apVoucher = safeTechApSummary(data.apVoucher);
  }
  return out;
}
module.exports = {
  CUSTOMER_FIELDS, AP_FIELDS, safeTechMapCustomer, safeTechMapCustomers,
  opaqueApKey, safeApDisplayName, safeTechApItem, safeTechApSummary,
  safeTechMapSettings, safeTechCustomerPresence, filterTechPppoeSecrets,
  filterTechAvailablePppoeSecrets, filterTechMapArea, recountTechApSummary,
  directTechOdps, filterTechOdps, isTechOdpInArea,
  stripMoneyKeys,
  scrubTechMonitoring, MONEY_KEY, SENSITIVE_KEY, MAC_KEY, isMacKey, scrubMacText
};
