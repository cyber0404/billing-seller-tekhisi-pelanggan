'use strict';
/**
 * Penjaga audit putaran 32 kelompok TEKNISI/APK.
 *
 * Satu sumber untuk hal-hal yang dulu tersebar dan bocor:
 * 1) Pemetaan perangkat TR-069 -> pelanggan hanya persis
 *    (tag/PPPoE/MAC utuh), ambigu ditolak. Prefix MAC 6
 *    karakter (OUI vendor) TIDAK pernah jadi identitas.
 * 2) Normalisasi path gerbang absen API teknisi (huruf besar,
 *    trailing slash, slash dobel, segmen titik, %XX) agar
 *    sama dengan routing Express yang tidak peka huruf.
 * 3) Validasi WiFi Add-WAN: sandi kosong = keamanan lama
 *    tidak disentuh; WiFi terbuka hanya pilihan eksplisit;
 *    SSID maks 32 byte, sandi 8-63 karakter.
 * 4) Pengiriman task Add-WAN non-builtin ditunggu semua,
 *    kegagalan dilaporkan parsial jujur, instance setengah
 *    jadi dipakai lagi saat retry (idempoten).
 * 7/8) Sidik payload untuk dedupe darurat + ID klien:
 *    ID sama isi beda = konflik, bukan sukses duplikat.
 * 9) Pembaca RX/speedtest laporan selesai menerima field
 *    camelCase pengirim maupun snake_case lama + kolom tiket.
 */
const crypto = require('crypto');

function guardError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

// ── 1) Pemetaan persis perangkat -> pelanggan ─────────────────

/**
 * MAC utuh saja: 12 hex berurutan, pasangan dipisah :/-,
 * atau grup 4 dipisah titik. Bentuk "ABCDEF-123456" (OUI +
 * serial, format deviceId ACS) sengaja BUKAN MAC utuh.
 */
function normalizeMacFull(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  let hex = null;
  // Audit46 #3: slash/Cisco-strip/0x sama MAC utuh.
  if (/^(0x)?[0-9a-fA-F]{12}$/i.test(raw)) hex = raw.replace(/^0x/i, '');
  else if (/^([0-9a-fA-F]{2}[:\-_.\/ ]){5}[0-9a-fA-F]{2}$/.test(raw)) {
    hex = raw.replace(/[:\-_.\/ ]/g, ''); // Audit45 #3 titik/underscore
  } else if (/^([0-9a-fA-F]{4}[._\-]){2}[0-9a-fA-F]{4}$/.test(raw)) {
    hex = raw.replace(/[._\-]/g, '');
  }
  return hex ? hex.toLowerCase() : null;
}

function macVariants(macNorm) {
  if (!macNorm) return [];
  const pairs = macNorm.match(/.{2}/g);
  const quads = macNorm.match(/.{4}/g);
  const forms = [
    macNorm, macNorm.toUpperCase(),
    pairs.join(':'), pairs.join(':').toUpperCase(),
    pairs.join('-'), pairs.join('-').toUpperCase(),
    pairs.join('.'), pairs.join('.').toUpperCase(),
    pairs.join('_'), pairs.join('_').toUpperCase(),
    pairs.join('/'), pairs.join('/').toUpperCase(),
    pairs.join(' '), pairs.join(' ').toUpperCase(),
    quads.join('.'), quads.join('.').toUpperCase(),
    quads.join('_'), quads.join('_').toUpperCase(),
    quads.join('-'), quads.join('-').toUpperCase()
  ];
  return [...new Set(forms)];
}

/**
 * Pelanggan untuk tag perangkat, HANYA pemetaan persis:
 * genieacs_tag / pppoe_username / hotspot_username / onu_sn
 * persis (tidak peka huruf), atau mac_address utuh yang sama.
 * Audit38 #1: definisi ini SATU dengan resolveDeviceCustomer
 * (daftar admin ACS = daftar teknisi = perintah = WA);
 * hotspot/serial yang cocok di daftar tidak boleh ditolak
 * perintah, dan sebaliknya. Lebih dari satu pelanggan cocok
 * (mis. tag A = hotspot B) = ambigu, customer null dan
 * pemanggil wajib menolak. Telepon, ID numerik, prefix MAC,
 * dan potongan apa pun tidak dipakai.
 */
function exactCustomerForDeviceTag(db, tag) {
  const clean = String(tag || '').trim();
  if (!clean || !db || typeof db.prepare !== 'function') {
    return { customer: null, ambiguous: false, matches: [] };
  }
  const mac = normalizeMacFull(clean);
  const variants = macVariants(mac);
  const macSql = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
              LOWER(TRIM(COALESCE(${col}, ''))),
              ':', ''), '-', ''), '.', ''), '_', ''), '/', ''), ' ', '') = ?`; // Audit46 #3
  const buildQuery = (withHotspotSerial) => `
    SELECT * FROM customers
    WHERE LOWER(TRIM(COALESCE(genieacs_tag, ''))) = LOWER(?)
       OR LOWER(TRIM(COALESCE(pppoe_username, ''))) = LOWER(?)
       ${withHotspotSerial ? `OR LOWER(TRIM(COALESCE(hotspot_username, ''))) = LOWER(?)
       OR LOWER(TRIM(COALESCE(onu_sn, ''))) = LOWER(?)` : ''}
       ${variants.length
         ? `OR TRIM(COALESCE(mac_address, '')) IN (${variants.map(() => '?').join(',')})`
         : ''}
       ${mac
         ? `OR ${macSql('genieacs_tag')}
            OR ${macSql('pppoe_username')}
            ${withHotspotSerial ? `OR ${macSql('hotspot_username')}
            OR ${macSql('onu_sn')}` : ''}`
         : ''}
  `;
  const buildParams = (withHotspotSerial) => [
    clean, clean,
    ...(withHotspotSerial ? [clean, clean] : []),
    ...variants,
    ...(mac ? (withHotspotSerial
      ? [mac, mac, mac, mac] : [mac, mac]) : [])
  ];
  let rows;
  try {
    rows = db.prepare(buildQuery(true)).all(...buildParams(true));
  } catch (e) {
    // DB lama sebelum kolom hotspot_username/onu_sn ada:
    // definisi lama tetap jalan, bukan error perintah.
    if (!/no such column/i.test(String(e && e.message || e))) throw e;
    rows = db.prepare(buildQuery(false)).all(...buildParams(false));
  }
  // Verifikasi ulang di JS: MAC tersimpan bentuk lain yang
  // kebetulan lolos SQL tidak dihitung; identitas wajib persis.
  const lower = clean.toLowerCase();
  const exactHit = (v) => String(v || '').trim() !== '' &&
    String(v || '').trim().toLowerCase() === lower;
  const matches = (rows || []).filter((r) => {
    const macHit = mac !== null && normalizeMacFull(r.mac_address) === mac;
    // Tag/PPPoE/hotspot/serial yang sendirinya berbentuk MAC
    // format lain adalah identitas MAC yang sama.
    const fieldMacHit = mac !== null &&
      [r.genieacs_tag, r.pppoe_username, r.hotspot_username, r.onu_sn]
        .some((v) => normalizeMacFull(v) === mac);
    return exactHit(r.genieacs_tag) || exactHit(r.pppoe_username) ||
      exactHit(r.hotspot_username) || exactHit(r.onu_sn) ||
      macHit || fieldMacHit;
  });
  const byId = new Map(matches.map((r) => [Number(r.id), r]));
  const unique = [...byId.values()];
  if (unique.length !== 1) {
    return { customer: null, ambiguous: unique.length > 1, matches: unique };
  }
  return { customer: unique[0], ambiguous: false, matches: unique };
}

/**
 * Audit36 #5 + Audit37 #8: SATU definisi mapping modem untuk
 * daftar perangkat, perintah teknisi, dan WA. Semua identitas
 * perangkat yang dipakai perintah (username PPPoE modem, tag
 * ACS, deviceId ACS, MAC) dicocokkan persis tidak peka huruf
 * ke genieacs_tag/pppoe_username/hotspot_username pelanggan
 * (Audit37 integrasi: hotspot ikut agar admin ACS tidak
 * menebak jalur lain), dan MAC utuh
 * (normalizeMacFull, bukan prefix OUI) ke mac_address.
 * Tepat satu pelanggan = cocok; lebih dari satu (mis. tag =
 * MAC pelanggan A tetapi PPPoE/tag pelanggan B, atau MAC sama
 * di dua pelanggan) = mapping belum cocok, tidak ditebak dan
 * daftar tidak boleh menampilkan pemilik yang berbeda dari
 * yang ditolak perintah.
 */
function resolveDeviceCustomer(customers,
    { pppoeUsername = '', tags = [], deviceId = '',
      macAddress = '', macAddresses = [], identities = [] } = {}) {
  const list = Array.isArray(customers) ? customers : [];
  const rawIdentities = [
    pppoeUsername, deviceId, macAddress,
    ...(Array.isArray(macAddresses) ? macAddresses : [macAddresses]),
    ...(Array.isArray(tags) ? tags : [tags]),
    ...(Array.isArray(identities) ? identities : [identities])
  ].map((t) => String(t || '').trim())
    .filter((t) => t && t !== '-' && t.toLowerCase() !== 'n/a');
  const identitySet = new Set(
    rawIdentities.map((t) => t.toLowerCase()));
  const macSet = new Set(rawIdentities
    .map((t) => normalizeMacFull(t)).filter(Boolean));
  const matches = new Map();
  for (const c of list) {
    // Audit38 #1: serial ONU pelanggan (onu_sn) identitas
    // persis yang sama dengan tag/PPPoE/hotspot; serial
    // perangkat diteruskan pemanggil lewat identities.
    const fields = [c.pppoe_username, c.hotspot_username,
      c.genieacs_tag, c.onu_sn];
    const exactHit = fields.some((v) => {
      const key = String(v || '').trim().toLowerCase();
      return key && identitySet.has(key);
    });
    const cMac = normalizeMacFull(c.mac_address);
    const fieldMacHit = fields.some((v) => {
      const m = normalizeMacFull(v);
      return m && macSet.has(m);
    });
    if (exactHit || (cMac && macSet.has(cMac)) || fieldMacHit) {
      matches.set(Number(c.id), c);
    }
  }
  const unique = [...matches.values()];
  if (unique.length === 1) {
    return { customer: unique[0], ambiguous: false,
      mappingStatus: 'cocok' };
  }
  if (unique.length > 1) {
    return { customer: null, ambiguous: true, matches: unique,
      mappingStatus: 'mapping belum cocok',
      message: 'Mapping belum cocok: username/tag/MAC sama dipakai ' +
        'lebih dari satu pelanggan; tidak ditebak.' };
  }
  return { customer: null, ambiguous: false,
    mappingStatus: 'belum terikat' };
}

/**
 * Audit38 #1: MAC + serial perangkat ACS dibaca dari jalur
 * yang sama di semua daftar (admin ACS, teknisi web, API).
 * Projection pemanggil wajib meminta jalur MAC ini; nilai
 * hanya diterima bila MAC utuh (bukan prefix OUI).
 */
const ACS_DEVICE_MAC_PATHS = [
  'VirtualParameters.MACAddress', 'VirtualParameters.MacAddress',
  'VirtualParameters.macAddress', 'VirtualParameters.mac_address',
  'VirtualParameters.WANMAC', 'VirtualParameters.WanMac',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.MACAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.MACAddress',
  'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress',
  'Device.Ethernet.Interface.1.MACAddress'
];
function devicePathValue(device, path) {
  let cur = device;
  for (const part of String(path).split('.')) {
    if (!cur || typeof cur !== 'object') return '';
    cur = cur[part];
  }
  const v = nestedValue(cur);
  return v === null || v === undefined ? '' : String(v).trim();
}
function deviceMacAddresses(device) {
  // Audit39 #7: SEMUA MAC utuh berbeda perangkat (WAN/LAN/
  // virtual) dikumpulkan. Dua MAC milik dua pelanggan =
  // mapping ambigu, bukan MAC pertama menang diam-diam.
  if (!device || typeof device !== 'object') return [];
  const seen = new Map();
  const add = (raw) => {
    const norm = normalizeMacFull(raw);
    if (norm && !seen.has(norm)) seen.set(norm, String(raw).trim());
  };
  for (const raw of [device.mac_address, device.macAddress, device.mac,
      ...(Array.isArray(device.mac_addresses) ? device.mac_addresses : []),
      ...(Array.isArray(device.macAddresses) ? device.macAddresses : [])]) {
    add(raw);
  }
  for (const path of ACS_DEVICE_MAC_PATHS) {
    add(devicePathValue(device, path));
  }
  return [...seen.values()];
}
function deviceMacAddress(device) {
  return deviceMacAddresses(device)[0] || '';
}
// Audit40 #5: semua username PPPoE + serial terbaca dari
// jalur yang sama; konflik antar jalur menunjuk pelanggan
// berbeda = ambigu di resolveDeviceCustomer, bukan yang
// pertama menang.
const ACS_DEVICE_PPPOE_PATHS = [
  'VirtualParameters.pppoeUsername2',
  'VirtualParameters.pppoeUsername',
  'VirtualParameters.pppUsername',
  'VirtualParameters.PPPoEUser',
  'VirtualParameters.pppoe_username',
  'VirtualParameters.PPPoEUsername',
  'VirtualParameters.Username',
  'VirtualParameters.username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Username',
  // Semua pelanggan: modem bisa WANDevice/WANConnection lain.
  ...[1, 2, 3].flatMap((w) => [1, 2, 3].flatMap((c) => [1, 2].map((n) =>
    `InternetGatewayDevice.WANDevice.${w}.WANConnectionDevice.${c}.WANPPPConnection.${n}.Username`))),
  'Device.PPP.Interface.1.Username',
  'Device.PPP.Interface.2.Username'
];
function devicePppoeUsernames(device) {
  if (!device || typeof device !== 'object') return [];
  const seen = new Map();
  const add = (raw) => {
    const v = String(raw || '').trim();
    if (v && v !== '-' && v.toLowerCase() !== 'n/a' &&
        !seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v);
  };
  for (const raw of [device.pppoeUsername, device.pppoe_username,
      device.pppoe_user, device.pppoeUser, device.username,
      ...(Array.isArray(device.pppoeUsernames)
        ? device.pppoeUsernames : [])]) add(raw);
  for (const path of ACS_DEVICE_PPPOE_PATHS) {
    add(devicePathValue(device, path));
  }
  return [...seen.values()];
}
function deviceSerialNumbers(device) {
  if (!device || typeof device !== 'object') return [];
  const seen = new Map();
  const add = (raw) => {
    const v = String(raw || '').trim();
    if (v && v !== '-' && v.toLowerCase() !== 'n/a' &&
        !seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v);
  };
  for (const raw of [device.serialNumber, device.serial_number,
      device.serial, device.sn,
      ...(Array.isArray(device.serials) ? device.serials : [])]) add(raw);
  for (const path of ['_deviceId._SerialNumber',
      'DeviceID.SerialNumber',
      'InternetGatewayDevice.DeviceInfo.SerialNumber',
      'Device.DeviceInfo.SerialNumber']) {
    add(devicePathValue(device, path));
  }
  return [...seen.values()];
}
function deviceSerialNumber(device) {
  if (!device || typeof device !== 'object') return '';
  const direct = [device.serialNumber, device.serial_number,
    device.serial, device.sn]
    .map((v) => String(v || '').trim())
    .find((v) => v && v !== '-' && v.toLowerCase() !== 'n/a');
  if (direct) return direct;
  for (const path of ['_deviceId._SerialNumber',
      'DeviceID.SerialNumber',
      'InternetGatewayDevice.DeviceInfo.SerialNumber',
      'Device.DeviceInfo.SerialNumber']) {
    const v = devicePathValue(device, path);
    if (v && v !== '-' && v.toLowerCase() !== 'n/a') return v;
  }
  return '';
}

// ── 2) Gerbang absen: normalisasi path ────────────────────────

function normalizeTechPath(rawPath) {
  let p = String(rawPath || '');
  try { p = decodeURIComponent(p); } catch (_) { /* % rusak: biarkan */ }
  p = p.replace(/\\/g, '/');
  const segments = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { segments.pop(); continue; }
    segments.push(seg.toLowerCase());
  }
  return '/' + segments.join('/');
}

/**
 * isTech: path API teknisi. exempt: bebas gerbang absen
 * (login, absensi, darurat, laporan harian sesi, sync, stop GPS, event
 * monitoring baca-saja) — daftar sama seperti sebelumnya,
 * hanya pencocokannya kini sesudah normalisasi.
 */
function techPathGate(rawPath, method) {
  const p = normalizeTechPath(rawPath);
  const isTechPath = p === '/app/tech' || p.startsWith('/app/tech/') ||
    p === '/tech' || p.startsWith('/tech/');
  if (!isTechPath) return { path: p, isTechPath: false, exempt: false };
  if (p === '/tech/login' || p === '/app/tech/attendance' ||
      p.startsWith('/app/tech/attendance/')) {
    return { path: p, isTechPath: true, exempt: true, authOnly: false };
  }
  // v188 (Imam: absensi tidak boleh di-skip): chat admin dan
  // chat pelanggan TIDAK lagi bebas gerbang — belum absen /
  // sudah pulang tidak bisa membaca/membalas chat. Laporan
  // harian bebas gerbang global tetapi handler-nya sendiri
  // hanya mengizinkan sesi absen hari ini / sesi kemarin
  // belum pulang (jalan keluar absen pulang, bukan skip).
  // Tetap bebas: darurat massal, event monitoring baca-saja,
  // sync per-operasi, stop GPS, logout.
  const exempt = p === '/app/tech/emergency' ||
    (String(method || '').toUpperCase() === 'GET' &&
      (p === '/app/tech/monitoring/events' ||
       p === '/app/tech/monitoring/events/history')) ||
    p === '/app/tech/daily-report' ||
    p === '/app/tech/sync' || p === '/app/tech/sync/status' ||
    p === '/app/tech/logout' || p === '/tech/logout' ||
    p === '/app/tech/location/stop';
  return { path: p, isTechPath: true, exempt, authOnly: exempt };
}

// ── 3) WiFi Add-WAN ───────────────────────────────────────────

function toBoolLoose(v) {
  // Audit44 #12: alias boolean sama guard lain; 'false' mati.
  return v === true || v === 1 ||
    ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't']
      .includes(String(v || '').trim().toLowerCase());
}

function wifiOpenFlag(body, band) {
  const b = body || {};
  const keys = band === '5'
    ? ['wifiOpen5', 'wifi_open_5', 'openWifi5', 'wifiOpen5g', 'wifi_open_5g']
    : ['wifiOpen24', 'wifi_open_24', 'openWifi24', 'wifiOpen2g', 'wifi_open_2g', 'wifi_open_2_4'];
  if (keys.some((k) => toBoolLoose(b[k]))) return true;
  const sec = String((band === '5'
    ? (b.wifiSecurity5 ?? b.wifi_security_5 ?? b.security5)
    : (b.wifiSecurity24 ?? b.wifi_security_24 ?? b.security24)) || '').trim().toLowerCase().replace(/[.!]+$/, ''); // Audit46 #10
  if (['open', 'none', 'terbuka', 'tanpa_sandi', 'tanpa-sandi', 'tanpa sandi',
      'tanpa password', 'no password', 'open network', 'bebas'].includes(sec)) { // Audit45 #12
    return true;
  }
  // Pilihan terbuka menyeluruh hanya bila dinyatakan eksplisit.
  return toBoolLoose(b.wifiOpen ?? b.wifi_open ?? b.openWifi);
}

function normalizeWifiPass(value) {
  return String(value ?? '').replace(/[\r\n\t]+/g, '').trim();
}

function validateWifiBand(label, ssidRaw, passRaw, open) {
  const ssid = String(ssidRaw || '').trim();
  const pass = normalizeWifiPass(passRaw);
  if (!ssid && !pass && !open) return { ssid: '', pass: '', open: false };
  if (!ssid) {
    throw guardError(400,
      `SSID WiFi ${label} wajib diisi bila sandi/pilihan terbuka diisi.`);
  }
  if (Buffer.byteLength(ssid, 'utf8') > 32) {
    throw guardError(400,
      `SSID WiFi ${label} maksimal 32 byte (sekarang ${Buffer.byteLength(ssid, 'utf8')} byte). Pendekkan nama WiFi.`);
  }
  if (open && pass) {
    throw guardError(400,
      `WiFi ${label} bertentangan: dipilih terbuka tanpa sandi tetapi sandi juga diisi. Pilih salah satu.`);
  }
  if (pass && (pass.length < 8 || pass.length > 63)) {
    throw guardError(400,
      `Sandi WiFi ${label} wajib 8-63 karakter, atau kosongkan bila sandi lama tidak diganti.`);
  }
  return { ssid, pass, open: Boolean(open) };
}

/**
 * Hasil kanonis untuk kedua band. configureWifi mati = tidak
 * ada yang diubah/dicek. Sandi kosong + tidak terbuka =
 * pass '' yang berarti "jangan sentuh keamanan lama".
 */
function validateAddWanWifi(body = {}) {
  if (!toBoolLoose(body.configureWifi ?? body.configure_wifi ??
      body.configWifi ?? body.enableWifi ?? body.aturWifi)) { // Audit45 #12
    return {
      configureWifi: false,
      wifiSsid24: '', wifiPass24: '', wifiOpen24: false,
      wifiSsid5: '', wifiPass5: '', wifiOpen5: false
    };
  }
  // Audit44 #12: alias snake_case SSID/sandi sama camelCase.
  const band24 = validateWifiBand('2,4GHz',
    body.wifiSsid24 ?? body.wifi_ssid_24 ?? body.wifiSsid2g ??
      body.ssid24 ?? body.ssid_24 ?? body.wifi_ssid24 ??
      body.ssid_2_4 ?? body.ssid24g, // Audit46 #10
    body.wifiPass24 ?? body.wifi_pass_24 ?? body.wifiPass2g ??
      body.password24 ?? body.wifi_password_24 ?? body.pass24 ??
      body.sandi24,
    wifiOpenFlag(body, '24'));
  const band5 = validateWifiBand('5GHz',
    body.wifiSsid5 ?? body.wifi_ssid_5 ?? body.wifiSsid5g ??
      body.ssid5 ?? body.ssid_5 ?? body.wifi_ssid5 ?? body.ssid_5g,
    body.wifiPass5 ?? body.wifi_pass_5 ?? body.wifiPass5g ??
      body.password5 ?? body.wifi_password_5 ?? body.pass5 ??
      body.sandi5,
    wifiOpenFlag(body, '5')); // Audit45 #12 alias SSID/sandi
  return {
    configureWifi: true,
    wifiSsid24: band24.ssid, wifiPass24: band24.pass, wifiOpen24: band24.open,
    wifiSsid5: band5.ssid, wifiPass5: band5.pass, wifiOpen5: band5.open
  };
}

/**
 * Parameter TR-069 satu band. Keamanan HANYA disentuh bila
 * sandi baru diisi (11i/PSK/AES) atau terbuka dipilih
 * eksplisit (BeaconType None). Sandi kosong biasa = hanya
 * SSID yang dikirim, keamanan lama utuh.
 */
const WLAN_ENABLE_FIELDS = ['Enable', 'X_HW_Enable', 'X_ZTE_Enable',
  'X_CMCC_Enable', 'X_CT-COM_Enable', 'X_CU_Enable', 'X_FH_Enable'];
function wifiBandParamValues(index, ssid, pass, open, enableSlot = false,
    enableFields = ['Enable']) {
  const base = `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${index}`;
  const values = [];
  // Audit39 #6: slot Enable=false wajib dinyalakan eksplisit;
  // SSID saja membuat WiFi tetap mati walau dilaporkan sukses.
  // Audit41 #7: field Enable VENDOR yang terbaca di slot
  // (X_HW_Enable=false dsb.) ikut dinyalakan; hanya Enable
  // baku true tidak membuktikan WiFi menyala di modem itu.
  if (enableSlot) {
    const fields = [...new Set(['Enable', ...(enableFields || [])]
      .filter((f) => WLAN_ENABLE_FIELDS.includes(f)))];
    for (const field of fields) {
      values.push([`${base}.${field}`, true, 'xsd:boolean']);
    }
  }
  values.push([`${base}.SSID`, ssid, 'xsd:string']);
  if (pass) {
    values.push(
      [`${base}.BeaconType`, '11i', 'xsd:string'],
      [`${base}.IEEE11iAuthenticationMode`, 'PSKAuthentication', 'xsd:string'],
      [`${base}.IEEE11iEncryptionModes`, 'AESEncryption', 'xsd:string'],
      [`${base}.WPAAuthenticationMode`, 'PSKAuthentication', 'xsd:string'],
      [`${base}.PreSharedKey.1.PreSharedKey`, pass, 'xsd:string'],
      [`${base}.PreSharedKey.1.KeyPassphrase`, pass, 'xsd:string'],
      [`${base}.KeyPassphrase`, pass, 'xsd:string']
    );
  } else if (open) {
    values.push(
      [`${base}.BeaconType`, 'None', 'xsd:string'],
      [`${base}.BasicEncryptionModes`, 'None', 'xsd:string'],
      [`${base}.BasicAuthenticationMode`, 'None', 'xsd:string']
    );
  }
  return values;
}

/**
 * Audit37 #5: band slot WLAN dibaca dari parameter modem
 * (OperatingFrequencyBand/FrequencyBand, Standard, Channel)
 * pada slot 1-8, bukan ditebak dari nomor slot saja. Slot 1
 * bisa saja 5GHz dan slot 2/3 2,4GHz pada modem tertentu;
 * menulis SSID 2,4 ke slot 5GHz (atau sebaliknya) adalah
 * konfigurasi salah yang dulu dilaporkan sukses penuh.
 * Band tidak terbaca sama sekali hanya boleh memakai slot
 * utama konvensional 1 (2,4GHz) / 5 (5GHz) demi modem lama
 * yang ACS-nya hanya menyimpan SSID; slot lain tanpa band
 * terbaca tidak ditebak. Kembalikan null bila belum terbaca.
 */
function wlanSlotBand(slot) {
  if (!slot || typeof slot !== 'object') return null;
  const read = (...names) => {
    for (const name of names) {
      const v = nestedValue(slot[name]);
      if (v !== null && v !== undefined && String(v).trim() !== '') {
        return String(v).trim();
      }
    }
    return '';
  };
  // Audit38 #2: channel definitif menang atas label band/
  // Standard yang bertentangan (channel 6 tidak mungkin
  // 5GHz, channel 36 tidak mungkin 2,4GHz).
  const channelRaw = read('Channel', 'X_HW_Channel', 'X_ZTE_Channel');
  const channel = /^\d+$/.test(channelRaw) ? Number(channelRaw) : NaN; // Audit44 #12
  if (Number.isInteger(channel) && channel >= 1 && channel <= 14) {
    return '24';
  }
  if (Number.isInteger(channel) && channel >= 32 && channel <= 177) {
    return '5';
  }
  const bandText = read('OperatingFrequencyBand', 'FrequencyBand',
    'X_HW_OperatingFrequencyBand', 'X_ZTE_OperatingFrequencyBand',
    'Band').toLowerCase().replace(',', '.');
  if (/5\s*ghz|5g\b/.test(bandText)) return '5';
  if (/2\.4\s*ghz|2\.4g\b/.test(bandText)) return '24';
  const standard = read('Standard', 'X_HW_Standard')
    .toLowerCase().replace(/802\.11/g, '');
  if (standard) {
    // Token PERSIS saja: 'ax' bukan 'a' dan 'be' bukan 'b'
    // (ax/be/n ada di dua band, sendirian tidak membuktikan
    // band apa pun). Bentuk gabungan tanpa pemisah seperti
    // 'bgn'/'an'/'acax' dipecah per token standar yang
    // dikenal, bukan dicari substring-nya.
    let tokens = standard.split(/[^a-z]+/).filter(Boolean);
    const known = ['be', 'ax', 'ac', 'a', 'b', 'g', 'n'];
    tokens = tokens.flatMap((token) => {
      if (known.includes(token)) return [token];
      const parts = [];
      let rest = token;
      while (rest) {
        const hit = known.find((k) => rest.startsWith(k));
        if (!hit) return [token];
        parts.push(hit);
        rest = rest.slice(hit.length);
      }
      return parts;
    });
    const has = (t) => tokens.includes(t);
    // a/ac hanya 5GHz; b/g hanya 2,4GHz. Bila keduanya ada
    // (label rusak/dual), tidak ditebak.
    const only5 = has('ac') || has('a');
    const only24 = has('b') || has('g');
    if (only5 && !only24) return '5';
    if (only24 && !only5) return '24';
  }
  return null;
}

/**
 * Semua parameter WiFi Add-WAN. Band yang diminta tetapi
 * slotnya tidak ada/bandnya tidak terbaca dinyatakan
 * missingBands + partial jujur; pemanggil wajib melaporkan
 * SEBAGIAN, bukan sukses penuh.
 */
function addWanWifiParamValues(wlanConfig, wifi) {
  const values = [];
  const verifyNames = [];
  const appliedBands = [];
  const missingBands = [];
  const enableBands = [];
  const unknownEnableBands = [];
  const slots = { band24: null, band5: null };
  if (!wifi || !wifi.configureWifi) {
    return { values, verifyNames, appliedBands, missingBands,
      enableBands, unknownEnableBands, slots, partial: false };
  }
  const wlanObj = wlanConfig || {};
  const readable = {};
  for (let i = 1; i <= 8; i++) {
    if (wlanObj[String(i)]) readable[i] = wlanSlotBand(wlanObj[String(i)]);
  }
  const slotEnable = (i) => {
    // Audit40 #8: semua field Enable vendor dibaca. Ada yang
    // false = mati; konflik true/false atau nilai tak
    // terbaca = tidak diketahui (null), bukan dianggap
    // menyala. Hanya semua terbaca true = menyala.
    const slot = wlanObj[String(i)] || {};
    const states = [];
    for (const name of WLAN_ENABLE_FIELDS) {
      if (!(name in slot)) continue;
      const raw = nestedValue(slot[name]);
      if (raw === true || raw === 1 ||
          /^(true|1|yes|ya|on|aktif)$/i.test(String(raw ?? '').trim())) states.push(true);
      else if (raw === false || raw === 0 ||
          /^(false|0|no|tidak|off|nonaktif)$/i.test(String(raw ?? '').trim())) states.push(false);
      else states.push(null);
    }
    if (!states.length || states.includes(null)) return null;
    if (states.includes(false) && states.includes(true)) return null;
    return states[0];
  };
  const pickSlot = (band, preference, fallbackIndex) => {
    // Slot band sama yang sudah menyala didahulukan; slot
    // mati hanya dipakai bila tidak ada yang menyala, lalu
    // dinyalakan eksplisit di bawah (Audit39 #6).
    // Menyala terbukti didahulukan atas tak terbaca, tak
    // terbaca atas mati.
    for (const wanted of [true, null, false]) {
      for (const i of preference) {
        if (readable[i] === band && slotEnable(i) === wanted) {
          return String(i);
        }
      }
    }
    // Fallback modem lama: slot utama ada dan bandnya tidak
    // terbaca (bukan terbaca band lawan).
    if (wlanObj[String(fallbackIndex)] &&
        readable[fallbackIndex] === null) {
      return String(fallbackIndex);
    }
    return null;
  };
  const plan = [
    { band: '24', label: '2,4GHz', ssid: wifi.wifiSsid24,
      pass: wifi.wifiPass24, open: wifi.wifiOpen24,
      slot: pickSlot('24', [1, 2, 3, 4, 5, 6, 7, 8], 1) },
    { band: '5', label: '5GHz', ssid: wifi.wifiSsid5,
      pass: wifi.wifiPass5, open: wifi.wifiOpen5,
      slot: pickSlot('5', [5, 6, 7, 8, 1, 2, 3, 4], 5) }
  ];
  for (const item of plan) {
    if (!item.ssid) continue;
    if (!item.slot) {
      missingBands.push(item.label);
      continue;
    }
    slots[item.band === '24' ? 'band24' : 'band5'] = item.slot;
    appliedBands.push(item.label);
    const enableState = slotEnable(item.slot);
    const needsEnable = enableState !== true;
    if (enableState === false) enableBands.push(item.label);
    if (enableState === null) unknownEnableBands.push(item.label);
    // Enable mati ATAU tak terbaca: perintah menyalakan +
    // verifikasi Enable ikut dikirim. Task/verifikasi gagal
    // = SEBAGIAN di pemanggil, bukan sukses penuh.
    const slotObj = wlanObj[String(item.slot)] || {};
    const enableFields = WLAN_ENABLE_FIELDS
      .filter((field) => field in slotObj);
    values.push(...wifiBandParamValues(item.slot,
      item.ssid, item.pass, item.open, needsEnable, enableFields));
    verifyNames.push(
      `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${item.slot}.SSID`);
    if (needsEnable) {
      // Verifikasi semua field Enable yang ditulis, bukan
      // hanya Enable baku.
      for (const field of [...new Set(['Enable', ...enableFields])]) {
        verifyNames.push(
          `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${item.slot}.${field}`);
      }
    }
  }
  return { values, verifyNames, appliedBands, missingBands,
    enableBands, unknownEnableBands, slots,
    partial: missingBands.length > 0 };
}

// ── 4) Add-WAN non-builtin: tunggu semua + retry idempoten ───

function nestedValue(node) {
  let cur = node;
  while (cur && typeof cur === 'object' && '_value' in cur) cur = cur._value;
  return (cur && typeof cur === 'object') ? null : cur;
}

/**
 * Instance WAN yang boleh dipakai lagi saat retry:
 * - koneksi PPPoE dengan username sama persis (WAN yang sama,
 *   parameter ditulis ulang, bukan instance baru);
 * - Audit37 #6: koneksi PPPoE setengah jadi username kosong
 *   (addObject WAN + koneksi sukses, parameter inti gagal
 *   sebelum Username tertulis) HANYA bila tunggal dan aman:
 *   password/IP eksternal kosong, uptime nol/kosong, tipe
 *   koneksi kosong/IP_Routed/PPPoE_Routed, dan VLAN yang
 *   terbaca tidak bertentangan dengan VLAN retry. Lebih dari
 *   satu kandidat kosong = ambigu, tidak ditebak;
 * - instance kosong setengah jadi (addObject pertama sukses,
 *   koneksi belum terbentuk);
 * - bridge dengan VLAN sama persis pada field VLAN mana pun.
 * Tidak ada = null, pemanggil membuat instance berikutnya.
 */
/**
 * Audit38 #3: keamanan WAN kosong/retry dibaca dari SEMUA
 * field vendor, bukan hanya nama baku. VLAN vendor mana pun
 * (X_HW_/X_ZTE_/X_CMCC_/X_CT-COM_/X_CU_/X_FH_ dsb.) yang
 * bertentangan, ServiceList vendor berisi layanan lain
 * (VOIP/IPTV/OTHER), mode WAN vendor lawan, atau status
 * koneksi yang menunjukkan hidup/tidak dikenal = gagal
 * tertutup (tidak dipakai ulang), bukan ditebak setengah
 * jadi milik retry ini.
 */
function wanVendorSafety(conn, parsedVlan, mode) {
  const entries = Object.entries(conn || {})
    .map(([name, node]) => [name, nestedValue(node)])
    .filter(([, v]) => v !== null && v !== undefined &&
      String(v).trim() !== '');
  const wantedVlan = Number(parsedVlan) || 0;
  const readVlans = [];
  let vlanMarkOn = false;
  for (const [name, value] of entries) {
    const key = String(name);
    if (/servicelist$/i.test(key)) {
      const services = String(value).toUpperCase()
        .split(/[,;]/).map((x) => x.trim()).filter(Boolean);
      if (!services.every((x) =>
        ['INTERNET', 'TR069'].includes(x))) return false;
      continue;
    }
    if (/wanmode$/i.test(key)) {
      const wanMode = String(value).trim().toUpperCase();
      const okMode = mode === 'pppoe'
        ? ['WAN_PPPOE', 'PPPOE', 'WAN_ROUTE', 'ROUTE'].includes(wanMode)
        : ['WAN_BRIDGE', 'BRIDGE', 'WAN_BRIDGED', 'BRIDGED']
          .includes(wanMode);
      if (!okMode) return false;
      continue;
    }
    if (/(connectionstatus|connectstatus|pppoestatus|wanstatus)$/i
        .test(key) || key === 'Status') {
      const status = String(value).trim().toLowerCase()
        .replace(/[\s-]+/g, '_');
      // Hanya status mati/belum terkonfigurasi yang aman.
      // Connected/Connecting/Authenticating/Up dan status
      // tak dikenal semuanya gagal tertutup.
      if (!['disconnected', 'unconfigured', 'disabled',
            'not_connected', 'down', 'idle'].includes(status)) {
        return false;
      }
      continue;
    }
    if (/vlan/i.test(key)) {
      if (/mark$/i.test(key) &&
          !/vlanidmark$/i.test(key)) {
        // X_HW_VLANMark boolean: penanda VLAN aktif.
        if (value === true || value === 1 ||
            /^(true|1|yes|on)$/i.test(String(value).trim())) {
          vlanMarkOn = true;
        }
        continue;
      }
      if (/mode$/i.test(key)) {
        // VLANMode/X_CMCC_VLANMode: 0 mati, selain itu aktif.
        const modeNum = Number(value);
        if (Number.isFinite(modeNum) && modeNum !== 0) {
          vlanMarkOn = true;
        } else if (!Number.isFinite(modeNum) &&
            !/^(off|disable|disabled|none)$/i
              .test(String(value).trim())) {
          return false;
        }
        continue;
      }
      const vlan = Number(value);
      if (!Number.isInteger(vlan) || vlan < 0 || vlan > 4094) {
        return false;
      }
      if (vlan > 0) readVlans.push(vlan);
    }
  }
  // VLAN terbaca wajib sama persis dengan retry; retry tanpa
  // VLAN tidak boleh menimpa WAN yang sudah ber-VLAN.
  if (readVlans.some((n) => n !== wantedVlan)) return false;
  // Penanda VLAN aktif tanpa angka VLAN yang sama terbaca =
  // keadaan vendor belum jelas, gagal tertutup.
  if (vlanMarkOn && !readVlans.length) return false;
  return true;
}
function findReusableWanInstance(wanConnObj, { mode, pppoeUser, parsedVlan } = {}) {
  const obj = wanConnObj && typeof wanConnObj === 'object' ? wanConnObj : {};
  const keys = Object.keys(obj).map(Number)
    .filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => b - a);
  const connType = mode === 'pppoe' ? 'WANPPPConnection' : 'WANIPConnection';
  const wantedUser = String(pppoeUser || '').trim().toLowerCase();
  let emptyInstance = null;
  const blankPppoe = [];
  for (const key of keys) {
    const node = obj[String(key)] || {};
    const conns = node[connType] && typeof node[connType] === 'object'
      ? node[connType] : null;
    const connKeys = conns ? Object.keys(conns)
      .filter((k) => /^\d+$/.test(k)) : [];
    if (!connKeys.length) {
      const otherType = connType === 'WANPPPConnection'
        ? 'WANIPConnection' : 'WANPPPConnection';
      const other = node[otherType] && typeof node[otherType] === 'object'
        ? Object.keys(node[otherType]).filter((k) => /^\d+$/.test(k)) : [];
      if (!other.length && emptyInstance === null) emptyInstance = key;
      continue;
    }
    for (const ck of connKeys) {
      const conn = conns[ck] || {};
      if (mode === 'pppoe' && wantedUser) {
        const user = String(nestedValue(conn.Username) || '').trim().toLowerCase();
        if (user && user === wantedUser) {
          return { instance: key, connectionInstance: Number(ck),
            hasConnection: true, reason: 'username-sama' };
        }
        if (!user) {
          const text = (name) =>
            String(nestedValue(conn[name]) || '').trim();
          const connTypeText = text('ConnectionType');
          const uptime = Number(nestedValue(conn.Uptime));
          const safeBlank =
            !text('Password') &&
            !text('ExternalIPAddress') &&
            (!Number.isFinite(uptime) || uptime === 0) &&
            (!connTypeText ||
              /^(ip|pppoe)_routed$/i.test(connTypeText)) &&
            wanVendorSafety(conn, parsedVlan, 'pppoe');
          if (safeBlank) {
            blankPppoe.push({ instance: key,
              connectionInstance: Number(ck), hasConnection: true,
              reason: 'pppoe-setengah-jadi-username-kosong' });
          }
        }
      }
      if (mode !== 'pppoe' && parsedVlan) {
        // Bridge dipakai ulang hanya bila SATU field VLAN
        // sama dan tidak ada field vendor lain yang
        // bertentangan (VLAN/layanan/status).
        const hit = Object.entries(conn || {}).some(([name, node]) =>
          /vlan/i.test(name) && !/^X_HW_VLANMark$|mode$/i.test(name) &&
          Number(nestedValue(node)) === Number(parsedVlan));
        const type = String(nestedValue(conn.ConnectionType) || '');
        if (hit && /bridged/i.test(type) &&
            wanVendorSafety(conn, parsedVlan, 'bridge')) {
          return { instance: key, connectionInstance: Number(ck),
            hasConnection: true, reason: 'bridge-vlan-sama' };
        }
      }
    }
  }
  if (blankPppoe.length === 1) return blankPppoe[0];
  if (emptyInstance !== null) {
    return { instance: emptyInstance, connectionInstance: 1,
      hasConnection: false, reason: 'instance-kosong-setengah-jadi' };
  }
  return null;
}

/**
 * Kirim task berurutan dan TUNGGU semuanya. Kegagalan satu
 * task tidak ditelan dan tidak menghentikan sisanya (kecuali
 * task critical gagal: sisanya tidak dikirim karena fondasinya
 * belum ada). Hasil jujur: sent/failed/partial per label.
 * Label tidak boleh memuat nilai parameter (sandi).
 */
async function sendAddWanTasksSequential(postTask, tasks) {
  const sent = [];
  const failed = [];
  let stopped = false;
  for (const task of tasks || []) {
    if (stopped) {
      failed.push({ label: task.label, error: 'tidak dikirim: task inti sebelumnya gagal' });
      continue;
    }
    try {
      await postTask(task.payload);
      sent.push(task.label);
    } catch (e) {
      failed.push({ label: task.label,
        error: String((e && e.message) || e || 'gagal').slice(0, 300) });
      if (task.critical) stopped = true;
    }
  }
  return { sent, failed, partial: failed.length > 0 && sent.length > 0,
    ok: failed.length === 0 };
}

/**
 * Ratakan workflow Add-WAN builtin menjadi task langsung ke
 * instance yang sudah ada (retry idempoten audit 32 #4):
 * addObject dibuang, placeholder instance diganti nomor
 * instance lama, urutan parameter dipertahankan.
 */
function flattenAddWanWorkflow(task, instance, connectionInstance) {
  const out = [];
  const substitute = (value) => {
    if (typeof value === 'string') {
      return value
        .replace(/\{\{wanDeviceInstance\}\}/g, String(instance))
        .replace(/\{\{wanConnectionInstance\}\}/g, String(connectionInstance || 1));
    }
    if (Array.isArray(value)) return value.map(substitute);
    if (value && typeof value === 'object') {
      const copy = {};
      for (const [k, v] of Object.entries(value)) copy[k] = substitute(v);
      return copy;
    }
    return value;
  };
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const payload = node.payload && typeof node.payload === 'object'
      ? node.payload : node;
    const name = payload.name || node.name;
    if (name && name !== 'addObject') {
      const clean = substitute({ ...payload, name });
      delete clean.followup;
      delete clean.instanceVariable;
      out.push({
        label: name === 'setParameterValues'
          ? 'parameter ' + String(
              (clean.parameterValues && clean.parameterValues[0] &&
               clean.parameterValues[0][0]) || '').split('.').pop()
          : name,
        critical: out.length === 0,
        payload: clean
      });
    }
    const followup = payload.followup || node.followup || [];
    for (const child of followup) walk(child);
  };
  walk(task);
  return out;
}

// ── 7/8) Sidik payload dedupe ─────────────────────────────────

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  if (typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(value[k]))
      .join(',') + '}';
  }
  return JSON.stringify(value);
}

function payloadFingerprint(value) {
  return crypto.createHash('sha256')
    .update(stableStringify(value)).digest('hex');
}

/** ID klien sama tetapi isi beda = 409, bukan duplikat sukses. */
function assertSameClientPayload(existing, incoming, label) {
  if (payloadFingerprint(existing) !== payloadFingerprint(incoming)) {
    throw guardError(409,
      `${label} sudah dipakai untuk kiriman dengan isi berbeda. ` +
      'Muat ulang data lalu kirim dengan ID baru bila ini memang kiriman lain.');
  }
}

// ── 9) RX/speedtest laporan selesai ───────────────────────────

function firstNumber(...values) {
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Satu pembaca untuk semua bentuk pengirim: extra.optical
 * {rxDbm} (completeTicketCore), {rx_dbm} lama, dan kolom
 * tiket optical_rx_dbm/speedtest_down_mbps tersimpan.
 */
function completionOpticalSpeed(extra = {}, ticket = {}) {
  const optical = (extra && extra.optical) || {};
  const speed = (extra && extra.speed) || {};
  return {
    rxDbm: firstNumber(optical.rxDbm, optical.rx_dbm, optical.rx,
      ticket.optical_rx_dbm, ticket.rxDbm, ticket.rx_dbm),
    txDbm: firstNumber(optical.txDbm, optical.tx_dbm,
      ticket.optical_tx_dbm),
    downMbps: firstNumber(speed.downMbps, speed.down_mbps,
      speed.downloadMbps, ticket.speedtest_down_mbps),
    upMbps: firstNumber(speed.upMbps, speed.up_mbps,
      speed.uploadMbps, ticket.speedtest_up_mbps),
    pingMs: firstNumber(speed.pingMs, speed.ping_ms,
      ticket.speedtest_ping_ms)
  };
}

module.exports = {
  guardError,
  normalizeMacFull,
  exactCustomerForDeviceTag,
  resolveDeviceCustomer,
  ACS_DEVICE_MAC_PATHS,
  ACS_DEVICE_PPPOE_PATHS,
  deviceMacAddress,
  deviceMacAddresses,
  devicePppoeUsernames,
  deviceSerialNumbers,
  deviceSerialNumber,
  normalizeTechPath,
  techPathGate,
  validateAddWanWifi,
  wifiBandParamValues,
  wlanSlotBand,
  addWanWifiParamValues,
  findReusableWanInstance,
  flattenAddWanWorkflow,
  sendAddWanTasksSequential,
  stableStringify,
  payloadFingerprint,
  assertSameClientPayload,
  completionOpticalSpeed
};
