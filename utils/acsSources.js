'use strict';
/**
 * Satu sumber kebenaran daftar server ACS + ekstraksi RX ONT.
 *
 * Dashboard (customerDeviceService -> config/genieacs.getAllACSServers),
 * NOC (nocService) dan Monitoring (diagnosticsService) dulu masing-masing
 * meniru daftar sumber dengan perilaku berbeda: NOC/Monitoring tidak
 * membaca GENIEACS_URL dari env, tidak punya fallback /api/devices,
 * timeout lebih pendek, dan melewatkan baris genieacs_servers ber-URL
 * "local". Akibatnya Dashboard membaca 227 ONU sedangkan NOC/Monitoring
 * bilang ACS offline. Modul murni ini dipakai bersama agar ketiganya
 * menanyakan sumber yang sama persis.
 */

function normalizeAcsUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}
/**
 * URL penanda ACS bawaan: "local" dan variannya (LOCAL, local/,
 * ./local, local/devices). Baris genieacs_servers/genieacs_url
 * seperti ini BUKAN server eksternal dan tidak pernah boleh
 * menghidupkan proxy bawaan sendiri (audit putaran 21): yang
 * menentukan hanya setting use_builtin_acs.
 */
function isLocalAcsUrl(url) {
  const key = normalizeAcsUrl(url).replace(/^\.\//, '');
  return key === 'local' || key.startsWith('local/');
}
function isTruthySetting(v) { return v === true || v === 'true' || v === 1 || v === '1'; }

/**
 * Daftar sumber ACS terkonfigurasi, urutan sama dengan getAllACSServers:
 * 1. ACS bawaan billing HANYA bila use_builtin_acs aktif. Baris
 *    genieacs_servers ber-URL "local" tidak menghidupkannya dan
 *    tidak tampil sebagai sumber saat bawaan mati; saat bawaan
 *    aktif baris itu terwakili entri builtin (tidak dobel).
 * 2. ACS eksternal genieacs_url (settings, jatuh ke env GENIEACS_URL),
 *    kredensial settings jatuh ke env GENIEACS_USERNAME/PASSWORD.
 *    Nilai "local" di sini bukan URL eksternal, diabaikan.
 * 3. Server tambahan aktif di genieacs_servers, dedupe URL ternormalisasi.
 * Mengembalikan [{ id, name, url, username, password, source }]
 * source: 'builtin' | 'external' | 'multi'. URL bawaan = 'local'.
 */
function resolveAcsSources({ settings = {}, env = {}, extraServers = [] } = {}) {
  const sources = [];
  const seen = new Set();
  const extras = Array.isArray(extraServers) ? extraServers : [];
  if (isTruthySetting(settings.use_builtin_acs)) {
    sources.push({ id: 'builtin', name: 'ACS Bawaan Billing', url: 'local', username: '', password: '', source: 'builtin' });
    seen.add('local');
  }
  const legacyUrl = String(settings.genieacs_url || '').trim() ||
    String(env.GENIEACS_URL || '').trim();
  if (legacyUrl && !isLocalAcsUrl(legacyUrl)) {
    sources.push({
      id: 'legacy', name: 'ACS Eksternal (NBI)', url: legacyUrl.replace(/\/+$/, ''),
      username: String(settings.genieacs_username || env.GENIEACS_USERNAME || ''),
      password: String(settings.genieacs_password || env.GENIEACS_PASSWORD || ''),
      source: 'external'
    });
    seen.add(normalizeAcsUrl(legacyUrl));
  }
  for (const srv of extras) {
    const key = normalizeAcsUrl(srv && srv.url);
    if (!key || seen.has(key) || isLocalAcsUrl(srv && srv.url)) continue;
    seen.add(key);
    sources.push({
      id: srv.id ?? null, name: srv.name || 'ACS Tambahan',
      url: String(srv.url).trim().replace(/\/+$/, ''),
      username: String(srv.username || ''), password: String(srv.password || ''),
      source: 'multi'
    });
  }
  return sources;
}

/** Jalur parameter RX yang sama dengan customerDeviceService.parameterPaths.rxPower. */
const RX_PATHS = [
  'VirtualParameters.RXPower',
  'VirtualParameters.redaman',
  'VirtualParameters.rx_power',
  'VirtualParameters.RxPower',
  'VirtualParameters.rxpower',
  'VirtualParameters.optical_rx_power',
  'VirtualParameters.rxPower',
  'VirtualParameters.opticalRxPower',
  'VirtualParameters.rx',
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
  'Device.Optical.Interface.1.OpticalSignalLevel',
  'Device.XPON.Interface.1.Stats.RXPower'
];

/** Proyeksi NBI bersama: identitas + username/MAC + semua jalur RX. */
const ACS_DEVICE_PROJECTION = [
  '_id', '_lastInform', '_tags', '_deviceId._SerialNumber', 'DeviceID.SerialNumber',
  'VirtualParameters',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Username',
  'Device.PPP.Interface.1.Username', 'Device.PPP.Interface.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.MACAddress',
  'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress',
  'Device.Ethernet.Interface.1.MACAddress',
  ...RX_PATHS.filter(p => !p.startsWith('VirtualParameters.'))
].join(',');

function unwrap(v) {
  let cur = v;
  for (let i = 0; i < 5 && cur && typeof cur === 'object' && '_value' in cur; i++) cur = cur._value;
  return cur;
}
function getPath(obj, path) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, path)) return obj[path];
  let cur = obj;
  for (const part of String(path).split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * Normalisasi nilai RX mentah ke dBm, skala sama persis dengan
 * mapDeviceData Dashboard: -24,5 tetap; -2450 (x100 Huawei/ZTE) -> -24,5;
 * positif (satuan daya mentah) dikonversi rumus Dashboard; 0/65535 = LOS
 * -> null (tidak terbaca, bukan 0 dBm sehat). Di luar -50..0 -> null.
 */
const RX_WEAK_DBM = -25;     // lemah: -27 < rx <= -25 (segar)
const RX_CRITICAL_DBM = -27; // kritis: rx <= -27 (segar)

/** Nilai mentah LOS (kehilangan sinyal optik), bukan RX sehat 0 dBm. */
function isLosRxValue(raw) {
  const v = unwrap(raw);
  if (v === null || v === undefined || v === '') return false;
  if (typeof v === 'string' && /^\s*los\b/i.test(v)) return true;
  const m = String(v).trim().match(/-?\d+(?:[.,]\d+)?/);
  if (!m) return false;
  const num = parseFloat(m[0].replace(',', '.'));
  return Number.isFinite(num) && (num === 0 || num >= 65535 || num <= -65535);
}

/** Satu definisi kelas redaman NOC/briefing/AI: los|critical|weak|ok|unknown. */
function classifyRx(rx, los = false) {
  if (los || isLosRxValue(rx)) return 'los';
  const n = typeof rx === 'number' ? rx : normalizeRxDbm(rx);
  if (n === null || !Number.isFinite(n)) return 'unknown';
  if (n <= RX_CRITICAL_DBM) return 'critical';
  if (n <= RX_WEAK_DBM) return 'weak';
  return 'ok';
}

function normalizeRxDbm(raw) {
  const v = unwrap(raw);
  if (v === null || v === undefined || v === '') return null;
  let num;
  if (typeof v === 'number') num = v;
  else {
    const m = String(v).trim().match(/-?\d+(?:[.,]\d+)?/);
    if (!m) return null;
    num = parseFloat(m[0].replace(',', '.'));
  }
  if (!Number.isFinite(num)) return null;
  let dbm;
  if (num === 0 || num >= 65535) return null; // LOS
  else if (num < 0 && num > -50) dbm = num;
  else if (num <= -1000 && num >= -5000) dbm = num / 100;
  else if (num <= -100 && num >= -999) dbm = num / 10;
  else if (num < 0) return null; // -50..-99 ambigu, jangan jadi RX sehat palsu
  else dbm = 30 + (Math.log10(num * 1e-7) * 10);
  if (!Number.isFinite(dbm) || dbm <= -50 || dbm >= 0) return null;
  return Math.round(dbm * 100) / 100;
}

/**
 * RX + LOS dari satu perangkat ACS bentuk apa pun: NBI bersarang
 * (VirtualParameters/InternetGatewayDevice/Device), params datar ACS
 * bawaan (kunci jalur penuh atau kunci pendek), atau field rx langsung.
 * Nilai RX sah di jalur mana pun menang atas penanda LOS jalur lain;
 * LOS hanya dilaporkan bila tidak ada RX sah sama sekali, agar
 * losCount tidak hilang menjadi "RX belum terbaca" biasa.
 */
function extractRxInfoFromDevice(device) {
  if (!device || typeof device !== 'object') return { rx: null, los: false };
  let losSeen = Boolean(device.los);
  const consider = (raw) => {
    const rx = normalizeRxDbm(raw);
    if (rx !== null) return rx;
    if (isLosRxValue(raw)) losSeen = true;
    return null;
  };
  for (const p of RX_PATHS) {
    const rx = consider(getPath(device, p));
    if (rx !== null) return { rx, los: false };
  }
  const params = device.params && typeof device.params === 'object' ? device.params : null;
  if (params) {
    for (const p of RX_PATHS) {
      const rx = consider(getPath(params, p));
      if (rx !== null) return { rx, los: false };
    }
    for (const k of ['RXPower', 'redaman', 'rx_power', 'RxPower', 'rxpower', 'optical_rx_power', 'rxPower', 'opticalRxPower', 'rx']) {
      const rx = consider(params[k]);
      if (rx !== null) return { rx, los: false };
    }
  }
  const rx = consider(device.rx);
  if (rx !== null) return { rx, los: false };
  return { rx: null, los: losSeen };
}
function extractRxFromDevice(device) {
  return extractRxInfoFromDevice(device).rx;
}

module.exports = {
  normalizeAcsUrl, isLocalAcsUrl, isTruthySetting, resolveAcsSources,
  RX_PATHS, ACS_DEVICE_PROJECTION, normalizeRxDbm, extractRxFromDevice,
  extractRxInfoFromDevice, isLosRxValue, classifyRx,
  RX_WEAK_DBM, RX_CRITICAL_DBM
};
