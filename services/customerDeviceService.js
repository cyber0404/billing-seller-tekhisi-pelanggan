/**
 * Logika GenieACS yang dipakai portal web dan bot WhatsApp.
 * Updated to support multi-server GenieACS setup.
 */
const crypto = require('crypto');
const axios = require('axios');
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const auditTrail = require('./auditTrailService');
const { logger } = require('../config/logger');
const genieacsApi = require('../config/genieacs');
const mikrotikService = require('./mikrotikService');

// Cache daftar ACS portal (30 dtk hanya untuk hasil utuh) +
// dedupe Poll ONU per modem. Dideklarasikan di atas agar
// requestRefresh bisa membatalkan cache daftar.
let _acsListCache = { at: 0, promise: null, result: null, lastTryAt: 0 };
function invalidateAcsListCache() {
  _acsListCache = { at: 0, promise: null, result: null, lastTryAt: 0 };
}
// Fallback endpoint hanya bila endpoint pertama memang tidak
// ada (404/405). Timeout/jaringan TIDAK dicoba endpoint kedua:
// dulu ACS lambat membayar 8 dtk + 8 dtk lagi tiap refresh.
function acsEndpointMissing(e) {
  const st = e && e.response && e.response.status;
  return st === 404 || st === 405;
}
const _refreshByDevice = new Map();
// Peta sesi PPPoE MikroTik: cache 4 dtk single-flight agar
// refresh dashboard beruntun tidak login semua router lagi.
let _pppoeMapCache = { at: 0, promise: null };
function activePppoeSessionsMapCached() {
  if (_pppoeMapCache.promise &&
      Date.now() - _pppoeMapCache.at < 4000) {
    return _pppoeMapCache.promise;
  }
  const promise = mikrotikService.getActivePppoeSessionsMap()
    .catch(() => new Map());
  _pppoeMapCache = { at: Date.now(), promise };
  return promise;
}

// Semua hasil query dari semua server ACS. Dulu hanya data[0]
// server pertama: tag/PPPoE bersama (mis. @NOC) bisa menunjuk
// record modem lain lebih dulu, modem pemilik sebenarnya di
// hasil berikutnya tidak pernah dinilai kepemilikannya.
async function searchDevicesAcrossServers(query, fullData = true) {
  let servers = [];
  try { servers = genieacsApi.getAllACSServers(); } catch (_) {}
  // Server ACS ditanya SEJAJAR, bukan berurutan: dua sumber
  // lambat tidak lagi menjumlah waktu tunggu portal.
  const perServer = await Promise.all(servers.map(async (server) => {
    const rowsOut = [];
    try {
      const instance = genieacsApi.createAxiosInstance(server);
      const params = { query: JSON.stringify(query) };
      if (!fullData) params.projection = '_id,_tags';
      let rows = null;
      for (const endpoint of ['/devices', '/api/devices']) {
        try {
          const response = await instance.get(endpoint, { params, timeout: 8000 });
          if (Array.isArray(response.data)) { rows = response.data; break; }
        } catch (e) {
          if (!acsEndpointMissing(e)) break;
        }
      }
      for (const device of rows || []) {
        if (!device || typeof device !== 'object') continue;
        device._acs_server_id = server.id;
        device._acs_server_name = server.name;
        rowsOut.push(device);
      }
    } catch (error) {
      logger.debug(`[CustomerDevice] ACS ${server.name} tidak menjawab: ${error.message}`);
    }
    return rowsOut;
  }));
  const found = perServer.flat();
  // Dedupe serial/_id, inform terbaru menang.
  const byKey = new Map(); const noKey = [];
  for (const d of found) {
    const serial = d._deviceId && d._deviceId._SerialNumber;
    const key = String(serial || d._id || '').trim().toLowerCase();
    if (!key) { noKey.push(d); continue; }
    const prev = byKey.get(key);
    if (!prev || (Date.parse(d._lastInform || '') || 0) >=
        (Date.parse(prev._lastInform || '') || 0)) byKey.set(key, d);
  }
  return [...byKey.values(), ...noKey];
}
async function searchDeviceAcrossServers(query, fullData = true) {
  const rows = await searchDevicesAcrossServers(query, fullData);
  return rows[0] || null;
}


// PPPoE Username search keys matching user's template
const PPPOE_USER_KEYS = [
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.1.WANPPPConnection.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.5.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.*.WANPPPConnection.*.Username',
  'Device.PPP.Interface.1.Username',
  'Device.PPP.Interface.2.Username',
  'Device.PPP.Interface.3.Username'
];

async function findDeviceByTag(tag) {
  try {
    const query = { $or: [{ _id: tag }, { _tags: tag }] };
    // Get full data by default
    return await searchDeviceAcrossServers(query, true);
  } catch (e) {
    logger.error(`[CustomerDevice] Error finding device by tag: ${e.message}`);
    return null;
  }
}

async function findDeviceByPppoe(pppoeUser) {
  try {
    const user = String(pppoeUser || '').trim();
    if (!user) return null;
    const keys = [
      'VirtualParameters.pppoeUsername2',
      'VirtualParameters.pppoeUsername',
      'VirtualParameters.pppUsername',
      'VirtualParameters.PPPoEUser',
      ...PPPOE_USER_KEYS
    ];
    const query = { $or: keys.map(k => ({ [k]: user })) };
    // Get full data by default
    return await searchDeviceAcrossServers(query, true);
  } catch (e) {
    logger.error(`[CustomerDevice] Error finding device by PPPoE: ${e.message}`);
    return null;
  }
}

// Kunci query identitas persis satu modem: _id/tag/serial/
// MAC/PPPoE semua jalur. Dipakai resolver + pencarian langsung
// portal agar definisinya satu.
const DEVICE_IDENTITY_QUERY_KEYS = [
  '_id',
  '_tags',
  '_deviceId._SerialNumber',
  'DeviceID.SerialNumber',
  'InternetGatewayDevice.DeviceInfo.SerialNumber',
  'Device.DeviceInfo.SerialNumber',
  'VirtualParameters.MACAddress',
  'VirtualParameters.MacAddress',
  'VirtualParameters.macAddress',
  'VirtualParameters.mac_address',
  'VirtualParameters.WANMAC',
  'VirtualParameters.WanMac',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.MACAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.MACAddress',
  'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress',
  'Device.Ethernet.Interface.1.MACAddress',
  'VirtualParameters.pppoeUsername2',
  'VirtualParameters.pppoeUsername',
  'VirtualParameters.pppUsername',
  'VirtualParameters.PPPoEUser',
  ...PPPOE_USER_KEYS
];

async function fetchFullDevice(deviceId) {
  // Data penuh HANYA _id persis, bukan tag: modem lain bisa
  // bertag sama dengan _id modem ini (atau tag bersama), dan
  // hasil pertama query tag bisa modem orang lain.
  const id = String(deviceId ?? '').trim();
  if (!id) return null;
  try {
    const rows = await searchDevicesAcrossServers({ _id: id }, true);
    return rows.find((d) => String(d && d._id) === id) || null;
  } catch (e) {
    logger.error(`[CustomerDevice] Error fetching full device: ${e.message}`);
    return null;
  }
}

/**
 * P1-4 26 Des 2026: guard kepemilikan modem persis.
 * Token pelanggan bisa berupa nomor WA yang dipakai bersama
 * atau ID numerik; resolver lama mengambil baris pertama
 * (LIMIT 1) dan modem pertama bertag nomor itu, sehingga
 * ganti SSID/password/reboot bisa mengenai modem pelanggan
 * lain senomor. Sekarang: kepemilikan wajib terbukti dari
 * identitas persis (PPPoE/tag/hotspot/serial/MAC utuh, atau
 * nomor WA/ID yang hanya milik satu pelanggan). Ambigu atau
 * terbukti milik orang lain = tolak jujur, jangan tebak.
 * Nomor dinormalisasi 08/628/+62/812 menjadi 628...
 */
function normalizePhoneIdDigits(value) {
  let d = String(value || '').replace(/\D/g, '');
  if (d.startsWith('62')) { /* sudah 628... */ }
  else if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return /^628\d{7,12}$/.test(d) ? d : null;
}
function loadCustomerIdentityRows() {
  try {
    return db.prepare(`SELECT id, phone, pppoe_username, genieacs_tag,
      mac_address, hotspot_username, onu_sn FROM customers`).all();
  } catch (e) {
    if (!/no such column/i.test(String(e && e.message || e))) throw e;
    return db.prepare(`SELECT id, phone, pppoe_username, genieacs_tag,
      mac_address FROM customers`).all();
  }
}
/** Indeks identitas sekali per daftar pelanggan: token ->
 * pemilik. Semantik PERSIS scan lama (exact/MAC/nomor/id),
 * tapi assess 229 modem tidak lagi scan 157 pelanggan per
 * token (CPU sinkron pemblokir event loop tiap refresh). */
const _identityIndexCache = new WeakMap();
function identityIndex(rows) {
  const list = rows || [];
  let idx = _identityIndexCache.get(list);
  if (idx) return idx;
  const { normalizeMacFull } = require('../utils/techAudit32Guard');
  idx = new Map();
  const add = (key, id) => {
    if (!key) return;
    if (!idx.has(key)) idx.set(key, new Set());
    idx.get(key).add(id);
  };
  for (const r of list) {
    const id = Number(r.id);
    const fields = [r.pppoe_username, r.genieacs_tag,
      r.hotspot_username, r.onu_sn];
    for (const v of fields) {
      const t = String(v || '').trim();
      if (t) add('x:' + t.toLowerCase(), id);
      const mac = normalizeMacFull(v);
      if (mac !== null) add('m:' + mac, id);
    }
    const mac = normalizeMacFull(r.mac_address);
    if (mac !== null) add('m:' + mac, id);
    const phone = normalizePhoneIdDigits(r.phone);
    if (phone !== null) add('p:' + phone, id);
    add('i:' + String(r.id), id);
  }
  _identityIndexCache.set(list, idx);
  return idx;
}
/** Semua pelanggan yang identitas persisnya sama dengan token. */
function tokenOwnerIds(token, rows) {
  const clean = String(token ?? '').replace(/[\r\n\t]+/g, '').trim();
  const owners = new Set();
  if (!clean) return owners;
  const { normalizeMacFull } = require('../utils/techAudit32Guard');
  const idx = identityIndex(rows || []);
  const keys = ['x:' + clean.toLowerCase(), 'i:' + clean];
  const mac = normalizeMacFull(clean);
  if (mac !== null) keys.push('m:' + mac);
  const phone = normalizePhoneIdDigits(clean);
  if (phone !== null) keys.push('p:' + phone);
  for (const k of keys) {
    const hit = idx.get(k);
    if (hit) for (const id of hit) owners.add(id);
  }
  return owners;
}
function deviceIdentityTokens(device) {
  if (!device || typeof device !== 'object') return [];
  const guard32 = require('../utils/techAudit32Guard');
  const raw = [
    device._id,
    ...(Array.isArray(device._tags) ? device._tags : []),
    ...guard32.deviceSerialNumbers(device),
    ...guard32.devicePppoeUsernames(device),
    ...guard32.deviceMacAddresses(device),
    extractPppoeUser(device)
  ];
  const seen = new Map();
  for (const v of raw) {
    const t = String(v || '').trim();
    if (t && t !== '-' && t.toLowerCase() !== 'n/a' &&
        !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  }
  return [...seen.values()];
}
/**
 * Nilai kepemilikan perangkat terhadap satu pelanggan:
 * ok hanya bila ada identitas yang HANYA milik pelanggan itu
 * dan tidak ada identitas yang hanya milik pelanggan lain.
 * Tag nomor bersama saja = ambigu; PPPoE unik pelanggan itu
 * tetap membuktikan modemnya walau tag nomornya bersama.
 */
function assessDeviceOwnership(device, expectedCustomerId, rows) {
  const expected = Number(expectedCustomerId);
  const list = rows || loadCustomerIdentityRows();
  let proofOwn = false; let proofOther = false; let sharedOwn = false;
  for (const token of deviceIdentityTokens(device)) {
    const owners = tokenOwnerIds(token, list);
    if (owners.size === 1 && owners.has(expected)) proofOwn = true;
    else if (owners.size > 0 && !owners.has(expected)) proofOther = true;
    else if (owners.size > 1 && owners.has(expected)) sharedOwn = true;
  }
  return {
    ok: proofOwn && !proofOther,
    ambiguous: !proofOwn && sharedOwn && !proofOther,
    mismatch: proofOther,
    unproven: !proofOwn && !sharedOwn && !proofOther
  };
}
function expectedCustomerIdOf(actorOrOptions) {
  if (!actorOrOptions || typeof actorOrOptions !== 'object') return null;
  const raw = actorOrOptions.expectedCustomerId ??
    actorOrOptions.customerId ??
    (actorOrOptions.type === 'customer' ? actorOrOptions.id : null);
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
/**
 * Keputusan sebelum MENULIS ke modem (SSID/password/reboot/
 * refresh/tag). Pemanggil pelanggan wajib memberi
 * expectedCustomerId (actor {type:'customer', id} juga sah).
 * Tanpa pelanggan tertentu (admin/teknisi): token yang sama
 * dipakai >1 pelanggan tetap ditolak ambigu, dan modem yang
 * terbukti milik pelanggan lain dari token tunggal ditolak.
 */
function guardDeviceWrite({ token, device, expectedCustomerId = null,
    action = 'Perintah' } = {}) {
  let rows;
  try { rows = loadCustomerIdentityRows(); }
  catch (_) {
    return { ok: false, ambiguous: false, ownershipRejected: true,
      message: 'Data kepemilikan modem belum terbaca, jadi ' +
        action.toLowerCase() + ' tidak dikirim agar tidak mengenai ' +
        'modem pelanggan lain. Hubungi admin.' };
  }
  const tokenOwners = tokenOwnerIds(token, rows);
  const expected = Number(expectedCustomerId) || null;
  const reject = (kind, message) => ({ ok: false,
    ambiguous: kind === 'ambiguous', ownershipRejected: true,
    reason: kind, message });
  if (expected) {
    if (tokenOwners.size > 0 && !tokenOwners.has(expected)) {
      return reject('mismatch',
        'Identitas modem ini bukan milik akun Anda, jadi ' +
        action.toLowerCase() + ' tidak dikirim agar tidak mengenai ' +
        'modem pelanggan lain. Hubungi admin untuk memeriksa data modem.');
    }
    const verdict = assessDeviceOwnership(device, expected, rows);
    if (verdict.ok) return { ok: true };
    if (verdict.ambiguous) {
      return reject('ambiguous',
        'Nomor/identitas ini dipakai lebih dari satu pelanggan, ' +
        'jadi modem tujuan tidak bisa dipastikan. ' + action +
        ' tidak dikirim agar tidak mengenai modem pelanggan lain; ' +
        'hubungi admin untuk memakai username PPPoE/tag modem yang unik.');
    }
    if (verdict.mismatch) {
      return reject('mismatch',
        'Modem yang ditemukan tidak terbukti milik akun ini, jadi ' +
        action.toLowerCase() + ' tidak dikirim agar tidak mengenai ' +
        'modem pelanggan lain. Hubungi admin untuk memeriksa data modem.');
    }
    return reject('unproven',
      'Kepemilikan modem belum terbukti dari data pelanggan ' +
      '(username PPPoE/tag/serial belum cocok), jadi ' +
      action.toLowerCase() + ' tidak dikirim. Hubungi admin untuk ' +
      'memeriksa data modem.');
  }
  if (tokenOwners.size > 1) {
    return reject('ambiguous',
      'Nomor/identitas ini dipakai lebih dari satu pelanggan, ' +
      'jadi modem tujuan tidak bisa dipastikan. ' + action +
      ' tidak dikirim agar tidak mengenai modem pelanggan lain; ' +
      'pakai username PPPoE/tag modem pelanggan yang dimaksud.');
  }
  if (tokenOwners.size === 1) {
    const onlyOwner = [...tokenOwners][0];
    const verdict = assessDeviceOwnership(device, onlyOwner, rows);
    if (verdict.mismatch) {
      return reject('mismatch',
        'Modem yang ditemukan terbukti milik pelanggan lain dari ' +
        'identitas yang diminta, jadi ' + action.toLowerCase() +
        ' tidak dikirim. Periksa kembali data modem pelanggan.');
    }
  }
  return { ok: true };
}

async function resolveDeviceToken(input, options = {}) {
  const token = String(input ?? '').replace(/[\r\n\t]+/g, '').trim();
  if (!token) return null;
  const expectedId = expectedCustomerIdOf(options);
  let identityRows = null;
  const rowsOnce = () => {
    if (!identityRows) {
      try { identityRows = loadCustomerIdentityRows(); }
      catch (_) { identityRows = []; }
    }
    return identityRows;
  };
  // Mode pelanggan tertentu: modem pertama bertag nomor bersama
  // belum tentu miliknya; simpan sebagai bukti penolakan guard,
  // tetapi tetap cari modem miliknya sendiri lewat identitas
  // uniknya sebelum menyerah.
  let firstFound = null;
  const acceptFound = (device) => {
    if (!device || !device._id) return null;
    if (!expectedId) return device;
    if (assessDeviceOwnership(device, expectedId, rowsOnce()).ok) {
      return device;
    }
    if (!firstFound) firstFound = device;
    return null;
  };
  const acceptAny = (devices) => {
    for (const d of Array.isArray(devices) ? devices : [devices]) {
      const ok = acceptFound(d);
      if (ok) return ok;
    }
    return null;
  };

  // 1. FAST SINGLE COMBINED QUERY: Cek _id, _tags, serial number, dan seluruh parameter PPPoE sekaligus dalam 1 query GenieACS
  const combinedKeys = DEVICE_IDENTITY_QUERY_KEYS;
  try {
    const query = { $or: combinedKeys.map(k => ({ [k]: token })) };
    const direct = await searchDevicesAcrossServers(query, true);
    const accepted = acceptAny(direct);
    if (accepted) return accepted;
  } catch (e) {
    logger.debug(`[resolveDeviceToken] Fast combined query error: ${e.message}`);
  }

  // 2. Fallback: varian prefix tag/nomor (misal 62 vs 08)
  const found = await findDeviceWithTagVariants(token);
  const acceptedVariant = acceptFound(found && found.device);
  if (acceptedVariant) return acceptedVariant;

  // 3. Fallback database billing: HANYA baris yang persis
  // terbukti pemilik token. Token dipakai >1 pelanggan tanpa
  // pelanggan tertentu = ambigu, tidak ada LIMIT 1 tebakan.
  // Dengan pelanggan tertentu, kandidat hanya identitas
  // pelanggan itu sendiri dan kandidat yang ikut dipakai
  // pelanggan lain (mis. nomor bersama) dilewati.
  try {
    const rows = rowsOnce();
    const owners = tokenOwnerIds(token, rows);
    let custRows = [];
    if (expectedId) {
      if (owners.has(expectedId)) {
        custRows = rows.filter((r) => Number(r.id) === expectedId);
      }
    } else if (owners.size === 1) {
      custRows = rows.filter((r) => owners.has(Number(r.id)));
    }
    for (const cust of custRows) {
      const candidates = Array.from(new Set([
        cust.pppoe_username,
        cust.genieacs_tag,
        cust.mac_address,
        cust.onu_sn,
        cust.hotspot_username,
        cust.phone
      ].map(v => String(v || '').trim()).filter(v => v && v !== token)))
        .filter((cand) => {
          const candOwners = tokenOwnerIds(cand, rows);
          return [...candOwners].every((id) => id === Number(cust.id));
        });
      for (const cand of candidates) {
        try {
          const direct = await searchDevicesAcrossServers(
            { $or: combinedKeys.map(k => ({ [k]: cand })) }, true);
          const accepted = acceptAny(direct);
          if (accepted) return accepted;
        } catch (_) {}
        const f = await findDeviceWithTagVariants(cand);
        const acceptedF = acceptFound(f && f.device);
        if (acceptedF) return acceptedF;
      }
    }
  } catch (e) {
    logger.debug(`[resolveDeviceToken] Customer DB fallback error: ${e.message}`);
  }

  // Pelanggan tertentu tetapi modemnya sendiri tidak terbukti:
  // kembalikan modem pertama yang ditemukan agar guard tulis
  // menolak dengan alasan jujur (ambigu/milik orang lain),
  // bukan pesan "tidak ditemukan" yang menyesatkan. Pembaca
  // data pelanggan menyaringnya lagi di getCustomerDeviceData.
  return firstFound;
}

const parameterPaths = {
  serialNumber: [
    'DeviceID.SerialNumber',
    'InternetGatewayDevice.DeviceInfo.SerialNumber',
    'Device.DeviceInfo.SerialNumber'
  ],
  model: [
    'DeviceID.ProductClass',
    'InternetGatewayDevice.DeviceInfo.ModelName',
    'Device.DeviceInfo.ModelName',
    'ModelName'
  ],
  softwareVersion: [
    'InternetGatewayDevice.DeviceInfo.SoftwareVersion',
    'Device.DeviceInfo.SoftwareVersion'
  ],
  ssid: [
    'VirtualParameters.WlanSSID',
    // Slot 5 (5GHz) dan slot lain yang ada ikut dibaca:
    // modem yang SSID-nya hanya di slot 5/2/3 dst. dulu
    // tampil '-' walau ACS terbaca.
    ...[1, 5, 2, 3, 4, 6, 7, 8].map((n) =>
      `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.SSID`),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) =>
      `Device.WiFi.SSID.${n}.SSID`)
  ],
  rxPower: [
    'VirtualParameters.RXPower',
    'VirtualParameters.redaman',
    'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANOAM.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_HW_OpticalSignal.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterfaceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_ZTE_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_ZTE_GponInterfaceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_ZTE_OpticalSignal.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_ZTE_OpticalSignal.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RxPower',
    'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_FH_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CMCC_EponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CMCC_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CT-COM_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.X_CU_WANEPONInterfaceConfig.OpticalTransceiver.RXPower',
    'InternetGatewayDevice.WANDevice.*.X_ZTE_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.*.X_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.*.X_HW_GponInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.*.WANPONInterfaceConfig.RXPower',
    'Device.Optical.Interface.1.OpticalSignalLevel',
    'Device.XPON.Interface.1.Stats.RXPower'
  ],
  pppoeIP: [
    'VirtualParameters.pppoeIP',
    'VirtualParameters.pppIP',
    'VirtualParameters.WanIP',
    'VirtualParameters.IPTR069',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANIPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANIPConnection.1.ExternalIPAddress',
    'Device.PPP.Interface.1.ExternalIPAddress',
    'Device.IP.Interface.1.IPv4Address.1.IPAddress'
  ],
  pppUsername: [
    'VirtualParameters.pppoeUsername2',
    'VirtualParameters.pppoeUsername',
    'VirtualParameters.pppUsername',
    'VirtualParameters.PPPoEUser',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.3.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.2.Username',
    'Device.PPP.Interface.1.Username',
    'Device.PPP.Interface.2.Username',
    'Device.PPP.Interface.3.Username'
  ],
  uptime: [
    'VirtualParameters.getpppuptime',
    'VirtualParameters.uptimeDevice',
    'VirtualParameters.getdeviceuptime',
    'VirtualParameters.uptime',
    'InternetGatewayDevice.DeviceInfo.UpTime',
    'Device.DeviceInfo.UpTime'
  ],
  userConnected: [
    'VirtualParameters.activedevices',
    'VirtualParameters.userconnected',
    'VirtualParameters.getAssociation',
    // Semua slot WLAN/AP: hitungan dipilih SATU sumber per
    // band di countConnectedUsers, daftar ini untuk
    // projection daftar ACS saja.
    ...[1, 5, 2, 3, 4, 6, 7, 8].flatMap((n) => [
      `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.TotalAssociations`,
      `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.AssociatedDeviceNumberOfEntries`,
      `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.Associations`
    ]),
    'InternetGatewayDevice.LANDevice.1.Hosts.HostNumberOfEntries',
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) =>
      `Device.WiFi.AccessPoint.${n}.AssociatedDeviceNumberOfEntries`),
    'Device.Hosts.HostNumberOfEntries'
  ]
};

// PPPoE IP search keys matching user's template
const PPPOE_IP_KEYS = [
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
  'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.1.WANPPPConnection.2.ExternalIPAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.ExternalIPAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.ExternalIPAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.ExternalIPAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.ExternalIPAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.5.WANPPPConnection.1.ExternalIPAddress',
  'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.*.WANPPPConnection.*.ExternalIPAddress',
  'Device.PPP.Interface.1.ExternalIPAddress',
  'Device.IP.Interface.1.IPv4Address.1.IPAddress'
];


function getNestedValue(obj, path) {
  try {
    const parts = path.split('.');
    let current = obj;
    for (const part of parts) {
      if (!current) return null;
      current = current[part];
    }
    if (current && typeof current === 'object') {
      if ('_value' in current) {
        let val = current._value;
        while (val && typeof val === 'object' && '_value' in val) {
          val = val._value;
        }
        return (typeof val === 'object' && val !== null) ? null : val;
      }
      // Node parameter GenieACS tanpa _value (misal {_object:false, _writable:true})
      return null;
    }
    return current;
  } catch (e) {
    return null;
  }
}

function getWildcardMatches(device, path) {
  const parts = path.split('.');
  const results = [];

  function recurse(current, index, currentPathParts) {
    if (current === undefined || current === null) return;
    
    if (index === parts.length) {
      let val = current;
      if (typeof current === 'object' && current !== null) {
        if ('_value' in current) {
          val = current._value;
          while (val && typeof val === 'object' && '_value' in val) {
            val = val._value;
          }
        } else if ('_object' in current || '_writable' in current) {
          val = null;
        }
      }
      if (typeof val === 'object' && val !== null) {
        val = null;
      }
      results.push({
        path: currentPathParts.join('.'),
        value: val
      });
      return;
    }

    const part = parts[index];
    if (part === '*') {
      if (typeof current === 'object') {
        for (const key of Object.keys(current)) {
          if (!key.startsWith('_')) {
            recurse(current[key], index + 1, [...currentPathParts, key]);
          }
        }
      }
    } else {
      if (typeof current === 'object') {
        const targetLower = part.toLowerCase();
        for (const key of Object.keys(current)) {
          if (key.toLowerCase() === targetLower) {
            recurse(current[key], index + 1, [...currentPathParts, key]);
          }
        }
      }
    }
  }

  recurse(device, 0, []);
  return results;
}

function getDeviceParameterValue(device, keys, filterFn) {
  for (const key of keys) {
    const matches = getWildcardMatches(device, key);
    for (const match of matches) {
      let val = match.value;
      if (val === null || val === undefined) continue;
      if (typeof val === 'object') {
        if ('_value' in val) val = val._value;
        else continue;
      }
      if (val === null || val === undefined || typeof val === 'object') continue;

      if (filterFn) {
        if (filterFn(match.path, val, device)) {
          return val;
        }
      } else if (val !== '') {
        return val;
      }
    }
  }
  return '';
}

function extractPppoeIp(d) {
  if (!d) return 'N/A';
  const vpKeys = [
    'VirtualParameters.pppoeIP',
    'VirtualParameters.pppIP',
    'VirtualParameters.WanIP',
    'VirtualParameters.IPTR069',
    'VirtualParameters.pppoe_ip'
  ];
  for (const k of vpKeys) {
    let val = getNestedValue(d, k);
    if (val && typeof val === 'object' && '_value' in val) val = val._value;
    if (typeof val === 'string' && val.trim() && val.trim() !== '-' && val.trim() !== '0.0.0.0' && val.trim() !== 'N/A') {
      return val.trim();
    }
  }

  const rawIp = getDeviceParameterValue(d, PPPOE_IP_KEYS, (matchedPath, value, device) => {
    if (!value || typeof value !== 'string' || value === '0.0.0.0' || value === '-') return false;
    
    if (matchedPath.includes('WANPPPConnection.')) {
      const connectionTypePath = matchedPath.replace('ExternalIPAddress', 'ConnectionType');
      const connTypeMatches = getWildcardMatches(device, connectionTypePath);
      if (connTypeMatches.length > 0 && connTypeMatches[0].value === 'bridge') {
        return false;
      }
    }
    return true;
  });
  
  let ip = rawIp;
  if (ip && typeof ip === 'object' && '_value' in ip) ip = ip._value;
  if (typeof ip === 'string' && ip.trim() && ip.trim() !== '-' && ip.trim() !== '0.0.0.0') {
    return ip.trim();
  }
  if (typeof d._ip === 'string' && d._ip.trim() && d._ip.trim() !== '-' && d._ip.trim() !== '0.0.0.0') {
    return d._ip.trim();
  }
  return 'N/A';
}

function extractPppoeUser(d) {
  if (!d) return 'N/A';
  const vpKeys = [
    'VirtualParameters.pppoeUsername2',
    'VirtualParameters.pppoeUsername',
    'VirtualParameters.pppUsername',
    'VirtualParameters.PPPoEUser',
    'VirtualParameters.pppoe_username',
    'VirtualParameters.username'
  ];
  for (const k of vpKeys) {
    let val = getNestedValue(d, k);
    if (val && typeof val === 'object' && '_value' in val) val = val._value;
    if (typeof val === 'string' && val.trim() && val.trim() !== '-' && val.trim() !== 'N/A') {
      return val.trim();
    }
  }

  const rawUser = getDeviceParameterValue(d, PPPOE_USER_KEYS, (matchedPath, value, device) => {
    if (!value || typeof value !== 'string' || value === '-') return false;
    
    if (matchedPath.includes('WANPPPConnection.')) {
      const connectionTypePath = matchedPath.replace('Username', 'ConnectionType');
      const connTypeMatches = getWildcardMatches(device, connectionTypePath);
      if (connTypeMatches.length > 0 && connTypeMatches[0].value === 'PPPoE_Bridged') {
        return false;
      }
    }
    return true;
  });

  let user = rawUser;
  if (user && typeof user === 'object' && '_value' in user) user = user._value;
  if (typeof user === 'string' && user.trim() && user.trim() !== '-' && user.trim() !== 'undefined' && user.trim() !== 'null') {
    return user.trim();
  }
  return 'N/A';
}

function formatUptime(seconds) {
  if (!seconds || seconds === 'N/A' || seconds === '-') return seconds || 'N/A';
  if (typeof seconds === 'string' && (seconds.includes('d') || seconds.includes(':')) && isNaN(seconds)) {
    return seconds;
  }
  const totalSecs = parseInt(seconds, 10);
  if (isNaN(totalSecs)) return seconds || 'N/A';
  const days = Math.floor(totalSecs / 86400);
  const rem = totalSecs % 86400;
  let hrs = Math.floor(rem / 3600);
  if (hrs < 10) hrs = "0" + hrs;
  const rem2 = rem % 3600;
  let mins = Math.floor(rem2 / 60);
  if (mins < 10) mins = "0" + mins;
  let secs = rem2 % 60;
  if (secs < 10) secs = "0" + secs;
  return days + "d " + hrs + ":" + mins + ":" + secs;
}

function formatDeviceTimestamp(value) {
  if (!value) return '-';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '-';
  return d.toLocaleString('id-ID');
}

function formatRelativeTime(value) {
  if (!value) return '-';
  const ts = new Date(value).getTime();
  if (!Number.isFinite(ts)) return '-';
  const diffMs = Date.now() - ts;
  if (diffMs < 0) return 'baru saja';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return `${sec} detik lalu`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} menit lalu`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} jam lalu`;
  const day = Math.floor(hour / 24);
  return `${day} hari lalu`;
}

function collectRefreshObjects(device) {
  const objects = [];
  const numericKeys = (obj) => Object.keys(obj || {})
    .filter((k) => /^\d+$/.test(k))
    .sort((a, b) => Number(a) - Number(b));
  if (device?.Device) {
    // TR-181: hanya objek yang benar-benar ada di cache ACS
    // (Error 9005), semua AP yang ada bukan hanya 1-2.
    if (device.Device.DeviceInfo) objects.push('Device.DeviceInfo');
    if (device.Device.Hosts?.Host) objects.push('Device.Hosts.Host');
    else if (device.Device.Hosts) objects.push('Device.Hosts');
    for (const n of numericKeys(device.Device.WiFi?.AccessPoint)) {
      const ap = device.Device.WiFi.AccessPoint[n];
      objects.push(ap && ap.AssociatedDevice
        ? `Device.WiFi.AccessPoint.${n}.AssociatedDevice`
        : `Device.WiFi.AccessPoint.${n}`);
    }
  } else if (device?.InternetGatewayDevice) {
    // TR-098: slot WLAN yang ada dipoll walau tabel
    // AssociatedDevice-nya belum di cache (refresh slotnya
    // sendiri membaca SSID/jumlah pengguna), semua slot.
    const igd = device.InternetGatewayDevice;
    if (igd.DeviceInfo) objects.push('InternetGatewayDevice.DeviceInfo');
    const lan = igd.LANDevice?.['1'];
    if (lan?.Hosts?.Host) {
      objects.push('InternetGatewayDevice.LANDevice.1.Hosts.Host');
    } else if (lan?.Hosts) {
      objects.push('InternetGatewayDevice.LANDevice.1.Hosts');
    }
    for (const n of numericKeys(lan?.WLANConfiguration)) {
      const slot = lan.WLANConfiguration[n];
      objects.push(slot && slot.AssociatedDevice
        ? `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.AssociatedDevice`
        : `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}`);
    }
  }
  return Array.from(new Set(objects));
}

function getBuiltinSyncState(deviceId) {
  const empty = {
    syncInProgress: false,
    syncPendingCount: 0,
    syncLastQueueAt: '',
    syncLastQueueLabel: '-',
    syncStatusLabel: 'Idle'
  };
  if (!deviceId) return empty;
  // Bawaan mati: task local lama dibatalkan, bukan "berjalan".
  // Bawaan aktif: yang basi >24 jam kedaluwarsa dulu.
  try {
    const acsSvc = require('./acsServerService');
    if (!acsSvc.isBuiltinAcsEnabled()) {
      acsSvc.cancelPendingBuiltinTasks({ deviceId });
      return empty;
    }
    acsSvc.expireStaleBuiltinTasks({ deviceId });
  } catch (_) {
    if (!genieacsApi.isBuiltinAcsEnabled()) return empty;
  }

  try {
    const pending = db.prepare(
      `SELECT COUNT(*) AS count, MAX(created_at) AS last_queue_at
       FROM acs_tasks
       WHERE device_id = ?
         AND name IN ('refreshObject', 'getParameterValues', 'getParameterNames')
         AND status IN ('pending', 'in_progress')`
    ).get(deviceId);

    const count = Number(pending?.count || 0);
    const lastQueueAt = String(pending?.last_queue_at || '');
    return {
      syncInProgress: count > 0,
      syncPendingCount: count,
      syncLastQueueAt: lastQueueAt,
      syncLastQueueLabel: formatDeviceTimestamp(lastQueueAt),
      syncStatusLabel: count > 0 ? `Sinkronisasi berjalan (${count})` : 'Idle'
    };
  } catch (e) {
    logger.debug(`[CustomerDevice] Failed reading ACS sync state for ${deviceId}: ${e.message}`);
    return empty;
  }
}

const PPPOE_UPTIME_KEYS = [
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Uptime',
  'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.1.WANPPPConnection.2.Uptime',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Uptime',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Uptime',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.Uptime',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.4.WANPPPConnection.1.Uptime',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.5.WANPPPConnection.1.Uptime',
  'InternetGatewayDevice.WANDevice.*.WANConnectionDevice.*.WANPPPConnection.*.Uptime',
  'Device.PPP.Interface.1.UpTime'
];

function extractPppoeUptime(d) {
  let uptimeVal = getDeviceParameterValue(d, PPPOE_UPTIME_KEYS, (matchedPath, value, device) => {
    if (value === undefined || value === null || value === '' || value === '-') return false;
    
    if (matchedPath.toLowerCase().includes('wanpppconnection')) {
      const connTypePath = matchedPath.substring(0, matchedPath.toLowerCase().lastIndexOf('.uptime')) + '.ConnectionType';
      const connTypeMatches = getWildcardMatches(device, connTypePath);
      if (connTypeMatches.length > 0 && connTypeMatches[0].value === 'PPPoE_Bridged') {
        return false;
      }
    }
    return true;
  });

  if (!uptimeVal || uptimeVal === '-') {
    const UPTIME_PATHS = [
      'VirtualParameters.getdeviceuptime',
      'InternetGatewayDevice.DeviceInfo.UpTime',
      'Device.DeviceInfo.UpTime'
    ];
    for (const path of UPTIME_PATHS) {
      const val = getNestedValue(d, path);
      if (val && val !== '-' && val !== '') {
        uptimeVal = val;
        break;
      }
    }
  }

  if (uptimeVal) {
    return formatUptime(uptimeVal);
  }
  return 'N/A';
}

function getParameterWithPaths(device, paths) {
  let values = [];
  for (const p of paths) {
    if (p.includes('*')) {
      const hit = getWildcardMatches(device, p)
        .find((m) => m.value !== null && m.value !== undefined &&
          m.value !== '' && m.value !== 'N/A');
      if (hit) return String(hit.value);
      continue;
    }
    const parts = p.split('.');
    let value = device;
    for (const part of parts) {
      if (value && typeof value === 'object' && part in value) {
        value = value[part];
        if (value && value._value !== undefined) value = value._value;
      } else {
        value = undefined;
        break;
      }
    }
    if (value !== undefined && value !== null && value !== '' && value !== 'N/A') {
      const isIpPath = p.toLowerCase().includes('ipaddress') || p.toLowerCase().includes('pppoeip') || p.toLowerCase().includes('pppip') || p.toLowerCase().includes('pppusername') || p.toLowerCase().includes('pppoeusername');
      if (isIpPath && String(value) === '0.0.0.0') {
        continue;
      }
      const isCountParam = p.includes('TotalAssociations') || 
                           p.includes('AssociatedDeviceNumberOfEntries') || 
                           p.includes('HostNumberOfEntries');
                           
      if (isCountParam) {
        // Ensure we push a number
        const val = (typeof value === 'object' && value._value !== undefined) ? value._value : value;
        values.push(parseInt(val) || 0);
      } else {
        // If it's still an object, try to get _value or stringify it
        if (typeof value === 'object') {
          if (value._value !== undefined) return String(value._value);
          return 'N/A'; // Don't return raw object
        }
        return String(value);
      }
    }
  }
  
  if (values.length > 0) {
    // If it's a count parameter, sum them up (for dual band)
    return values.reduce((a, b) => a + b, 0);
  }
  
  return 'N/A';
}

function expandTagCandidates(input) {
  const t = String(input || '').trim();
  if (!t) return [];
  if (/^\d+$/.test(t)) {
    const d = t.replace(/\D/g, '');
    const set = new Set([d]);
    if (d.startsWith('62') && d.length > 2) set.add('0' + d.slice(2));
    if (d.startsWith('0')) set.add('62' + d.slice(1));
    return [...set];
  }
  return [t];
}

/** Coba beberapa varian tag (62/0 untuk nomor) sampai device ketemu */
async function findDeviceWithTagVariants(input) {
  for (const c of expandTagCandidates(input)) {
    const dev = await findDeviceByTag(c);
    if (dev) return { device: dev, canonicalTag: c };
  }
  return null;
}

/** Nomor dari JID WhatsApp @s.whatsapp.net */
function phoneFromPnJid(jid) {
  if (!jid || typeof jid !== 'string') return null;
  const [user, host] = jid.split('@');
  if (!user || host !== 's.whatsapp.net') return null;
  return user.replace(/\D/g, '') || null;
}


// ── SSID / jumlah pengguna / RX: satu sumber yang benar ─────
// Slot WLAN/AP bisa 1-8; SSID utama dipilih dari slot yang
// menyala (slot 1 didahulukan, lalu 5, lalu slot lain yang
// ada), bukan hanya slot 1. Jumlah pengguna dipilih SATU
// sumber hitungan per band/host: TotalAssociations dan
// AssociatedDeviceNumberOfEntries slot yang sama adalah
// hitungan yang sama, menjumlahkan semuanya menghitung
// pengguna yang sama berkali-kali.
const WLAN_ENABLE_FIELD_NAMES = ['Enable', 'X_HW_Enable',
  'X_ZTE_Enable', 'X_CMCC_Enable', 'X_CT-COM_Enable',
  'X_CU_Enable', 'X_FH_Enable'];
function slotEnableState(slot) {
  if (!slot || typeof slot !== 'object') return null;
  const states = [];
  for (const name of WLAN_ENABLE_FIELD_NAMES) {
    if (!(name in slot)) continue;
    const raw = getNestedValue(slot[name] && typeof slot[name] === 'object'
      ? { v: slot[name] } : { v: { _value: slot[name] } }, 'v');
    if (raw === true || raw === 1 ||
        /^(true|1|yes|ya|on|aktif)$/i.test(String(raw ?? '').trim())) {
      states.push(true);
    } else if (raw === false || raw === 0 ||
        /^(false|0|no|tidak|off|nonaktif)$/i.test(String(raw ?? '').trim())) {
      states.push(false);
    } else states.push(null);
  }
  if (!states.length || states.includes(null)) return null;
  if (states.includes(false) && states.includes(true)) return null;
  return states[0];
}
function cleanSsidValue(value) {
  const v = String(value ?? '').trim();
  return (v && v !== '-' && v.toLowerCase() !== 'n/a') ? v : '';
}
function extractSsid(device) {
  if (!device || typeof device !== 'object') return '';
  const slotOrder = [1, 5, 2, 3, 4, 6, 7, 8];
  const candidates = [];
  const wlan = device.InternetGatewayDevice?.LANDevice?.['1']
    ?.WLANConfiguration || {};
  for (const n of slotOrder) {
    const slot = wlan[String(n)];
    if (!slot) continue;
    const ssid = cleanSsidValue(getNestedValue(slot, 'SSID'));
    if (ssid) candidates.push({ ssid, enable: slotEnableState(slot),
      order: slotOrder.indexOf(n) });
  }
  const tr181 = device.Device?.WiFi?.SSID || {};
  for (const n of slotOrder) {
    const slot = tr181[String(n)];
    if (!slot) continue;
    const ssid = cleanSsidValue(getNestedValue(slot, 'SSID'));
    if (ssid) candidates.push({ ssid, enable: slotEnableState(slot),
      order: 10 + slotOrder.indexOf(n) });
  }
  // Menyala terbukti > tak terbaca > mati; urutan slot utama
  // dipertahankan di dalam kelompok yang sama.
  const rank = (c) => c.enable === true ? 0 : c.enable === null ? 1 : 2;
  candidates.sort((a, b) => rank(a) - rank(b) || a.order - b.order);
  if (candidates.length && rank(candidates[0]) < 2) {
    return candidates[0].ssid;
  }
  const vp = cleanSsidValue(getNestedValue(device,
    'VirtualParameters.WlanSSID'));
  if (vp) return vp;
  return candidates.length ? candidates[0].ssid : '';
}
function parseCountValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value
    : /^\d+$/.test(String(value).trim()) ? Number(String(value).trim())
    : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
}
function countAtPath(device, path) {
  return parseCountValue(getNestedValue(device, path));
}
function countConnectedUsers(device) {
  if (!device || typeof device !== 'object') return null;
  // VirtualParameter total aktif: satu sumber total, bukan
  // ditambah hitungan band/host yang sama.
  let vpZero = false;
  for (const path of ['VirtualParameters.activedevices',
      'VirtualParameters.userconnected',
      'VirtualParameters.getAssociation']) {
    const n = countAtPath(device, path);
    if (n !== null && n > 0) return n;
    if (n === 0) vpZero = true;
  }
  // Per band/slot: satu parameter hitungan per slot
  // (TotalAssociations, lalu AssociatedDeviceNumberOfEntries,
  // lalu Associations), slot mati dilewati.
  const wlan = device.InternetGatewayDevice?.LANDevice?.['1']
    ?.WLANConfiguration || {};
  let wlanSum = 0; let wlanSeen = false;
  for (const key of Object.keys(wlan).filter((k) => /^\d+$/.test(k))) {
    const slot = wlan[key];
    if (!slot || slotEnableState(slot) === false) continue;
    for (const field of ['TotalAssociations',
        'AssociatedDeviceNumberOfEntries', 'Associations']) {
      const n = parseCountValue(getNestedValue(slot, field));
      if (n !== null) { wlanSum += n; wlanSeen = true; break; }
    }
  }
  if (wlanSeen) return wlanSum;
  const aps = device.Device?.WiFi?.AccessPoint || {};
  let apSum = 0; let apSeen = false;
  for (const key of Object.keys(aps).filter((k) => /^\d+$/.test(k))) {
    const ap = aps[key];
    if (!ap || slotEnableState(ap) === false) continue;
    const n = parseCountValue(getNestedValue(ap,
      'AssociatedDeviceNumberOfEntries'));
    if (n !== null) { apSum += n; apSeen = true; }
  }
  if (apSeen) return apSum;
  if (vpZero) return 0;
  // Host adalah sumber total alternatif, bukan tambahan band.
  const hosts = countAtPath(device,
    'InternetGatewayDevice.LANDevice.1.Hosts.HostNumberOfEntries');
  if (hosts !== null) return hosts;
  return countAtPath(device, 'Device.Hosts.HostNumberOfEntries');
}
function dedupeConnectedUsers(users) {
  const { normalizeMacFull } = require('../utils/techAudit32Guard');
  const byKey = new Map();
  for (const u of users || []) {
    const mac = normalizeMacFull(u && u.mac);
    const ip = String((u && u.ip) || '').trim();
    const key = mac ? 'mac:' + mac
      : (ip && ip !== '-') ? 'ip:' + ip
      : 'host:' + String((u && u.hostname) || '') + '|' +
        String((u && u.iface) || '');
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, u); continue; }
    // Gabungkan: status Online dan IP/hostname asli menang,
    // pengguna yang sama dari Hosts + AssociatedDevice
    // tidak tampil/terhitung dua kali.
    byKey.set(key, {
      hostname: prev.hostname && prev.hostname !== '-'
        ? prev.hostname : u.hostname,
      ip: prev.ip && prev.ip !== '-' ? prev.ip : u.ip,
      mac: prev.mac && prev.mac !== '-' ? prev.mac : u.mac,
      iface: prev.iface && prev.iface !== '-' ? prev.iface : u.iface,
      status: (prev.status === 'Online' || u.status === 'Online')
        ? 'Online' : prev.status
    });
  }
  return [...byKey.values()];
}
function normalizeRxPowerValue(value) {
  if (value === null || value === undefined || value === '' ||
      value === '-' || value === 'N/A') return null;
  const raw = parseFloat(value);
  if (Number.isNaN(raw)) return null;
  if (raw === 0 || raw >= 65535) return 'LOS';
  if (raw < 0) {
    // dBm negatif wajar (termasuk -51) adalah dBm langsung;
    // hanya nilai centi-dBm (<-100, mis. -2150) dibagi 100.
    // Dulu -51 menjadi -0,51.
    return (raw >= -100 ? raw : raw / 100).toFixed(2);
  }
  const dbm = 30 + (Math.log10(raw * 1e-7) * 10);
  return (Math.round(dbm * 100) / 100).toFixed(2);
}

function mapDeviceData(device, tag, isPppoeActive = false) {
  if (!device) return null;

  const ssidDisplay = extractSsid(device) || '-';

  const lastInformRaw =
    device?._lastInform ||
    device?.Events?.Inform ||
    device?.InternetGatewayDevice?.DeviceInfo?.['1']?.LastInform?._value ||
    '';
  const lastInform = formatDeviceTimestamp(lastInformRaw);
  const lastSyncRaw = device?._updatedAt || lastInformRaw || '';
  const lastSync = formatDeviceTimestamp(lastSyncRaw);
  const syncState = getBuiltinSyncState(device?._id);

  let status = 'Unknown';
  if (device?._lastInform) {
    const diffMs = Date.now() - new Date(device._lastInform).getTime();
    status = diffMs < 15 * 60 * 1000 ? 'Online' : 'Offline';
  } else if (device?.Events?.Inform) {
    const diffMs = Date.now() - new Date(device.Events.Inform).getTime();
    status = diffMs < 15 * 60 * 1000 ? 'Online' : 'Offline';
  }

  if (status !== 'Online' && isPppoeActive) {
    status = 'Online';
  }

  let connectedUsers = [];
  try {
    const hostTables = [
      device?.InternetGatewayDevice?.LANDevice?.['1']?.Hosts?.Host,
      device?.Device?.Hosts?.Host
    ].filter((h) => h && typeof h === 'object');
    for (const hosts of hostTables) {
      for (const key in hosts) {
        if (!isNaN(key)) {
          const entry = hosts[key];
          connectedUsers.push({
            hostname: typeof entry?.HostName === 'object' ? entry?.HostName?._value || '-' : entry?.HostName || '-',
            ip: typeof entry?.IPAddress === 'object' ? entry?.IPAddress?._value || '-' : entry?.IPAddress || '-',
            mac: typeof entry?.MACAddress === 'object' ? entry?.MACAddress?._value || '-' : entry?.MACAddress || '-',
            iface: typeof entry?.InterfaceType === 'object' ? entry?.InterfaceType?._value || '-' : entry?.InterfaceType || entry?.Interface || '-',
            status: (
              entry?.Active?._value === 'true' || 
              entry?.Active?._value === '1' || 
              entry?.Active?._value === 1 || 
              entry?.Active === true || 
              entry?.Active === '1' || 
              entry?.Active === 1 || 
              String(entry?.Active || '').toLowerCase() === 'online'
            ) ? 'Online' : 'Offline'
          });
        }
      }
    }

    const wlanSlots = device?.InternetGatewayDevice?.LANDevice?.['1']
      ?.WLANConfiguration || {};
    const apSlots = device?.Device?.WiFi?.AccessPoint || {};
    const assocCandidates = [
      ...Object.keys(wlanSlots).filter((k) => /^\d+$/.test(k))
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => wlanSlots[k]?.AssociatedDevice),
      ...Object.keys(apSlots).filter((k) => /^\d+$/.test(k))
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => apSlots[k]?.AssociatedDevice)
    ];
    for (const assoc of assocCandidates) {
      if (!assoc || typeof assoc !== 'object') continue;
      for (const key in assoc) {
        if (key === '_value' || key === '_type' || key === '_timestamp') continue;
        if (isNaN(key)) continue;
        const entry = assoc[key];
        const mac =
          (typeof entry?.MACAddress === 'object' ? entry?.MACAddress?._value : entry?.MACAddress) ||
          (typeof entry?.AssociatedDeviceMACAddress === 'object' ? entry?.AssociatedDeviceMACAddress?._value : entry?.AssociatedDeviceMACAddress) ||
          '-';
        const ip =
          (typeof entry?.IPAddress === 'object' ? entry?.IPAddress?._value : entry?.IPAddress) ||
          (typeof entry?.IP === 'object' ? entry?.IP?._value : entry?.IP) ||
          '-';
        const hostname =
          (typeof entry?.HostName === 'object' ? entry?.HostName?._value : entry?.HostName) ||
          (typeof entry?.DeviceName === 'object' ? entry?.DeviceName?._value : entry?.DeviceName) ||
          '-';
        const ssidName =
          (typeof entry?.SSID === 'object' ? entry?.SSID?._value : entry?.SSID) ||
          (typeof entry?.WLANConfiguration === 'object' ? entry?.WLANConfiguration?._value : entry?.WLANConfiguration) ||
          '';
        if (!mac || mac === '-') continue;
        connectedUsers.push({
          hostname: hostname || '-',
          ip: ip || '-',
          mac: mac || '-',
          iface: ssidName ? `WiFi ${ssidName}` : 'WiFi',
          status: 'Online'
        });
      }
    }
  } catch (e) {}

  connectedUsers = dedupeConnectedUsers(connectedUsers);

  const rxPower = normalizeRxPowerValue(
    getParameterWithPaths(device, parameterPaths.rxPower));
  const pppoeIP = extractPppoeIp(device);
  const pppoeUsername = extractPppoeUser(device);
  const uptimeRaw = getParameterWithPaths(device, parameterPaths.uptime);
  let totalAssociations = countConnectedUsers(device);
  // Daftar pengguna terverifikasi mengoreksi hitungan 0/belum
  // terbaca; belum terbaca tetap null, bukan 0 palsu.
  const onlineListed = connectedUsers
    .filter((u) => u.status === 'Online').length;
  if ((totalAssociations === null || totalAssociations === 0) &&
      connectedUsers.length > 0) {
    totalAssociations = onlineListed;
  }

  function formatUptime(seconds) {
    if (!seconds || seconds === 'N/A' || seconds === '-') return seconds || 'N/A';
    if (typeof seconds === 'string' && (seconds.includes('d') || seconds.includes(':')) && isNaN(seconds)) {
      return seconds;
    }
    const totalSecs = parseInt(seconds, 10);
    if (isNaN(totalSecs)) return seconds || 'N/A';
    const days = Math.floor(totalSecs / 86400);
    const rem = totalSecs % 86400;
    
    let hrs = Math.floor(rem / 3600);
    if (hrs < 10) hrs = "0" + hrs;
    
    const rem2 = rem % 3600;
    let mins = Math.floor(rem2 / 60);
    if (mins < 10) mins = "0" + mins;
    
    let secs = rem2 % 60;
    if (secs < 10) secs = "0" + secs;
    
    return days + "d " + hrs + ":" + mins + ":" + secs;
  }
  const uptime = formatUptime(uptimeRaw);
  const pppoeUptime = extractPppoeUptime(device);

  const serialNumber = getParameterWithPaths(device, parameterPaths.serialNumber);
  const productClass = getParameterWithPaths(device, parameterPaths.model);
  const softwareVersion = getParameterWithPaths(device, parameterPaths.softwareVersion);
  const model = productClass;

  let lokasi = device?._tags || '-';
  if (Array.isArray(lokasi)) lokasi = lokasi.join(', ');

  return {
    id: device?._id || '',
    tags: Array.isArray(device?._tags) ? device._tags : (device?._tags ? [device._tags] : []),
    phone: tag,
    ssid: ssidDisplay,
    status,
    lastInform,
    lastInformRaw: lastInformRaw || '',
    lastInformAgo: formatRelativeTime(lastInformRaw),
    lastSync,
    lastSyncRaw: lastSyncRaw || '',
    lastSyncAgo: formatRelativeTime(lastSyncRaw),
    syncInProgress: !!syncState.syncInProgress,
    syncPendingCount: Number(syncState.syncPendingCount || 0),
    syncLastQueueAt: syncState.syncLastQueueAt || '',
    syncLastQueueLabel: syncState.syncLastQueueLabel || '-',
    syncStatusLabel: syncState.syncStatusLabel || 'Idle',
    connectedUsers,
    rxPower: (rxPower === 'N/A' || rxPower === '-' || rxPower === '' || rxPower == null) ? null : rxPower,
    pppoeIP: pppoeIP === 'N/A' ? '-' : pppoeIP,
    pppoeUsername: pppoeUsername === 'N/A' ? '-' : pppoeUsername,
    pppoeUptime: pppoeUptime === 'N/A' ? '-' : pppoeUptime,
    serialNumber: serialNumber === 'N/A' ? '-' : serialNumber,
    productClass: productClass === 'N/A' ? '-' : productClass,
    lokasi,
    softwareVersion: softwareVersion === 'N/A' ? '-' : softwareVersion,
    model: model === 'N/A' ? '-' : model,
    uptime: uptime === 'N/A' ? '-' : uptime,
    totalAssociations
  };
}

async function getCustomerDeviceData(tag, options = {}) {
  const base = await resolveDeviceToken(tag, options);
  if (!base || !base._id) return null;
  // P1-4: data modem pelanggan lain senomor tidak ditampilkan
  // ke akun ini; hanya modem yang terbukti miliknya.
  const expectedId = expectedCustomerIdOf(options);
  if (expectedId &&
      !assessDeviceOwnership(base, expectedId).ok) return null;
  const hasFullData = Boolean(base.InternetGatewayDevice || base.Device || base.VirtualParameters);
  let device = base;
  if (!hasFullData) {
    const full = await fetchFullDevice(base._id).catch(() => null);
    if (full) {
      // Data penuh konflik kepemilikan tidak boleh ditutupi
      // projection/base: tampilkan tidak ada, bukan modem
      // yang identitas penuhnya milik pelanggan lain.
      if (String(full._id) !== String(base._id)) return null;
      if (expectedId &&
          !assessDeviceOwnership(full, expectedId).ok) return null;
      device = full;
    }
  }
  
  let isPppoeActive = false;
  try {
    const pppoeUser = extractPppoeUser(device);
    if (pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-') {
      const activeSessionsMap = await Promise.race([
        activePppoeSessionsMapCached(),
        new Promise(r => setTimeout(() => r(new Map()), 500))
      ]).catch(() => new Map());
      if (activeSessionsMap.has(pppoeUser.toLowerCase())) {
        isPppoeActive = true;
      }
    }
  } catch (e) {}

  return mapDeviceData(device, tag, isPppoeActive);
}

function fallbackCustomer(tag) {
  return {
    phone: tag,
    ssid: '-',
    status: 'Tidak ditemukan',
    lastInform: '-',
    lastInformAgo: '-',
    lastSync: '-',
    lastSyncAgo: '-',
    syncInProgress: false,
    syncPendingCount: 0,
    syncLastQueueLabel: '-',
    syncStatusLabel: 'Idle',
    connectedUsers: [],
    rxPower: null,
    pppoeIP: '-',
    pppoeUsername: '-',
    pppoeUptime: '-',
    serialNumber: '-',
    productClass: '-',
    lokasi: '-',
    softwareVersion: '-',
    model: '-',
    uptime: '-',
    totalAssociations: null
  };
}


// ── Audit 30: SSID 32 byte, hasil parsial jujur, dedupe WA ──
// SSID 802.11 maksimal 32 BYTE (bukan karakter): nama 32 byte
// yang ditempeli "-5G" menjadi 35 byte dan ditolak modem,
// lalu kegagalan band 5GHz tertutup sukses band utama.
// Semua jalur wajib memakai helper ini agar validasi, nama
// 5G yang terpasang, laporan ke teknisi/pelanggan, dan kunci
// dedupe WA menyebut nilai yang sama persis.
function normalizeWifiSsid(value) {
  return String(value ?? '').trim();
}
function wifiSsidByteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}
function validateWifiSsid(value) {
  const ssid = normalizeWifiSsid(value);
  const bytes = wifiSsidByteLength(ssid);
  if (!ssid) {
    return { ok: false, ssid, bytes, message: 'Nama WiFi (SSID) wajib diisi.' };
  }
  if (/[\u0000-\u001f\u007f]/.test(ssid)) {
    return { ok: false, ssid, bytes,
      message: 'Nama WiFi (SSID) tidak boleh berisi karakter kontrol.' };
  }
  if (bytes > 32) {
    return { ok: false, ssid, bytes,
      message: `Nama WiFi (SSID) maksimal 32 byte (sekarang ${bytes} byte). Pendekkan nama lalu coba lagi.` };
  }
  return { ok: true, ssid, bytes, message: '' };
}
// Nama band 5GHz selalu muat 32 byte: bila SSID utama sudah
// 30-32 byte, pangkalnya dipotong per karakter utuh (tidak
// memecah UTF-8) agar akhiran "-5G" tetap terbaca pelanggan.
function fiveGSsidFor(value) {
  const ssid = normalizeWifiSsid(value);
  const suffix = '-5G';
  if (wifiSsidByteLength(ssid + suffix) <= 32) return ssid + suffix;
  let base = '';
  for (const ch of ssid) {
    if (wifiSsidByteLength(base + ch + suffix) > 32) break;
    base += ch;
  }
  return base.trimEnd() + suffix;
}
// Kunci dedupe WA berisi hash NILAI (bukan nilai mentah agar
// sandi tidak bocor ke log kunci): ganti SSID/sandi yang sama
// persis tetap ter-dedupe anti-spam, nilai berbeda dalam
// jendela 10 menit tetap terkirim. `state` membedakan hasil
// parsial vs penuh untuk nilai yang sama.
function wifiChangeDedupeKey(kind, customerId, value, state = '') {
  const k = kind === 'password' ? 'password' : 'ssid';
  const canonical = k === 'password'
    ? normalizeWifiPassword(value) : normalizeWifiSsid(value);
  const hash = crypto.createHash('sha256')
    .update(`${k}\0${canonical}\0${String(state || '')}`)
    .digest('hex').slice(0, 16);
  return `wifi-${k}:${customerId}:${hash}`;
}
// Ringkasan jujur per band: satu band dianggap berubah bila
// minimal satu parameternya diterima (KeyPassphrase dan
// PreSharedKey adalah jalur alternatif band yang sama).
// ok hanya bila SEMUA band berubah; sebagian = partial.
function wifiApplyResult(attempts, label) {
  const bands = [];
  const byBand = new Map();
  for (const a of attempts || []) {
    if (!byBand.has(a.band)) { byBand.set(a.band, false); bands.push(a.band); }
    if (a.ok) byBand.set(a.band, true);
  }
  const appliedBands = bands.filter(b => byBand.get(b));
  const failedBands = bands.filter(b => !byBand.get(b));
  const ok = bands.length > 0 && failedBands.length === 0;
  const partial = appliedBands.length > 0 && failedBands.length > 0;
  const message = ok
    ? `${label} berhasil diubah di semua band (${appliedBands.join(', ')}).`
    : partial
      ? `${label} berhasil sebagian: band ${appliedBands.join(', ')} sudah berubah, band ${failedBands.join(', ')} gagal. Periksa modem lalu coba lagi.`
      : `${label} gagal diubah. Pastikan perangkat modem aktif terhubung ke TR-069.`;
  return { ok, partial, appliedBands, failedBands, message };
}
function wifiPartialNote(result) {
  return result && result.partial
    ? `\n\n⚠️ Catatan: perubahan baru berlaku di band ${result.appliedBands.join(', ')}; band ${result.failedBands.join(', ')} belum berubah.`
    : '';
}
function wifiFailResult(message, extra = {}) {
  return { ok: false, partial: false, appliedBands: [],
    failedBands: [], mainApplied: false, message, ...extra };
}

async function updateSSID(tag, newSSID, actor = null) {
  // Audit 30: validasi byte SEBELUM menyentuh modem; hasil
  // selalu objek {ok, partial, appliedBands, failedBands,
  // message, ssid, ssid5g, mainApplied} — pemanggil wajib
  // memeriksa result.ok, bukan truthiness objek.
  const checked = validateWifiSsid(newSSID);
  if (!checked.ok) return wifiFailResult(checked.message, { ssid: checked.ssid, ssid5g: null });
  const ssid = checked.ssid;
  const ssid5g = fiveGSsidFor(ssid);
  try {
    const device = await resolveDeviceToken(tag,
      { expectedCustomerId: expectedCustomerIdOf(actor) });
    if (!device) return wifiFailResult('Perangkat modem tidak ditemukan di TR-069.', { ssid, ssid5g: null });
    // P1-4: kepemilikan persis sebelum menulis ke modem.
    const ownGuard = guardDeviceWrite({ token: tag, device,
      expectedCustomerId: expectedCustomerIdOf(actor),
      action: 'Perubahan nama WiFi' });
    if (!ownGuard.ok) return wifiFailResult(ownGuard.message,
      { ssid, ssid5g: null, ambiguous: ownGuard.ambiguous === true,
        ownershipRejected: true });
    const deviceId = encodeURIComponent(device._id);

    const server = device._acs_server_id ? genieacsApi.getACSServer(device._acs_server_id) : genieacsApi.getACSServer('legacy');
    if (!server) return wifiFailResult('Server ACS tidak ditemukan.', { ssid, ssid5g: null });

    const instance = genieacsApi.createAxiosInstance(server);
    const tasksUrl = `/devices/${deviceId}/tasks`;

    const parameterValues = [];
    const igd = device.InternetGatewayDevice;
    const dev181 = device.Device;

    if (igd && igd.LANDevice && igd.LANDevice['1'] && igd.LANDevice['1'].WLANConfiguration) {
      const wlan = igd.LANDevice['1'].WLANConfiguration;
      // Selalu ubah SSID 1 (2.4GHz Utama)
      parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', ssid, 'xsd:string'] });

      // HANYA jika parameter SSID 5G (WLANConfiguration.5) benar-benar ada di perangkat.
      // JANGAN PERNAH mengubah WLANConfiguration.2 (SSID 2) karena itu adalah SSID2/Guest pada perangkat single-band!
      const hasFiveG = Boolean(
        wlan['5'] && (
          wlan['5'].SSID !== undefined ||
          wlan['5']._object === true ||
          wlan['5'].Enable !== undefined ||
          wlan['5'].KeyPassphrase !== undefined
        )
      );
      if (hasFiveG) {
        parameterValues.push({ band: '5GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID', ssid5g, 'xsd:string'] });
      }
    } else if (dev181 && dev181.WiFi) {
      parameterValues.push({ band: 'utama', pv: ['Device.WiFi.SSID.1.SSID', ssid, 'xsd:string'] });
    } else {
      // Fallback check in local DB
      const db = require('../config/database');
      const row = db.prepare('SELECT params FROM acs_devices WHERE id = ?').get(device._id);
      const flatParams = row && row.params ? JSON.parse(row.params) : null;
      if (flatParams) {
        if (flatParams['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID'] !== undefined) {
          parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', ssid, 'xsd:string'] });
        } else if (flatParams['Device.WiFi.SSID.1.SSID'] !== undefined) {
          parameterValues.push({ band: 'utama', pv: ['Device.WiFi.SSID.1.SSID', ssid, 'xsd:string'] });
        }
        if (flatParams['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID'] !== undefined) {
          parameterValues.push({ band: '5GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID', ssid5g, 'xsd:string'] });
        }
      }
      if (parameterValues.length === 0) {
        parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', ssid, 'xsd:string'] });
      }
    }

    const attempts = [];
    for (const { band, pv } of parameterValues) {
      try {
        await instance.post(tasksUrl, {
          name: 'setParameterValues',
          parameterValues: [pv]
        }, { timeout: 15000 });
        attempts.push({ band, ok: true });
      } catch (e) {
        logger.error(`[updateSSID] Failed to set parameter ${pv[0]}: ${e.message}`);
        attempts.push({ band, ok: false });
      }
    }
    const result = wifiApplyResult(attempts, 'Nama WiFi (SSID)');
    const mainApplied = result.appliedBands.includes('2.4GHz') ||
      result.appliedBands.includes('utama');
    const attempted5g = parameterValues.some(x => x.band === '5GHz');

    try {
      await instance.post(tasksUrl, { name: 'refreshObject', objectName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration' }, { timeout: 15000 });
    } catch (e) {}

    if (result.appliedBands.length > 0) {
      await new Promise(resolve => setTimeout(resolve, 3000));
    }

    // Sinkronkan DB hanya bila band utama benar-benar berubah;
    // sukses 5GHz saja tidak boleh menimpa nama utama tercatat.
    if (mainApplied) {
      try {
        // P1-4: baris DB yang disinkronkan wajib pemilik persis
        // yang sama dengan guard tulis; ambigu = tidak ada baris
        // yang ditebak (dulu LIMIT 1 bisa mengenai senomor lain).
        const rows = loadCustomerIdentityRows();
        const expectedId = expectedCustomerIdOf(actor);
        let syncId = null;
        if (expectedId) {
          if (assessDeviceOwnership(device, expectedId, rows).ok) {
            syncId = expectedId;
          }
        } else {
          const owners = new Set();
          for (const identity of [tag, ...deviceIdentityTokens(device)]) {
            for (const id of tokenOwnerIds(identity, rows)) owners.add(id);
          }
          if (owners.size === 1) syncId = [...owners][0];
        }
        if (syncId) {
          db.prepare('UPDATE customers SET wifi_ssid = ? WHERE id = ?')
            .run(ssid, syncId);
        }
      } catch (err) {
        logger.debug(`[updateSSID] Failed to sync customer wifi_ssid: ${err.message}`);
      }
    }

    if (result.appliedBands.length > 0 && actor) {
      auditTrail.logAuditTrail({
        action: 'UPDATE_SSID',
        entity_type: 'device',
        entity_id: tag,
        actor_type: actor.type || 'unknown',
        actor_id: actor.id || null,
        actor_name: actor.name || null,
        details: {
          oldSSID: device._id || 'unknown',
          newSSID: ssid,
          newSSID5G: attempted5g ? ssid5g : null,
          partial: result.partial,
          appliedBands: result.appliedBands,
          failedBands: result.failedBands
        },
        ip_address: actor.ip || null,
        user_agent: actor.userAgent || null
      });
    }

    return { ...result, ssid, ssid5g: attempted5g ? ssid5g : null, mainApplied };
  } catch (e) {
    return wifiFailResult('Gagal mengubah SSID. Pastikan perangkat modem aktif terhubung ke TR-069.', { ssid, ssid5g: null });
  }
}

// Audit 29 #7: nilai kanonis sandi WiFi satu pintu. Semua
// jalur (validasi, modem, WA ke pelanggan) wajib memakai hasil
// fungsi ini agar spasi awal/akhir tidak membuat sandi WA
// berbeda dari sandi yang terpasang di modem.
function normalizeWifiPassword(value) {
  return String(value ?? '').replace(/[\r\n\t]+/g, '').trim();
}

async function updatePassword(tag, newPassword, actor = null) {
  // Audit 30: sama seperti SSID — hasil objek jujur per band.
  const pw = normalizeWifiPassword(newPassword);
  if (pw.length < 8 || pw.length > 63) {
    return wifiFailResult('Password WiFi wajib 8-63 karakter (spasi di awal/akhir tidak dihitung).');
  }
  try {
    const device = await resolveDeviceToken(tag,
      { expectedCustomerId: expectedCustomerIdOf(actor) });
    if (!device) {
      logger.warn(`[updatePassword] Device not found for tag ${tag}`);
      return wifiFailResult('Perangkat modem tidak ditemukan di TR-069.');
    }
    // P1-4: kepemilikan persis sebelum menulis ke modem.
    const ownGuard = guardDeviceWrite({ token: tag, device,
      expectedCustomerId: expectedCustomerIdOf(actor),
      action: 'Perubahan password WiFi' });
    if (!ownGuard.ok) return wifiFailResult(ownGuard.message,
      { ambiguous: ownGuard.ambiguous === true,
        ownershipRejected: true });
    const deviceId = encodeURIComponent(device._id);

    const server = device._acs_server_id ? genieacsApi.getACSServer(device._acs_server_id) : genieacsApi.getACSServer('legacy');
    if (!server) return wifiFailResult('Server ACS tidak ditemukan.');

    const instance = genieacsApi.createAxiosInstance(server);
    const tasksUrl = `/devices/${deviceId}/tasks`;

    logger.info(`[updatePassword] Setting password for device ${deviceId}, tag ${tag}`);

    const parameterValues = [];
    const igd = device.InternetGatewayDevice;
    const dev181 = device.Device;

    if (igd && igd.LANDevice && igd.LANDevice['1'] && igd.LANDevice['1'].WLANConfiguration) {
      const wlan = igd.LANDevice['1'].WLANConfiguration;
      const wlan1 = wlan['1'] || {};

      if (wlan1.KeyPassphrase !== undefined) {
        parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase', pw, 'xsd:string'] });
      }
      if (wlan1.PreSharedKey && typeof wlan1.PreSharedKey === 'object') {
        parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey', pw, 'xsd:string'] });
      }
      if (parameterValues.length === 0) {
        parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase', pw, 'xsd:string'] });
        parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey', pw, 'xsd:string'] });
      }

      // 5G if available - HANYA jika WLANConfiguration.5 ada di perangkat. JANGAN PERNAH mengubah WLANConfiguration.2!
      const hasFiveG = Boolean(
        wlan['5'] && (
          wlan['5'].SSID !== undefined ||
          wlan['5'].KeyPassphrase !== undefined ||
          wlan['5'].PreSharedKey !== undefined ||
          wlan['5']._object === true ||
          wlan['5'].Enable !== undefined
        )
      );
      if (hasFiveG) {
        const wlan5 = wlan['5'] || {};
        const before5 = parameterValues.length;
        if (wlan5.KeyPassphrase !== undefined) {
          parameterValues.push({ band: '5GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase', pw, 'xsd:string'] });
        }
        if (wlan5.PreSharedKey && typeof wlan5.PreSharedKey === 'object') {
          parameterValues.push({ band: '5GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.PreSharedKey.1.PreSharedKey', pw, 'xsd:string'] });
        }
        if (parameterValues.length === before5) {
          parameterValues.push({ band: '5GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase', pw, 'xsd:string'] });
          parameterValues.push({ band: '5GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.PreSharedKey.1.PreSharedKey', pw, 'xsd:string'] });
        }
      }
    } else if (dev181 && dev181.WiFi) {
      parameterValues.push({ band: 'utama', pv: ['Device.WiFi.AccessPoint.1.Security.KeyPassphrase', pw, 'xsd:string'] });
    } else {
      parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase', pw, 'xsd:string'] });
      parameterValues.push({ band: '2.4GHz', pv: ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey', pw, 'xsd:string'] });
    }

    const attempts = [];
    for (const { band, pv } of parameterValues) {
      try {
        await instance.post(tasksUrl, {
          name: 'setParameterValues',
          parameterValues: [pv]
        }, { timeout: 15000 });
        attempts.push({ band, ok: true });
      } catch (e) {
        logger.debug(`[updatePassword] Param ${pv[0]} failed: ${e.message}`);
        attempts.push({ band, ok: false });
      }
    }
    const result = wifiApplyResult(attempts, 'Password WiFi');
    const mainApplied = result.appliedBands.includes('2.4GHz') ||
      result.appliedBands.includes('utama');

    try {
      await instance.post(tasksUrl, { name: 'refreshObject', objectName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration' }, { timeout: 15000 });
    } catch (e) {}

    if (result.appliedBands.length > 0) {
      await new Promise(resolve => setTimeout(resolve, 3000));
    }

    if (result.appliedBands.length > 0 && actor) {
      auditTrail.logAuditTrail({
        action: 'UPDATE_PASSWORD',
        entity_type: 'device',
        entity_id: tag,
        actor_type: actor.type || 'unknown',
        actor_id: actor.id || null,
        actor_name: actor.name || null,
        details: {
          device_id: deviceId,
          partial: result.partial,
          appliedBands: result.appliedBands,
          failedBands: result.failedBands
        },
        ip_address: actor.ip || null,
        user_agent: actor.userAgent || null
      });
    }

    return { ...result, mainApplied };
  } catch (e) {
    logger.error(`[updatePassword] Error: ${e.message}`, e.response?.data || '');
    return wifiFailResult('Gagal mengubah password WiFi. Pastikan perangkat modem aktif terhubung ke TR-069.');
  }
}

async function requestRefresh(tag, actor = null) {
  try {
    const device = await resolveDeviceToken(tag,
      { expectedCustomerId: expectedCustomerIdOf(actor) });
    if (!device || !device._id) {
      return { ok: false, message: 'Perangkat tidak ditemukan.' };
    }
    const ownGuard = guardDeviceWrite({ token: tag, device,
      expectedCustomerId: expectedCustomerIdOf(actor),
      action: 'Sinkronisasi modem' });
    if (!ownGuard.ok) return { ok: false, message: ownGuard.message,
      ambiguous: ownGuard.ambiguous === true, ownershipRejected: true };

    const server = device._acs_server_id
      ? genieacsApi.getACSServer(device._acs_server_id)
      : genieacsApi.getACSServer('legacy');
    if (!server) {
      return { ok: false, message: 'Server ACS tidak ditemukan.' };
    }

    // Poll ONU membatalkan cache daftar ACS: dashboard
    // berikutnya membaca daftar segar, bukan salinan 30 dtk
    // sebelum poll.
    invalidateAcsListCache();

    const refreshObjects = collectRefreshObjects(device);
    if (!refreshObjects.length) {
      // 0 jalur = gagal jujur, bukan sukses "0 jalur dipoll".
      return { ok: false, deviceId: device._id,
        acsServerId: server.id, refreshObjects: [],
        message: 'Modem ditemukan, tetapi tidak ada jalur data ' +
          'TR-069 yang bisa dipoll dari ACS saat ini. ' +
          'Coba lagi setelah modem terhubung, atau hubungi admin.' };
    }

    // Token kandidat berbeda (PPPoE/tag/serial/MAC/nomor)
    // yang menunjuk modem sama hanya memoll sekali: hasil
    // yang sedang berjalan / baru saja terkirim dipakai
    // bersama, bukan task refresh berulang ke modem sama.
    const dedupeKey = String(server.id) + ':' + String(device._id);
    const existing = _refreshByDevice.get(dedupeKey);
    if (existing &&
        (existing.pending || Date.now() - existing.at < 30000)) {
      const shared = await existing.promise.catch(() => null);
      if (shared && shared.ok) {
        return { ...shared, deduped: true,
          message: 'Sinkronisasi ONU untuk modem ini sudah ' +
            'diminta. Mohon tunggu sebentar lalu muat ulang.' };
      }
      if (existing.pending && shared) return { ...shared, deduped: true };
    }

    const doRefresh = async () => {
      if (server.id === 'builtin') {
        try {
          try { require('./acsServerService').expireStaleBuiltinTasks({ deviceId: device._id }); } catch (_) {}
          const pending = db.prepare(
            `SELECT COUNT(*) AS c
             FROM acs_tasks
             WHERE device_id = ?
               AND name IN ('refreshObject', 'getParameterValues', 'getParameterNames')
               AND status IN ('pending', 'in_progress')`
          ).get(device._id);
          if (pending && pending.c > 0) {
            return { ok: true, deviceId: device._id,
              acsServerId: server.id, refreshObjects,
              message: 'Sinkronisasi ONU masih berjalan. Mohon tunggu sebentar.' };
          }
        } catch (e) {
          logger.debug(`[CustomerDevice] Unable to check pending ACS tasks for ${device._id}: ${e.message}`);
        }
      }
      const instance = genieacsApi.createAxiosInstance(server);
      const tasksUrl = `/devices/${encodeURIComponent(device._id)}/tasks`;
      for (const objectName of refreshObjects) {
        await instance.post(tasksUrl,
          { name: 'refreshObject', objectName }, { timeout: 15000 });
      }
      if (actor) {
        auditTrail.logAuditTrail({
          action: 'REFRESH_DEVICE',
          entity_type: 'device',
          entity_id: tag,
          actor_type: actor.type || 'unknown',
          actor_id: actor.id || null,
          actor_name: actor.name || null,
          details: { device_id: device._id, refreshObjects },
          ip_address: actor.ip || null,
          user_agent: actor.userAgent || null
        });
      }
      return {
        ok: true,
        message: `Sinkronisasi ONU dimulai. ${refreshObjects.length} jalur TR-069 dipoll.`,
        deviceId: device._id,
        acsServerId: server.id,
        refreshObjects
      };
    };
    const entry = { at: Date.now(), pending: true, promise: null };
    entry.promise = doRefresh()
      .catch((e) => {
        logger.error(`[CustomerDevice] Error requesting refresh for ${tag}: ${e.message}`);
        return { ok: false, deviceId: device._id,
          message: 'Gagal memulai sinkronisasi ONU.' };
      })
      .then((result) => {
        entry.pending = false;
        entry.at = Date.now();
        // Kegagalan tidak menahan poll berikutnya 30 dtk.
        if (!result.ok && _refreshByDevice.get(dedupeKey) === entry) {
          _refreshByDevice.delete(dedupeKey);
        }
        return result;
      });
    _refreshByDevice.set(dedupeKey, entry);
    if (_refreshByDevice.size > 500) {
      for (const [k, v] of _refreshByDevice) {
        if (!v.pending && Date.now() - v.at >= 30000) {
          _refreshByDevice.delete(k);
        }
      }
    }
    return await entry.promise;
  } catch (e) {
    logger.error(`[CustomerDevice] Error requesting refresh for ${tag}: ${e.message}`);
    return { ok: false, message: 'Gagal memulai sinkronisasi ONU.' };
  }
}

async function requestReboot(tag, actor = null) {
  const device = await resolveDeviceToken(tag,
    { expectedCustomerId: expectedCustomerIdOf(actor) });
  if (!device || !device._id) return { ok: false, message: 'Perangkat tidak ditemukan.' };
  const ownGuard = guardDeviceWrite({ token: tag, device,
    expectedCustomerId: expectedCustomerIdOf(actor),
    action: 'Perintah restart modem' });
  if (!ownGuard.ok) return { ok: false, message: ownGuard.message,
    ambiguous: ownGuard.ambiguous === true, ownershipRejected: true };
  
  const server = device._acs_server_id ? genieacsApi.getACSServer(device._acs_server_id) : genieacsApi.getACSServer('legacy');
  if (!server) return { ok: false, message: 'Server ACS tidak ditemukan.' };
  
  const instance = genieacsApi.createAxiosInstance(server);
  
  try {
    await instance.post(
      `/devices/${encodeURIComponent(device._id)}/tasks`,
      { name: 'reboot', timestamp: new Date().toISOString() }
    );

    // Catat audit trail jika berhasil
    if (actor) {
      auditTrail.logAuditTrail({
        action: 'REBOOT_DEVICE',
        entity_type: 'device',
        entity_id: tag,
        actor_type: actor.type || 'unknown',
        actor_id: actor.id || null,
        actor_name: actor.name || null,
        details: {
          device_id: device._id
        },
        ip_address: actor.ip || null,
        user_agent: actor.userAgent || null
      });
    }

    return { ok: true, message: 'Perintah reboot terkirim. Tunggu beberapa menit hingga ONU online.' };
  } catch (e) {
    return { ok: false, message: 'Gagal mengirim reboot ke GenieACS.' };
  }
}

/** Daftar perangkat yang punya minimal satu tag (untuk admin WA). */
async function listDevicesWithTags(limit = 250) {
  const servers = genieacsApi.getAllACSServers();
  const queries = [
    { _tags: { $exists: true, $ne: [] } },
    { _tags: { $exists: true, $not: { $size: 0 } } },
    { '_tags.0': { $exists: true } }
  ];
  const projection = [
    '_id',
    '_tags',
    '_lastInform',
    'DeviceID.SerialNumber',
    'VirtualParameters.pppoeUsername',
    'VirtualParameters.pppUsername',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username._value'
  ].join(',');

  let allDevices = [];
  const maxLimit = Math.max(1, Math.min(parseInt(limit, 10) || 250, 500));

  for (const server of servers) {
    let found = false;
    for (const query of queries) {
      try {
        const instance = genieacsApi.createAxiosInstance(server);
        let response;
        try {
          response = await instance.get(`/devices`, {
            params: {
              query: JSON.stringify(query),
              limit: maxLimit,
              projection
            },
            timeout: 45000
          });
        } catch (e) {
          response = await instance.get(`/api/devices`, {
            params: {
              query: JSON.stringify(query),
              limit: maxLimit,
              projection
            },
            timeout: 45000
          });
        }
        const rows = Array.isArray(response.data) ? response.data : [];
        if (rows.length > 0) {
          rows.forEach(d => {
            d._acs_server_id = server.id;
            d._acs_server_name = server.name;
          });
          allDevices.push(...rows);
          found = true;
          break;
        }
      } catch (e) {
        /* coba query alternatif */
      }
    }
  }
  
  if (allDevices.length > 0) {
    return { ok: true, devices: genieacsApi.dedupeAcsDevices(allDevices).slice(0, limit) };
  }
  if (servers.length === 0) {
    return { ok: false, devices: [], message: 'ACS belum dikonfigurasi.' };
  }
  return { ok: false, devices: [], message: 'Gagal mengambil daftar dari ACS.' };
}

/** Mengambil semua perangkat tanpa melihat tag. */
async function listAllDevices(limit = 999999, acsId = null) {
  let servers = genieacsApi.getAllACSServers();
  if (acsId && acsId !== 'all') {
    servers = servers.filter(s => String(s.id) === String(acsId));
  }
  if (servers.length === 0) {
    // Bukan "0 perangkat": memang belum ada ACS yang dikonfigurasi.
    return { ok: false, devices: [], configured: false, message: 'ACS belum dikonfigurasi.' };
  }

  const promises = servers.map(async (server) => {
    const instance = genieacsApi.createAxiosInstance(server);
    const guard32 = require('../utils/techAudit32Guard');
    const params = {
      limit,
      // Semua jalur identitas/RX/SSID yang dinilai portal ikut
      // daftar: dulu hanya WAN1 PPPoE + SSID LAN1.1, pelanggan
      // yang username/RX/SSID-nya di jalur lain tampil modem
      // belum terhubung walau ACS terbaca admin/NOC.
      projection: [...new Set([
        '_id', '_tags', '_lastInform', '_deviceId._SerialNumber',
        '_deviceId._ProductClass', '_deviceId._Manufacturer',
        'DeviceID.SerialNumber', 'DeviceID.ProductClass',
        'VirtualParameters',
        ...guard32.ACS_DEVICE_MAC_PATHS,
        ...guard32.ACS_DEVICE_PPPOE_PATHS,
        ...PPPOE_USER_KEYS.filter((k) => !k.includes('*')),
        ...parameterPaths.rxPower,
        ...parameterPaths.ssid,
        ...parameterPaths.serialNumber,
        ...parameterPaths.model,
        ...parameterPaths.softwareVersion,
        ...parameterPaths.userConnected,
        ...[1, 5, 2, 3, 4, 6, 7, 8].flatMap((n) => [
          `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.Enable`,
          `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.OperatingFrequencyBand`,
          `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${n}.Channel`,
          `Device.WiFi.SSID.${n}.Enable`,
          `Device.WiFi.AccessPoint.${n}.Enable`
        ]),
        'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
        'Device.PPP.Interface.1.ExternalIPAddress',
        'InternetGatewayDevice.LANDevice.1.Hosts.Host',
        'Device.Hosts.Host'
      ])].join(',')
    };
    let response;
    try {
      response = await instance.get(`/devices`, { params, timeout: 8000 });
    } catch (e) {
      if (!acsEndpointMissing(e)) throw e;
      response = await instance.get(`/api/devices`, { params, timeout: 8000 });
    }
    const rows = Array.isArray(response.data) ? response.data : [];
    rows.forEach(d => {
      d._acs_server_id = server.id;
      d._acs_server_name = server.name;
    });
    return rows;
  });

  const results = await Promise.allSettled(promises);
  const allDevices = [];
  const failedServers = [];
  let lastError = null;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      allDevices.push(...r.value);
    } else {
      lastError = r.reason;
      failedServers.push(servers[i].name || String(servers[i].id));
    }
  });

  if (failedServers.length === servers.length) {
    logger.warn(`[CustomerDevice] ACS listing failed (semua sumber): ${lastError ? lastError.message : 'Unknown error'}`);
    return { ok: false, devices: [], configured: true, failedServers,
      message: 'Gagal mengambil daftar dari ACS: ' + (lastError ? lastError.message : 'Unknown error') };
  }
  if (failedServers.length > 0) {
    // Satu sumber lama gagal tetapi ACS nyata menjawab: data tetap sah,
    // ditandai partial — jangan log error seolah listing gagal total.
    logger.warn(`[CustomerDevice] Sebagian sumber ACS tidak terjangkau (${failedServers.join(', ')}); memakai ${allDevices.length} perangkat dari sumber lain.`);
  }
  const deduped35 = genieacsApi.dedupeAcsDevices(allDevices);
  return {
    ok: true,
    devices: deduped35.slice(0, limit),
    totalBeforeSlice: deduped35.length,
    truncated: deduped35.length > limit,
    configured: true,
    partial: failedServers.length > 0,
    failedServers
  };
}

async function updateCustomerTag(oldTag, newTag, options = {}) {
  const cleanNew = String(newTag || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(cleanNew)) {
    return { ok: false, message: 'Format ID/Tag tidak valid.' };
  }
  const device = await findDeviceByTag(oldTag);
  if (!device || !device._id) return { ok: false, message: 'Perangkat tidak ditemukan.' };
  // P1-4: tag lama bisa nomor bersama; modem pertama bertag itu
  // belum tentu milik akun ini. Rollback memakai deviceId yang
  // sama persis dengan perangkat yang baru saja diubah.
  const sameDeviceRollback = options && options.deviceId &&
    String(options.deviceId) === String(device._id);
  if (!sameDeviceRollback) {
    const ownGuard = guardDeviceWrite({ token: oldTag, device,
      expectedCustomerId: expectedCustomerIdOf(options),
      action: 'Perubahan ID/Tag modem' });
    if (!ownGuard.ok) return { ok: false, message: ownGuard.message,
      ambiguous: ownGuard.ambiguous === true, ownershipRejected: true };
  }
  // Tag baru tidak boleh sudah menempel di perangkat LAIN.
  const clash = await findDeviceByTag(cleanNew);
  if (clash && clash._id && String(clash._id) !== String(device._id)) {
    return { ok: false, message: 'ID/Tag itu sudah dipakai perangkat pelanggan lain.' };
  }
  
  const server = device._acs_server_id ? genieacsApi.getACSServer(device._acs_server_id) : genieacsApi.getACSServer('legacy');
  if (!server) return { ok: false, message: 'Server ACS tidak ditemukan.' };
  
  const instance = genieacsApi.createAxiosInstance(server);
  
  try {
    const tags = Array.isArray(device._tags)
      ? device._tags.filter((t) => t !== oldTag && t !== cleanNew) : [];
    tags.push(cleanNew);
    await instance.put(
      `/devices/${encodeURIComponent(device._id)}`,
      { _id: device._id, _tags: tags }
    );
    return { ok: true, deviceId: device._id };
  } catch (e) {
    return { ok: false, message: 'Gagal mengubah tag.' };
  }
}

// Portal pelanggan: satu daftar ACS ringan (projection sama
// admin/NOC, cache 30 detik hanya hasil utuh) lalu nilai
// kepemilikan persis. Guard tidak dilonggarkan: hanya modem
// proofOwn tanpa proofOther yang ditampilkan.
function listAllDevicesCached(nowMs) {
  const now = Number(nowMs) || Date.now();
  const age = now - _acsListCache.at;
  // Segar (<30 dtk): pakai cache, nol panggilan ACS.
  if (_acsListCache.result && age < 30000) {
    return Promise.resolve(_acsListCache.result);
  }
  // Basi tapi masih layak (30 dtk-5 mnt): layani SEKARANG,
  // segarkan di latar (paling sering 30 dtk sekali). Refresh
  // portal tidak lagi menunggu daftar 230 modem tiap 30 dtk.
  // Poll ONU membatalkan cache (invalidate) sehingga data
  // sesudah poll tetap dibaca segar, bukan basi ini.
  if (_acsListCache.result && age < 300000) {
    if (!_acsListCache.promise &&
        now - _acsListCache.lastTryAt >= 30000) {
      _acsListCache.lastTryAt = now;
      const promise = listAllDevices(999999).catch((e) => ({
        ok: false, devices: [], configured: true,
        message: e && e.message || 'ACS tidak terjangkau'
      }));
      _acsListCache.promise = promise;
      promise.then((result) => {
        if (_acsListCache.promise === promise) {
          _acsListCache.promise = null;
          if (result && result.ok && !result.partial &&
              !(Array.isArray(result.failedServers) &&
                result.failedServers.length > 0)) {
            _acsListCache.result = result;
            _acsListCache.at = Date.now();
          }
        }
      }, () => {
        if (_acsListCache.promise === promise) {
          _acsListCache.promise = null;
        }
      });
    }
    return Promise.resolve(_acsListCache.result);
  }
  if (_acsListCache.promise) return _acsListCache.promise;
  _acsListCache.lastTryAt = now;
  const promise = listAllDevices(999999).catch((e) => ({
    ok: false, devices: [], configured: true,
    message: e && e.message || 'ACS tidak terjangkau'
  }));
  _acsListCache.promise = promise;
  // Kegagalan/partial tidak disimpan: pemanggil berikutnya
  // mencoba ACS lagi (ACS pulih langsung terbaca). Hasil
  // utuh disimpan sebagai salinan basi-untuk-refresh-latar.
  promise.then((result) => {
    if (_acsListCache.promise === promise) {
      _acsListCache.promise = null;
      if (result && result.ok && !result.partial &&
          !(Array.isArray(result.failedServers) &&
            result.failedServers.length > 0)) {
        _acsListCache.result = result;
        _acsListCache.at = Date.now();
      } else {
        _acsListCache.result = null;
        _acsListCache.at = 0;
      }
    }
  }, () => {
    if (_acsListCache.promise === promise) {
      _acsListCache.promise = null;
      _acsListCache.result = null;
      _acsListCache.at = 0;
    }
  });
  return promise;
}
async function getCustomerDeviceDataForProfile(profile, options = {}) {
  const expectedId = Number(profile && profile.id) || null;
  if (!expectedId) return { deviceData: null, reason: 'not_found' };
  const listed = await listAllDevicesCached();
  const failedServers = listed && Array.isArray(listed.failedServers)
    ? listed.failedServers : [];
  const listPartial = Boolean(listed &&
    (listed.partial || failedServers.length > 0));
  const listMeta = { partial: listPartial, failedServers };
  let rows;
  try { rows = loadCustomerIdentityRows(); }
  catch (_) {
    return { deviceData: null, reason: 'acs_unavailable', ...listMeta };
  }
  const ownRow = rows.find((r) => Number(r.id) === expectedId) || {};
  // Cadangan pencarian langsung identitas pelanggan ini
  // sendiri (PPPoE/tag/serial/MAC/hotspot/nomor unik) bila
  // daftar ACS tidak memuat jalurnya / daftar gagal.
  // Identitas dicoba sejajar terbatas (3 sekaligus) dengan
  // batas waktu keseluruhan: dashboard tanpa modem cocok
  // tidak menggantung berurutan per identitas per server,
  // dan timeout dinyatakan ACS tidak terjangkau, bukan
  // not_found. Hasil hanya diterima bila kepemilikan persis
  // terbukti, guard tidak dilonggarkan.
  const directDeadlineMs = Math.max(50,
    Number(options.directDeadlineMs) || 5000);
  const directConcurrency = Math.max(1, Math.min(6,
    Number(options.directConcurrency) || 3));
  const directOwnDevice = async () => {
    const seenLower = new Set();
    const tokens = [
      ownRow.pppoe_username, profile.pppoe_username,
      ownRow.genieacs_tag, profile.genieacs_tag,
      ownRow.onu_sn, profile.onu_sn,
      ownRow.mac_address, profile.mac_address,
      ownRow.hotspot_username, profile.hotspot_username,
      ownRow.phone, profile.phone
    ].map((v) => String(v || '').trim()).filter((t) => {
      if (!t || seenLower.has(t.toLowerCase())) return false;
      seenLower.add(t.toLowerCase());
      const owners = tokenOwnerIds(t, rows);
      return owners.size === 1 && owners.has(expectedId);
    });
    if (!tokens.length) return { device: null, timedOut: false };
    const searchToken = async (token) => {
      // Varian nomor 62/08 dalam satu query yang sama.
      const clauses = expandTagCandidates(token).flatMap((variant) =>
        DEVICE_IDENTITY_QUERY_KEYS.map((k) => ({ [k]: variant })));
      const found = await searchDevicesAcrossServers(
        { $or: clauses }, true).catch(() => []);
      return (found || []).find((d) => d && d._id &&
        assessDeviceOwnership(d, expectedId, rows).ok) || null;
    };
    const deadline = Date.now() + directDeadlineMs;
    for (let i = 0; i < tokens.length; i += directConcurrency) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { device: null, timedOut: true };
      const batch = tokens.slice(i, i + directConcurrency);
      let timer = null;
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve('__timeout__'), remaining);
      });
      const results = await Promise.race([
        Promise.all(batch.map((t) => searchToken(t).catch(() => null))),
        timedOut
      ]);
      if (timer) clearTimeout(timer);
      if (results === '__timeout__') {
        return { device: null, timedOut: true };
      }
      // Prioritas urutan identitas dipertahankan di dalam
      // batch sejajar.
      const hit = results.find(Boolean);
      if (hit) return { device: hit, timedOut: false };
    }
    return { device: null, timedOut: false };
  };
  const finishOwn = async (base) => {
    const fullTimeoutMs = Math.max(50,
      Number(options.fullDeviceTimeoutMs) || 6000);
    let timer = null;
    const full = await Promise.race([
      fetchFullDevice(base._id).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), fullTimeoutMs);
      })
    ]);
    if (timer) clearTimeout(timer);
    let device = base;
    if (full) {
      // Data penuh konflik kepemilikan TIDAK boleh tampil
      // dari projection: projection bisa melewatkan PPPoE/
      // serial pemilik lain yang data penuh tunjukkan.
      if (String(full._id) !== String(base._id)) {
        return { deviceData: null, reason: 'mismatch', ...listMeta };
      }
      const verdict = assessDeviceOwnership(full, expectedId, rows);
      if (!verdict.ok) {
        return { deviceData: null, ...listMeta,
          reason: verdict.mismatch ? 'mismatch'
            : verdict.ambiguous ? 'ambiguous' : 'unproven' };
      }
      device = full;
    }
    let isPppoeActive = false;
    try {
      const pppoeUser = extractPppoeUser(device);
      if (pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-') {
        const map = await Promise.race([
          activePppoeSessionsMapCached(),
          new Promise(r => setTimeout(() => r(new Map()), 500))
        ]).catch(() => new Map());
        isPppoeActive = map.has(pppoeUser.toLowerCase());
      }
    } catch (_) {}
    return { deviceData: mapDeviceData(device,
      profile.pppoe_username || profile.genieacs_tag || profile.phone || '',
      isPppoeActive), reason: 'ok', ...listMeta };
  };
  if (!listed || !listed.ok) {
    const direct = await directOwnDevice();
    if (direct.device) return finishOwn(direct.device);
    return { deviceData: null, ...listMeta,
      partial: true,
      reason: listed && listed.configured === false
        ? 'acs_unconfigured' : 'acs_unavailable' };
  }
  let sawAmbiguous = false; let sawMismatch = false; let sawAny = false;
  const owned = [];
  for (const device of listed.devices || []) {
    const verdict = assessDeviceOwnership(device, expectedId, rows);
    if (verdict.ok) { owned.push(device); continue; }
    // Hanya catat alasan bila identitas perangkat menyentuh
    // pelanggan ini; modem orang lain bukan alasan portal ini.
    const touches = deviceIdentityTokens(device).some((t) =>
      tokenOwnerIds(t, rows).has(expectedId));
    if (!touches) continue;
    sawAny = true;
    if (verdict.ambiguous) sawAmbiguous = true;
    if (verdict.mismatch) sawMismatch = true;
  }
  if (!owned.length) {
    const direct = await directOwnDevice();
    if (direct.device) return finishOwn(direct.device);
    // Partial/failedServers atau pencarian langsung timeout:
    // ACS tidak terjangkau, bukan not_found/ambigu tebakan.
    if (listPartial || direct.timedOut) {
      return { deviceData: null, reason: 'acs_unavailable',
        ...listMeta, partial: true,
        ...(direct.timedOut ? { timedOut: true } : {}) };
    }
    return { deviceData: null, ...listMeta,
      reason: sawAmbiguous ? 'ambiguous'
        : sawMismatch ? 'mismatch' : sawAny ? 'unproven' : 'not_found' };
  }
  owned.sort((a, b) =>
    (Date.parse(b._lastInform || '') || 0) -
    (Date.parse(a._lastInform || '') || 0));
  return finishOwn(owned[0]);
}


module.exports = {
  findDeviceByTag,
  findDeviceByPppoe,
  fetchFullDevice,
  resolveDeviceToken,
  mapDeviceData,
  extractPppoeUser,
  getCustomerDeviceData,
  getCustomerDeviceDataForProfile,
  searchDevicesAcrossServers,
  fallbackCustomer,
  requestRefresh,
  updateSSID,
  updatePassword,
  normalizeWifiPassword,
  normalizeWifiSsid,
  wifiSsidByteLength,
  validateWifiSsid,
  fiveGSsidFor,
  wifiChangeDedupeKey,
  wifiApplyResult,
  wifiPartialNote,
  requestReboot,
  updateCustomerTag,
  listDevicesWithTags,
  listAllDevices,
  expandTagCandidates,
  findDeviceWithTagVariants,
  phoneFromPnJid,
  normalizePhoneIdDigits,
  tokenOwnerIds,
  assessDeviceOwnership,
  guardDeviceWrite,
  listAllDevicesCached,
  invalidateAcsListCache,
  collectRefreshObjects,
  extractSsid,
  countConnectedUsers,
  dedupeConnectedUsers,
  normalizeRxPowerValue
};
