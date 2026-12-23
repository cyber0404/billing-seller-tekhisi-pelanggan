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
  return {
    deviceId: clean(device.deviceId || device.id || device._id),
    serial: clean(device.serial || device.serialNumber || device.serial_number ||
      getPath(device, '_deviceId._SerialNumber') || getPath(device, 'DeviceID.SerialNumber')),
    pppoeUsername: firstPath(device, PPPOE_PATHS, isGenericUsername) || (params ? firstPath(params, PPPOE_PATHS, isGenericUsername) : ''),
    macAddress: from(MAC_PATHS),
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
  for (const c of input.customers || []) {
    const customer = {
      id: c.id ?? null,
      name: clean(c.name),
      secretName: clean(c.pppoe_username || c.pppoeUsername || c.secretName || c.username),
      status: clean(c.status)
    };
    customer._owner = 'customer:' + (customer.id ?? customer.secretName ?? customer.name);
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
    setUnique(apBySecret, key(secretName), {
      secretName, _owner: 'ap:' + key(secretName),
      locationName: clean(p.location_name || p.locationName),
      sellerName: clean(p.seller_name || p.sellerName || p.agent_name)
    }, 'ap:' + key(secretName) + ':' + clean(p.location_name || p.locationName));
  }
  const secretNames = new Map();
  for (const raw of input.secretNames || []) {
    const name = clean(typeof raw === 'string' ? raw : raw && raw.name);
    if (name && !secretNames.has(key(name))) secretNames.set(key(name), name);
  }
  return { customersBySecret, customersByDeviceKey, customersByMac, apBySecret, secretNames };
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
  const username = isGenericUsername(id.pppoeUsername) ? '' : clean(id.pppoeUsername);
  if (username) {
    const customer = idx.customersBySecret.get(key(username));
    if (customer && customer.ambiguous) return ambiguousResult(id, 'pppoe_username_duplicate');
    if (customer) return { ...resolvedCustomer(customer, username, 'pppoe_username'), identity: id };
    const ap = idx.apBySecret.get(key(username));
    if (ap && ap.ambiguous) return ambiguousResult(id, 'pppoe_username_duplicate');
    if (ap) return { ...resolvedAp(ap, username, 'pppoe_username'), identity: id };
    if (idx.secretNames.has(key(username))) {
      // Secret nyata di MikroTik tetapi tidak diinput Billing = AP voucher.
      return { ...resolvedAp({ secretName: username }, username, 'secret_not_in_billing'), identity: id };
    }
    return {
      matched: true, category: 'secret', matchedBy: 'pppoe_username_unverified',
      customerId: null, customerName: clean(id.customerNameHint) || null,
      secretName: username, locationName: null, sellerName: null,
      displayLabel: id.customerNameHint ? `${clean(id.customerNameHint)} • ${username}` : username,
      speechLabel: clean(id.customerNameHint) || username,
      identity: id
    };
  }
  for (const raw of [id.serial, id.deviceId, ...(id.tags || [])]) {
    if (!clean(raw) || isGenericUsername(raw)) continue;
    const customer = idx.customersByDeviceKey.get(key(raw));
    if (customer && customer.ambiguous) return ambiguousResult(id, 'serial_tag_duplicate');
    if (customer) return { ...resolvedCustomer(customer, customer.secretName, 'serial_tag'), identity: id };
    const bySecret = idx.customersBySecret.get(key(raw));
    if (bySecret && bySecret.ambiguous) return ambiguousResult(id, 'tag_secret_duplicate');
    if (bySecret) return { ...resolvedCustomer(bySecret, bySecret.secretName, 'tag_secret'), identity: id };
    const ap = idx.apBySecret.get(key(raw));
    if (ap && ap.ambiguous) return ambiguousResult(id, 'tag_secret_duplicate');
    if (ap) return { ...resolvedAp(ap, ap.secretName, 'tag_secret'), identity: id };
  }
  const mk = macKey(id.macAddress);
  if (mk && idx.customersByMac.has(mk)) {
    const customer = idx.customersByMac.get(mk);
    if (customer.ambiguous) return ambiguousResult(id, 'mac_duplicate');
    return { ...resolvedCustomer(customer, customer.secretName, 'mac'), identity: id };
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
