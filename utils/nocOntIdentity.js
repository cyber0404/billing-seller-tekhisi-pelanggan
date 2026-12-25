'use strict';
/**
 * Pemetaan identitas ONT/ACS ke pelanggan PPPoE atau AP Voucher.
 * Prioritas bukti nyata: username PPPoE dari ONT, lalu serial/tag/MAC
 * yang cocok dengan data pelanggan, lalu secret MikroTik yang tidak
 * diinput Billing (= AP voucher menurut aturan Imam). Tidak menebak
 * dari nama device/SSID/IP.
 */
function unwrap(v) {
  let cur = v;
  for (let i = 0; i < 5 && cur && typeof cur === 'object' && '_value' in cur; i++) cur = cur._value;
  return cur;
}
function clean(v, max = 120) {
  const raw = unwrap(v);
  if (raw === null || raw === undefined) return '';
  const s = String(raw).replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return /^(?:-|n\/a|null|undefined)$/i.test(s) ? '' : s;
}
function key(v) { return clean(v).toLowerCase(); }
const GENERIC_USERNAMES = new Set([
  'admin','administrator','user','username','pppoe','default','guest',
  'root','support','operator','test','demo','customer','pelanggan',
  'unknown','none','null','undefined','n/a','-','ont','onu','modem',
  'fiberhome','huawei','zte','tplink','tp-link','cdata','vsol'
]);
function isGenericUsername(v) {
  return GENERIC_USERNAMES.has(clean(v).toLowerCase());
}
function macKey(v) {
  // MAC ketat: tepat 6 oktet. String panjang yang kebetulan berakhir
  // 12 hex (serial/tag) bukan MAC dan tidak boleh cocok.
  const raw = clean(v).trim();
  let hex = '';
  if (/^[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}$/i.test(raw)) hex = raw.replace(/[:-]/g, '');
  else if (/^[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}$/i.test(raw)) hex = raw.replace(/\./g, '');
  else if (/^[0-9a-f]{12}$/i.test(raw)) hex = raw;
  else return '';
  hex = hex.toLowerCase();
  if (hex === '000000000000' || hex === 'ffffffffffff') return '';
  if (parseInt(hex.slice(0, 2), 16) % 2 === 1) return ''; // multicast
  return hex;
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
function firstPath(obj, paths, reject) {
  for (const p of paths) {
    const v = clean(getPath(obj, p));
    if (v && !(reject && reject(v))) return v;
  }
  return '';
}
const PPPOE_PATHS = [
  'pppoeUsername', 'pppoe_username', 'username', 'userName',
  'VirtualParameters.pppoeUsername2', 'VirtualParameters.pppoeUsername',
  'VirtualParameters.pppUsername', 'VirtualParameters.PPPoEUser',
  'VirtualParameters.pppoe_username', 'VirtualParameters.PPPoEUsername',
  'VirtualParameters.Username', 'VirtualParameters.username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.2.Username',
  'Device.PPP.Interface.1.Username', 'Device.PPP.Interface.2.Username'
];
const MAC_PATHS = [
  'macAddress', 'mac_address', 'mac',
  'VirtualParameters.MACAddress', 'VirtualParameters.MacAddress',
  'VirtualParameters.macAddress', 'VirtualParameters.mac_address',
  'VirtualParameters.WANMAC', 'VirtualParameters.WanMac',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.MACAddress',
  'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.MACAddress',
  'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress',
  'Device.Ethernet.Interface.1.MACAddress'
];
const CUSTOMER_NAME_PATHS = [
  'customerName', 'customer_name',
  'VirtualParameters.CustomerName', 'VirtualParameters.customer_name',
  'VirtualParameters.NamaPelanggan', 'VirtualParameters.nama_pelanggan'
];
function extractOntIdentity(device = {}) {
  const params = device.params && typeof device.params === 'object' ? device.params : null;
  const from = (paths) => firstPath(device, paths) || (params ? firstPath(params, paths) : '');
  const tagsRaw = device.tags || device._tags || [];
  const tags = (Array.isArray(tagsRaw) ? tagsRaw : [tagsRaw]).map(x => clean(x)).filter(Boolean);
  // Audit39 #7: semua MAC utuh berbeda, bukan pertama saja.
  const macAddresses = [];
  const seenMac = new Set();
  const addMac = (raw) => {
    const v = clean(raw);
    const k = macKey(v);
    if (k && !seenMac.has(k)) { seenMac.add(k); macAddresses.push(v); }
  };
  for (const raw of [device.mac_address, device.macAddress, device.mac,
      ...(Array.isArray(device.mac_addresses) ? device.mac_addresses : []),
      ...(Array.isArray(device.macAddresses) ? device.macAddresses : [])]) addMac(raw);
  for (const path of MAC_PATHS) {
    addMac(getPath(device, path));
    if (params) addMac(getPath(params, path));
  }
  // Audit40 #5: SEMUA username/serial terbaca, bukan pertama
  // saja. Dua username berbeda = bukti konflik (di bawah).
  const pppoeUsernames = [];
  const seenUser = new Set();
  const addUser = (raw) => {
    const v = clean(raw);
    if (v && !isGenericUsername(v) && !seenUser.has(key(v))) {
      seenUser.add(key(v)); pppoeUsernames.push(v);
    }
  };
  for (const raw of [device.pppoeUsername, device.pppoe_username,
      device.username, device.userName,
      ...(Array.isArray(device.pppoeUsernames) ? device.pppoeUsernames : [])]) addUser(raw);
  for (const path of PPPOE_PATHS) {
    addUser(getPath(device, path));
    if (params) addUser(getPath(params, path));
  }
  const serials = [];
  const seenSerial = new Set();
  const addSerial = (raw) => {
    const v = clean(raw);
    if (v && !seenSerial.has(key(v))) {
      seenSerial.add(key(v)); serials.push(v);
    }
  };
  for (const raw of [device.serial, device.serialNumber,
      device.serial_number,
      ...(Array.isArray(device.serials) ? device.serials : []),
      getPath(device, '_deviceId._SerialNumber'),
      getPath(device, 'DeviceID.SerialNumber'),
      getPath(device, 'InternetGatewayDevice.DeviceInfo.SerialNumber'),
      getPath(device, 'Device.DeviceInfo.SerialNumber')]) addSerial(raw);
  if (params) {
    addSerial(getPath(params, 'InternetGatewayDevice.DeviceInfo.SerialNumber'));
    addSerial(getPath(params, 'Device.DeviceInfo.SerialNumber'));
  }
  return {
    macAddresses,
    pppoeUsernames,
    serials,
    deviceId: clean(device.deviceId || device.id || device._id),
    serial: serials[0] || '',
    pppoeUsername: pppoeUsernames[0] || '',
    macAddress: macAddresses[0] || from(MAC_PATHS),
    customerNameHint: from(CUSTOMER_NAME_PATHS),
    tags
  };
}
function setUnique(map, k, value, owner) {
  if (!k) return;
  const old = map.get(k);
  if (!old) { map.set(k, value); return; }
  if (old.ambiguous) { old.owners.add(owner); return; }
  if (old._owner === owner) return;
  map.set(k, { ambiguous: true, owners: new Set([old._owner, owner]) });
}
function buildOntIdentityIndex(input = {}) {
  const customersBySecret = new Map();
  const customersByDeviceKey = new Map();
  const customersByMac = new Map();
  const customersById = new Map();
  for (const c of input.customers || []) {
    const customer = {
      id: c.id ?? null,
      name: clean(c.name),
      secretName: clean(c.pppoe_username || c.pppoeUsername || c.secretName || c.username),
      status: clean(c.status)
    };
    customer._owner = 'customer:' + (customer.id ?? customer.secretName ?? customer.name);
    if (customer.id !== null && customer.id !== undefined &&
        String(customer.id).trim() !== '') {
      setUnique(customersById, String(Number(customer.id)),
        customer, customer._owner);
    }
    if (customer.secretName && !isGenericUsername(customer.secretName)) {
      setUnique(customersBySecret, key(customer.secretName), customer, customer._owner);
    }
    for (const raw of [c.genieacs_tag, c.onu_sn, c.serial_number, c.serialNumber]) {
      setUnique(customersByDeviceKey, key(raw), customer, customer._owner);
    }
    setUnique(customersByMac, macKey(c.mac_address || c.macAddress || c.mac), customer, customer._owner);
  }
  const apBySecret = new Map();
  for (const p of input.apProfiles || []) {
    const secretName = clean(p.secret_name || p.secretName || p.name);
    if (!secretName) continue;
    if (isGenericUsername(secretName)) continue;
    // Audit40 #5: profil AP IDENTIK ganda (secret+lokasi+
    // seller sama persis) = satu AP yang sama, tetap cocok.
    // Secret sama lokasi/seller beda = ambigu.
    const apOwner = 'ap:' + key(secretName) + ':' +
      key(p.location_name || p.locationName) + ':' +
      key(p.seller_name || p.sellerName || p.agent_name);
    setUnique(apBySecret, key(secretName), {
      secretName, _owner: apOwner,
      locationName: clean(p.location_name || p.locationName),
      sellerName: clean(p.seller_name || p.sellerName || p.agent_name)
    }, apOwner);
  }
  const secretNames = new Map();
  for (const raw of input.secretNames || []) {
    const name = clean(typeof raw === 'string' ? raw : raw && raw.name);
    if (name && !secretNames.has(key(name))) secretNames.set(key(name), name);
  }
  return { customersBySecret, customersByDeviceKey, customersByMac, customersById, apBySecret, secretNames };
}
function resolvedCustomer(customer, secretName, matchedBy) {
  const secret = clean(secretName || customer.secretName);
  const name = clean(customer.name);
  return {
    matched: true, category: 'customer', matchedBy,
    customerId: customer.id ?? null, customerName: name || null,
    secretName: secret || null, locationName: null, sellerName: null,
    displayLabel: name && secret ? `${name} • ${secret}` : (name || secret || 'Pelanggan PPPoE'),
    speechLabel: name || secret || 'pelanggan PPPoE'
  };
}
function resolvedAp(ap, secretName, matchedBy) {
  const secret = clean(secretName || ap.secretName);
  const location = clean(ap.locationName);
  return {
    matched: true, category: 'ap_voucher', matchedBy,
    customerId: null, customerName: null,
    secretName: secret || null, locationName: location || null,
    sellerName: clean(ap.sellerName) || null,
    displayLabel: location && secret ? `AP ${location} • ${secret}` : `AP Voucher • ${secret}`,
    speechLabel: location ? `AP voucher ${location}` : `AP voucher ${secret}`
  };
}
function ambiguousResult(id, matchedBy) {
  return {
    matched: false, category: 'ambiguous', matchedBy, ambiguous: true,
    customerId: null, customerName: null, secretName: clean(id.pppoeUsername) || null,
    locationName: null, sellerName: null,
    displayLabel: 'Belum cocok akun PPPoE (data ganda)',
    speechLabel: 'satu ONT yang datanya ganda',
    identity: id
  };
}
function resolveOntIdentity(device, index) {
  const id = device && device.identity ? device.identity : extractOntIdentity(device || {});
  const idx = index && index.customersBySecret ? index : buildOntIdentityIndex(index || {});
  // Audit40 #5: SEMUA bukti dikumpulkan dulu (username PPPoE
  // semua jalur, serial/deviceId/tag, MAC). Bukti yang
  // menunjuk pemilik berbeda = ambigu, tidak ada prioritas
  // diam-diam username > serial > MAC. Bukti identik/searah
  // (termasuk profil AP identik ganda) tetap cocok.
  const evidence = [];
  let ambiguousEvidence = false;
  const addEvidence = (owner, result, priority) => {
    evidence.push({ owner: String(owner), result, priority });
  };
  const lookupCustomer = (entry, secretName, matchedBy, priority) => {
    if (!entry) return false;
    if (entry.ambiguous) { ambiguousEvidence = true; return true; }
    addEvidence(entry._owner,
      resolvedCustomer(entry, secretName, matchedBy), priority);
    return true;
  };
  const lookupAp = (entry, secretName, matchedBy, priority) => {
    if (!entry) return false;
    if (entry.ambiguous) { ambiguousEvidence = true; return true; }
    addEvidence(entry._owner,
      resolvedAp(entry, secretName, matchedBy), priority);
    return true;
  };

  const usernames = (Array.isArray(id.pppoeUsernames) && id.pppoeUsernames.length
    ? id.pppoeUsernames : [id.pppoeUsername])
    .map((u) => clean(u)).filter((u) => u && !isGenericUsername(u));
  for (const username of usernames) {
    // Audit41 #6: secret yang sama milik pelanggan DAN AP
    // voucher = ambigu. Dulu pelanggan menang diam-diam
    // (continue) sehingga ONT AP terbaca pelanggan.
    const asCustomer = lookupCustomer(
      idx.customersBySecret.get(key(username)),
      username, 'pppoe_username', 1);
    const asAp = lookupAp(idx.apBySecret.get(key(username)),
      username, 'pppoe_username', 1);
    if (asCustomer || asAp) continue;
    if (idx.secretNames.has(key(username))) {
      // Secret nyata di MikroTik tetapi tidak diinput Billing = AP voucher.
      addEvidence('ap-secret:' + key(username),
        resolvedAp({ secretName: username }, username,
          'secret_not_in_billing'), 1);
      continue;
    }
    // Username terbaca tetapi tidak terbukti di billing/
    // MikroTik tetap klaim identitas: konflik dengan bukti
    // pelanggan/AP lain = ambigu, sendirian = secret.
    addEvidence('secret:' + key(username), {
      matched: true, category: 'secret',
      matchedBy: 'pppoe_username_unverified',
      customerId: null, customerName: clean(id.customerNameHint) || null,
      secretName: username, locationName: null, sellerName: null,
      displayLabel: id.customerNameHint ? `${clean(id.customerNameHint)} • ${username}` : username,
      speechLabel: clean(id.customerNameHint) || username
    }, 1);
  }

  const serialTags = [
    ...(Array.isArray(id.serials) && id.serials.length ? id.serials : [id.serial]),
    id.deviceId, ...(id.tags || [])
  ];
  const seenSerialTag = new Set();
  for (const raw of serialTags) {
    const value = clean(raw);
    if (!value || isGenericUsername(value) || seenSerialTag.has(key(value))) continue;
    seenSerialTag.add(key(value));
    // Audit41 #6: tag customer_<id> (quick-provision ACS)
    // adalah bukti pemilik. Tag menunjuk pelanggan lain dari
    // username/serial = ambigu; ID tidak ada = ambigu,
    // bukan diabaikan lalu cocok ke orang lain.
    const customerTag = /^customer[_:-](\d+)$/i.exec(value);
    if (customerTag) {
      const byId = idx.customersById &&
        idx.customersById.get(String(Number(customerTag[1])));
      if (byId) {
        lookupCustomer(byId, byId.secretName, 'tag_customer_id', 2);
      } else {
        ambiguousEvidence = true;
      }
      continue;
    }
    const byDevice = idx.customersByDeviceKey.get(key(value));
    if (byDevice) {
      lookupCustomer(byDevice, byDevice.secretName, 'serial_tag', 2);
    }
    const bySecret = idx.customersBySecret.get(key(value));
    if (bySecret) {
      lookupCustomer(bySecret, bySecret.secretName, 'tag_secret', 2);
    }
    const ap = idx.apBySecret.get(key(value));
    if (ap) lookupAp(ap, ap.secretName, 'tag_secret', 2);
  }

  const macList = Array.isArray(id.macAddresses) && id.macAddresses.length
    ? id.macAddresses : [id.macAddress];
  for (const raw of macList) {
    const mk = macKey(raw);
    if (!mk || !idx.customersByMac.has(mk)) continue;
    const customer = idx.customersByMac.get(mk);
    lookupCustomer(customer, customer.secretName, 'mac', 3);
  }

  if (ambiguousEvidence) return ambiguousResult(id, 'evidence_duplicate');
  const owners = new Set(evidence.map((e) => e.owner));
  if (owners.size > 1) return ambiguousResult(id, 'evidence_conflict');
  if (evidence.length) {
    evidence.sort((a, b) => a.priority - b.priority);
    return { ...evidence[0].result, identity: id };
  }
  return {
    matched: false, category: 'unknown', matchedBy: null,
    customerId: null, customerName: null, secretName: null,
    locationName: null, sellerName: null,
    displayLabel: 'Belum cocok akun PPPoE',
    speechLabel: 'satu ONT yang belum cocok akun PPPoE',
    identity: id
  };
}
function enrichOntAlert(alert, index) {
  const resolved = resolveOntIdentity(alert || {}, index);
  const deviceLabel = clean(alert && (alert.deviceLabel || alert.label || resolved.identity.serial || resolved.identity.deviceId)) || 'ONT';
  return {
    ...alert,
    label: resolved.displayLabel,
    displayLabel: resolved.displayLabel,
    speechLabel: resolved.speechLabel,
    deviceLabel,
    matched: resolved.matched,
    category: resolved.category,
    matchedBy: resolved.matchedBy,
    customerId: resolved.customerId,
    customerName: resolved.customerName,
    secretName: resolved.secretName,
    locationName: resolved.locationName,
    sellerName: resolved.sellerName,
    identity: resolved.identity
  };
}
module.exports = {
  extractOntIdentity, buildOntIdentityIndex, resolveOntIdentity, enrichOntAlert,
  _internals: { clean, key, macKey, getPath, isGenericUsername }
};
