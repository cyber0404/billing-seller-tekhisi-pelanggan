'use strict';

/**
 * Penandaan interface MikroTik di aplikasi saja (settings.json).
 * Tidak pernah mengubah port/interface di MikroTik.
 * Role: uplink | used | unused.
 */
const ROLES = new Set(['uplink', 'used', 'unused']);
const ROLE_LABELS = {
  uplink: 'Jalur Internet',
  used: 'Jalur Layanan',
  unused: 'Port Kosong'
};

function cleanName(value) {
  return String(value || '').trim().slice(0, 160);
}

function normalizeRoles(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [routerId, perRouter] of Object.entries(raw)) {
    const rid = cleanName(routerId);
    if (!rid || !perRouter || typeof perRouter !== 'object' || Array.isArray(perRouter)) continue;
    out[rid] = {};
    let uplinkSeen = false;
    for (const [iface, roleRaw] of Object.entries(perRouter)) {
      const name = cleanName(iface);
      // Audit46 #10: alias peran Indonesia/Inggris sama baku.
      let role = ({ internet: 'uplink', wan: 'uplink',
        jalur_internet: 'uplink', layanan: 'used',
        jalur_layanan: 'used', kosong: 'unused',
        port_kosong: 'unused' })[
        String(roleRaw || '').trim().toLowerCase().replace(/[\s-]+/g, '_')] ||
        String(roleRaw || '').trim().toLowerCase();
      if (!name || name.startsWith('<') || !ROLES.has(role)) continue;
      // Satu router hanya boleh punya satu Jalur Internet.
      if (role === 'uplink' && uplinkSeen) role = 'used';
      if (role === 'uplink') uplinkSeen = true;
      out[rid][name] = role;
    }
    if (!Object.keys(out[rid]).length) delete out[rid];
  }
  return out;
}

function rolesFromSettings(settings) {
  return normalizeRoles(settings && settings.mikrotik_interface_roles);
}

function roleFor(settings, routerId, interfaceName) {
  const roles = rolesFromSettings(settings);
  const perRouter = roles[String(routerId)] || {};
  return perRouter[cleanName(interfaceName)] || null;
}

function setRole(settings, routerId, interfaceName, roleRaw) {
  const rid = cleanName(routerId);
  const name = cleanName(interfaceName);
  const role = ({ internet: 'uplink', wan: 'uplink',
    jalur_internet: 'uplink', layanan: 'used',
    jalur_layanan: 'used', kosong: 'unused',
    port_kosong: 'unused' })[
    String(roleRaw || '').trim().toLowerCase().replace(/[\s-]+/g, '_')] ||
    String(roleRaw || '').trim().toLowerCase(); // Audit46 #10
  if (!rid) throw new Error('Router MikroTik tidak dikenal.');
  if (!name || name.startsWith('<')) throw new Error('Interface tidak dikenal.');
  if (!ROLES.has(role)) throw new Error('Pilihan interface tidak dikenal.');
  const roles = rolesFromSettings(settings);
  if (!roles[rid]) roles[rid] = {};
  if (role === 'uplink') {
    for (const key of Object.keys(roles[rid])) {
      if (key !== name && roles[rid][key] === 'uplink') roles[rid][key] = 'used';
    }
  }
  roles[rid][name] = role;
  return roles;
}


/**
 * Kata kunci peran hanya cocok sebagai kata utuh (batas kata), bukan
 * potongan kata lain: "plan" bukan LAN, "front/control" bukan ONT,
 * "wanita" bukan WAN, "responsive" bukan PON. Akhiran angka tetap
 * cocok (lan1, olt2, pon1, vlan200-pppoe) dan camelCase dipecah
 * (hotspotVoucher -> hotspot voucher).
 */
function hasKeywordToken(text, keywords) {
  const spaced = String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  return (Array.isArray(keywords) ? keywords : [keywords]).some((kw) => {
    const k = String(kw || '').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!k) return false;
    return new RegExp(`(^|[^a-z])${k}(?=$|[^a-z])`).test(spaced);
  });
}
const SPECIAL_INTERFACE_KEYWORDS = ['payment', 'pembayaran', 'hotspot',
  'voucher', 'olt', 'pon', 'onu', 'ont', 'lokal', 'local', 'management',
  'mgmt', 'bridge', 'distribusi', 'pelanggan', 'klien', 'client', 'lan'];
const UPLINK_INTERFACE_KEYWORDS = ['isp', 'wan', 'uplink', 'internet', 'gateway'];
function isSpecialInterfaceText(text) {
  return hasKeywordToken(text, SPECIAL_INTERFACE_KEYWORDS);
}

const LOGICAL_TYPES = new Set(['vlan', 'bridge', 'wireguard', 'ovpn-out',
  'ovpn-in', 'l2tp-out', 'l2tp-in', 'pptp-out', 'pptp-in', 'sstp-out',
  'sstp-in', 'eoip', 'gre', 'gre6', 'ipip', 'ipip6', 'vrrp', 'pppoe-out',
  'loopback', 'bonding', 'vxlan', 'geneve']);
function isLogicalInterface(iface) {
  if (!iface) return false;
  const type = String(iface.type || '').toLowerCase();
  const name = String(iface.name || '').trim().toLowerCase();
  return LOGICAL_TYPES.has(type) || name === 'lo' ||
    Boolean(iface.vlanParent || iface.vlanId);
}
function isDynamic(iface) {
  const name = String(iface && iface.name || '');
  const type = String(iface && iface.type || '').toLowerCase();
  return truthy(iface && iface.isDynamic) || type === 'pppoe-in' || /^<pppoe[- >]/i.test(name); // Audit46 #10 'false' bukan dinamis
}

function truthy(v) {
  // Audit46 #10: enabled/hidup/up sama aktif; disabled/
  // mati/down tidak pernah truthy.
  return v === true || v === 1 ||
    /^(true|yes|ya|on|aktif|enabled|enable|hidup|nyala|up|1)$/i
      .test(String(v || '').trim());
}
// Audit44 #12: add-default-route hanya bukti WAN bila
// eksplisit yes/true/1/special-classless (DHCP). 'false'/
// '0'/'tidak'/' no '/kosong bukan bukti uplink.
function addsDefaultRoute(v) {
  if (v === true || v === 1) return true;
  // Audit45 #12: special_classless/spasi sama MikroTik
  // special-classless; 'no'/'false' tetap bukan bukti.
  return /^(yes|true|ya|on|aktif|enabled|enable|hidup|1|special[-_\s]classless)$/i
    .test(String(v ?? '').trim()); // Audit46 #10
}
function field(row, names) {
  for (const n of names) if (row && row[n] !== undefined && row[n] !== null && row[n] !== '') return row[n];
  return null;
}
function ipv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = (n * 256) + v;
  }
  return n >>> 0;
}
function ipInCidr(ip, cidr) {
  const [net, bitsRaw] = String(cidr || '').split('/');
  const ipN = ipv4ToInt(ip); const netN = ipv4ToInt(net);
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  if (ipN === null || netN === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (ipN & mask) === (netN & mask);
}

/**
 * Bukti uplink nyata MikroTik. Urutan: rute default aktif ->
 * PPPoE client default-route -> DHCP client default-route -> NAT keluar.
 * Nama interface dan besar traffic BUKAN bukti pasti.
 */
function detectUplinkEvidence(input = {}) {
  const interfaces = Array.isArray(input.interfaces) ? input.interfaces : [];
  const names = new Set(interfaces.map(i => String(i.name || '')).filter(Boolean));
  const routesReadable = input.routes !== null && input.routes !== undefined;
  const routes = Array.isArray(input.routes) ? input.routes : [];
  const addresses = Array.isArray(input.ipAddresses) ? input.ipAddresses : [];

  const ifaceFromText = (value) => {
    const text = String(value || '').trim();
    if (names.has(text)) return text;
    // Nama interface boleh mengandung spasi (mis. "ether8-Ke Payment"):
    // cocokkan nama utuh sesudah %/via, bukan potongan kata pertama.
    // Nama terpanjang didahulukan agar "ether1" tidak menang atas
    // "ether1-ISP" pada teks yang sama.
    const byLength = [...names].sort((a, b) => b.length - a.length);
    for (const name of byLength) {
      if (text.includes(`%${name}`)) return name;
    }
    const viaAt = text.toLowerCase().indexOf('via ');
    if (viaAt >= 0) {
      const rest = text.slice(viaAt + 4).trim();
      for (const name of byLength) {
        if (rest === name || rest.startsWith(`${name} `) ||
            rest.startsWith(`${name},`)) return name;
      }
    }
    return null;
  };
  const ifaceForGatewayIp = (gateway) => {
    // Gateway ECMP ditulis koma; ambil gateway pertama saja.
    const ip = String(gateway || '').trim().split(',')[0].split('%')[0].trim();
    if (ipv4ToInt(ip) === null) return null;
    // Alamat lokal router: gateway satu subnet dengan interface ini.
    let best = null;
    for (const row of addresses) {
      const iface = String(field(row, ['interface', 'actual-interface']) || '');
      const cidr = field(row, ['address']);
      if (!names.has(iface) || !cidr || truthy(row.disabled)) continue;
      if (ipInCidr(ip, cidr)) {
        const bits = Number(String(cidr).split('/')[1] || 32);
        if (!best || bits > best.bits) best = { name: iface, bits };
      }
    }
    if (best) return best.name;
    // Rute connected/recursive: dst jaringan gateway dengan immediate-gw
    // interface. Pilih prefix terpanjang (paling spesifik), bukan baris
    // pertama, agar rute /32 ke gateway mengalahkan rute lebar lain.
    let bestRoute = null;
    for (const r of routes) {
      if (truthy(r.disabled) || !truthy(r.active)) continue;
      const dst = field(r, ['dst-address', 'dstAddress']);
      if (!dst || dst === '0.0.0.0/0' || !ipInCidr(ip, dst)) continue;
      const found = ifaceFromText(field(r, ['immediate-gw', 'immediateGw'])) ||
        ifaceFromText(field(r, ['gateway-status', 'gatewayStatus'])) ||
        ifaceFromText(r.gateway);
      if (!found) continue;
      const bits = Number(String(dst).split('/')[1] || 32);
      if (!bestRoute || bits > bestRoute.bits) bestRoute = { name: found, bits };
    }
    return bestRoute ? bestRoute.name : null;
  };

  if (routesReadable) {
    const defaults = routes
      .filter(r => String(field(r, ['dst-address', 'dstAddress']) || '').trim() === '0.0.0.0/0')
      .filter(r => !truthy(r.disabled))
      .sort((a, b) => (truthy(b.active) - truthy(a.active)) ||
        ((Number(a.distance) || 0) - (Number(b.distance) || 0)));
    const activeDefaults = defaults.filter(r => truthy(r.active));
    // Route aktif ada tetapi interface tak terbaca: jangan lompat ke route mati.
    // Rute tabel utama (tanpa routing-mark) didahulukan atas rute policy
    // bertanda; rute bertanda hanya dipakai bila tidak ada rute utama.
    const pool = activeDefaults.length ? activeDefaults : defaults;
    const mainPool = pool.filter(r =>
      !String(field(r, ['routing-mark', 'routingMark']) || '').trim());
    for (const r of (mainPool.length ? mainPool : pool)) {
      const gateway = String(r.gateway || '').trim() || null;
      const found = ifaceFromText(field(r, ['immediate-gw', 'immediateGw'])) ||
        ifaceFromText(field(r, ['gateway-status', 'gatewayStatus'])) ||
        ifaceFromText(gateway) || ifaceForGatewayIp(gateway);
      if (found) {
        return { name: found, source: 'default-route', gateway,
          reason: `rute internet 0.0.0.0/0 keluar lewat ${found}`,
          routeReadable: true, definite: true };
      }
    }
  }

  const pppoeClients = Array.isArray(input.pppoeClients) ? input.pppoeClients : [];
  for (const c of pppoeClients) {
    const name = String(c.name || '');
    const addDefault = field(c, ['add-default-route', 'addDefaultRoute', 'add_default_route', 'defaultRoute']); // Audit45 #12
    if (names.has(name.trim()) && !truthy(c.disabled) && truthy(c.running) && addsDefaultRoute(addDefault)) {
      return { name: name.trim(), source: 'pppoe-client', gateway: null,
        reason: `PPPoE client ${name.trim()} aktif dan memasang rute internet`,
        routeReadable: routesReadable, definite: true };
    }
  }
  const dhcpClients = Array.isArray(input.dhcpClients) ? input.dhcpClients : [];
  for (const c of dhcpClients) {
    const name = String(c.interface || '');
    const addDefault = field(c, ['add-default-route', 'addDefaultRoute', 'add_default_route', 'defaultRoute']); // Audit45 #12
    if (names.has(name.trim()) && !truthy(c.disabled) &&
        ['bound', 'terikat', 'bound.', 'aktif', 'enabled'].includes(
          String(c.status || '').trim().toLowerCase()) && addsDefaultRoute(addDefault)) { // Audit46 #10
      return { name: name.trim(), source: 'dhcp-client', gateway: String(c.gateway || '').trim() || null,
        reason: `DHCP client di ${name.trim()} terikat dan memasang rute internet`,
        routeReadable: routesReadable, definite: true };
    }
  }
  const natRules = Array.isArray(input.natRules) ? input.natRules : [];
  // NAT boleh memakai out-interface-list (mis. daftar WAN) alih-alih
  // out-interface langsung; anggota daftarnya yang jadi bukti.
  const listMembers = Array.isArray(input.interfaceListMembers)
    ? input.interfaceListMembers : [];
  const membersOf = (listName) => listMembers
    .filter(m => !truthy(m.disabled) &&
      String(field(m, ['list']) || '') === listName)
    .map(m => String(field(m, ['interface']) || ''))
    .filter(n => names.has(n));
  const natIfaces = [...new Set(natRules
    .filter(r => !truthy(r.disabled) &&
      String(r.chain || '').toLowerCase() === 'srcnat' &&
      /^(masquerade|src-nat)$/i.test(String(r.action || '')))
    .flatMap(r => {
      const direct = String(field(r, ['out-interface', 'outInterface']) || '');
      if (names.has(direct)) return [direct];
      const listName = String(field(r, ['out-interface-list', 'outInterfaceList']) || '');
      return listName ? membersOf(listName) : [];
    }))];
  if (natIfaces.length === 1) {
    return { name: natIfaces[0], source: 'nat', gateway: null,
      reason: `NAT keluar internet memakai ${natIfaces[0]}`,
      routeReadable: routesReadable, definite: true };
  }
  return { name: null, source: null, gateway: null, reason: null,
    routeReadable: routesReadable, definite: false };
}

function recommendation(iface, evidence) {
  const ev = evidence && typeof evidence === 'object' ? evidence
    : (evidence ? { name: evidence, definite: true, reason: 'dipakai rute internet MikroTik' } : null);
  if (!iface || isDynamic(iface) || truthy(iface.disabled)) { // Audit46 #10
    return { recommendedRole: null, recommendedUplink: false, candidateUplink: false, score: -1, reason: null };
  }
  const name = String(iface.name || '');
  const text = `${name} ${iface.comment || ''}`.toLowerCase();
  const rx = Math.max(0, Number(iface.rxSpeedBps) || 0);
  const tx = Math.max(0, Number(iface.txSpeedBps) || 0);
  const rate = rx + tx;
  const bytes = Math.max(0, Number(iface.bytesIn) || 0) + Math.max(0, Number(iface.bytesOut) || 0);
  const special = isSpecialInterfaceText(text);

  // Skor kandidat hanya pembanding, bukan rekomendasi pasti.
  let score = 0;
  const reasons = [];
  if (hasKeywordToken(text, UPLINK_INTERFACE_KEYWORDS)) {
    score += 25; reasons.push('nama/komentar menunjukkan uplink');
  }
  if (/^ether1(?:$|[^0-9])/i.test(name) || /^sfp/i.test(name)) score += 8;
  // VLAN tidak diberi bonus: vlan200 bisa uplink, bisa juga distribusi.
  if (truthy(iface.running)) score += 10;
  if (truthy(iface.rateKnown) && rate > 0) {
    score += Math.min(20, Math.log10(rate + 1) * 3);
    // Arah dari sisi MikroTik: uplink internet biasanya RX (download
    // masuk router) jauh lebih besar dari TX. Distribusi ke klien
    // kebalikannya: TX keluar router besar. Pola live vlan200/ether4
    // RX kecil TX besar = mirip distribusi, bukan uplink.
    if (rx >= tx * 2 && rx > 1e6) { score += 25; reasons.push('pola RX jauh lebih besar dari TX, mirip download internet'); }
    else if (tx >= rx * 2 && tx > 1e6) { score -= 25; reasons.push('pola TX jauh lebih besar dari RX, mirip distribusi ke klien'); }
    reasons.push('traffic nyata terbaca');
  } else if (bytes > 0) score += 3;
  if (truthy(iface.bridgePort) || (typeof iface.bridgePort === 'string' && iface.bridgePort.trim() && !/^(false|0|no|tidak|off)$/i.test(iface.bridgePort.trim()))) { score -= 30; reasons.push('anggota bridge, biasanya distribusi lokal'); }
  if (special) score -= 60;

  const isEvidence = Boolean(ev && ev.definite && ev.name === name);
  const candidateUplink = Boolean(truthy(iface.running) && score >= 35 && !special);
  let recommendedRole;
  if (isEvidence) recommendedRole = 'uplink';
  else if (truthy(iface.running) || bytes > 0 || iface.linkDowns > 0 || special) recommendedRole = 'used';
  else recommendedRole = 'unused';
  return {
    recommendedRole,
    recommendedUplink: isEvidence,
    candidateUplink,
    score: Math.round(score),
    reason: isEvidence ? ev.reason : (reasons.length ? reasons.join(', ') : null)
  };
}

function applyRoles(interfaces, settings, routerId, evidence) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  const ev = evidence && typeof evidence === 'object' ? evidence
    : (evidence ? { name: evidence, definite: true, reason: 'dipakai rute internet MikroTik' } : null);
  const recs = list.map(iface => recommendation(iface, ev));
  // Kandidat teratas hanya untuk ditampilkan sebagai kandidat belum
  // pasti bila bukti rute/DHCP/PPPoE/NAT tidak terbaca.
  let bestCandidateIdx = -1;
  if (!(ev && ev.definite && ev.name)) {
    recs.forEach((rec, idx) => {
      if (rec.candidateUplink && (bestCandidateIdx < 0 || rec.score > recs[bestCandidateIdx].score)) {
        bestCandidateIdx = idx;
      }
    });
  }

  return list.map((iface, idx) => {
    const manualRole = isDynamic(iface) ? null : roleFor(settings, routerId, iface.name);
    const rec = recs[idx];
    const recommendedUplink = rec.recommendedUplink;
    const candidateUplink = idx === bestCandidateIdx;
    const recommendedRole = rec.recommendedRole;
    const rate = Math.max(0, Number(iface.rxSpeedBps) || 0) + Math.max(0, Number(iface.txSpeedBps) || 0);
    const running = truthy(iface.running);
    const disabled = truthy(iface.disabled);
    const trafficMeasured = truthy(iface.rateKnown) && rate >= 1000; // Audit46 #10
    const logical = isLogicalInterface(iface);
    // Interface logis (VLAN 100/200, WireGuard, loopback, bridge, VPN)
    // bukan port fisik: running/traffic-nya memang layanan yang sedang
    // jalan, bukan "port kosong ternyata aktif". Tanda kosong lama pada
    // interface logis aktif diabaikan labelnya (tampil Jalur Layanan)
    // tanpa peringatan/prompt berulang; port fisik ether/sfp aktif
    // tetap diperingatkan agar Imam meluruskan tandanya.
    const logicalActive = logical && !disabled &&
      (running || trafficMeasured || recommendedUplink);
    const logicalUnusedIgnored = manualRole === 'unused' && logicalActive;
    const effectiveRole = logicalUnusedIgnored
      ? (recommendedUplink ? 'uplink' : 'used')
      : (manualRole || recommendedRole);
    // Link aktif saja sudah membuktikan port fisik tidak kosong.
    const activeUnused = manualRole === 'unused' && !disabled && !logical &&
      (running || recommendedUplink);

    let status = iface.status;
    let statusLabel = iface.statusLabel;
    let alarm = truthy(iface.alarm); // Audit46 #10
    if (logicalUnusedIgnored) {
      status = 'up';
      statusLabel = recommendedUplink
        ? 'Jalur Internet (interface logis aktif)'
        : 'Jalur Layanan (interface logis aktif)';
      alarm = false;
    } else if (manualRole === 'unused' && !disabled) {
      status = 'unused';
      statusLabel = activeUnused
        ? 'Ditandai kosong — ternyata aktif, perlu dicek'
        : logical
          ? 'Tidak dimonitor (interface logis)'
          : 'Port Kosong (tidak dimonitor)';
      alarm = false;
    } else if ((manualRole === 'used' || manualRole === 'uplink') &&
        !running && !disabled && !isDynamic(iface)) {
      status = 'down';
      statusLabel = 'LINK DOWN';
      alarm = true;
    }
    return {
      ...iface,
      manualRole,
      effectiveRole,
      roleLabel: ROLE_LABELS[effectiveRole] || null,
      recommendedRole,
      recommendedUplink,
      candidateUplink,
      recommendationReason: (recommendedUplink || candidateUplink) ? rec.reason : null,
      recommendationScore: rec.score,
      uplinkEvidence: recommendedUplink,
      uplinkEvidenceSource: recommendedUplink && ev ? ev.source || null : null,
      activeUnused,
      isLogical: logical,
      logicalUnusedIgnored,
      needsMonitorPrompt: activeUnused,
      trafficMeasured,
      activeUnusedReason: !activeUnused ? null
        : recommendedUplink && trafficMeasured ? 'route-and-traffic'
        : recommendedUplink ? 'route'
        : trafficMeasured ? 'running-and-traffic'
        : 'running',
      isWan: manualRole ? manualRole === 'uplink' : recommendedUplink,
      status,
      statusLabel,
      alarm
    };
  }).sort((a, b) => {
    if (a.isWan !== b.isWan) return a.isWan ? -1 : 1;
    if (truthy(a.isDynamic) !== truthy(b.isDynamic)) return truthy(a.isDynamic) ? 1 : -1;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

/**
 * Pilih interface WAN untuk traffic, pola sederhana upstream AliJaya
 * (nama ISP/WAN, lalu interface pertama) sesudah bukti yang lebih kuat:
 *   1. pilihan manual Imam (Jalur Internet),
 *   2. bukti rute/DHCP/PPPoE-client/NAT (detectedWanName),
 *   3. nama/komentar ISP/WAN/uplink/internet yang sedang running,
 *   4. port ether1/sfp pertama yang running (live: ether1-HIMNET di
 *      MikroTik PPPoE dan ether1 di MikroTik Voucher),
 *   5. port fisik ether/sfp running pertama.
 * Langkah 3-5 adalah PERKIRAAN berlabel (source name/port/first),
 * bukan bukti rute: tanpa fallback ini speedometer/kartu gabungan
 * tampil -- selamanya hanya karena rute tidak terbaca, padahal
 * upstream menampilkan angka dari interface yang sama. Interface
 * distribusi (hotspot/voucher/OLT/payment/LAN/bridge/pelanggan),
 * dinamis, nonaktif, dan yang ditandai Port Kosong tidak pernah
 * jadi perkiraan. Pilihan manual/rute selalu mengalahkan perkiraan,
 * jadi Imam cukup memilih Jalur Internet sekali di Pengaturan bila
 * perkiraannya salah.
 */
/** Port fisik LAN1 (ether1/sfp1, boleh bersufiks nama mis.
 * ether1-HIMNET). Disabled/link-down TETAP LAN1: kunci ether1
 * tidak boleh lepas hanya karena port sedang mati/nonaktif lalu
 * traffic diam-diam pindah ke interface distribusi lain (rate 0
 * jujur lebih benar daripada angka port lain). Interface logis
 * (VLAN/bridge/VPN) yang kebetulan bernama ether1 bukan port. */
function isLan1Interface(iface) {
  if (!iface || isDynamic(iface) || isLogicalInterface(iface)) return false;
  const name = String(iface.name || '').trim();
  return /^ether1(?:$|[^0-9])/i.test(name) ||
    /^sfp(?:-?sfp)?1(?:$|[^0-9])/i.test(name) ||
    /^lan1(?:$|[^0-9])/i.test(name);
}
/** Urutan kunci LAN1: ether1 persis/bersufiks menang atas sfp1
 * dan nama LAN1, apa pun urutan daftar dari MikroTik. */
function lan1Rank(iface) {
  const name = String(iface && iface.name || '').trim();
  if (/^ether1(?:$|[^0-9])/i.test(name)) return 0;
  if (/^sfp(?:-?sfp)?1(?:$|[^0-9])/i.test(name)) return 1;
  if (/^lan1(?:$|[^0-9])/i.test(name)) return 2;
  return 9;
}

function chooseUplinkWithSource(interfaces, settings, routerId, detectedWanName) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  // Keputusan Imam 2026-12-25: internet masuk LAN1 di masing-masing
  // MikroTik (PPPoE dan Voucher). Bila port LAN1 ada, HANYA itu yang
  // dibaca sebagai WAN — pilihan manual/rute/nama yang menunjuk
  // interface lain (VLAN/bridge/ether distribusi ke OLT/pelanggan)
  // tidak boleh menggelembungkan speedometer dengan traffic lokal
  // yang sama berulang. LAN1 link-down tetap LAN1 (rate 0 jujur),
  // bukan pindah diam-diam ke port lain.
  const lan1 = list.filter(isLan1Interface)
    .sort((a, b) => lan1Rank(a) - lan1Rank(b))[0] || null;
  if (lan1) {
    const manualLan1 = roleFor(settings, routerId, lan1.name) === 'uplink';
    return { name: lan1.name,
      source: manualLan1 ? 'manual' : detectedWanName === lan1.name ? 'route' : 'port' };
  }
  const manual = list.find(iface => !isDynamic(iface) &&
    roleFor(settings, routerId, iface.name) === 'uplink');
  // Penandaan lama pada interface yang kini Nonaktif tidak boleh
  // mengalahkan bukti rute ether1 dan membuat traffic 0 palsu.
  if (manual && !truthy(manual.disabled)) {
    return { name: manual.name, source: 'manual' };
  }
  // Bukti rute/DHCP/PPPoE/NAT yang pasti tidak boleh dimatikan tanda
  // manual lama "Jalur Layanan"/"Port Kosong" (mis. hasil tandai massal):
  // traffic gabungan Voucher hilang padahal uplink terbukti. Tanda manual
  // yang bertentangan tetap tampil di Pengaturan untuk diluruskan Imam
  // dengan tombol Pakai Jalur Ini; hanya pilihan manual Jalur Internet
  // lain (di atas) yang mengalahkan deteksi.
  if (detectedWanName && list.some(iface => iface.name === detectedWanName &&
      !isDynamic(iface) && !truthy(iface.disabled))) {
    return { name: detectedWanName, source: 'route' };
  }
  const usable = list.filter(iface => iface && iface.name &&
    !isDynamic(iface) && !truthy(iface.disabled) && truthy(iface.running) &&
    roleFor(settings, routerId, iface.name) !== 'unused');
  const special = (iface) =>
    isSpecialInterfaceText(`${iface.name || ''} ${iface.comment || ''}`);
  const byName = usable.find(iface => !special(iface) &&
    hasKeywordToken(`${iface.name || ''} ${iface.comment || ''}`,
      UPLINK_INTERFACE_KEYWORDS));
  if (byName) return { name: byName.name, source: 'name' };
  const physical = usable.filter(iface => !special(iface) &&
    /^(ether|sfp)/i.test(String(iface.name || '')));
  const firstPort = physical.find(iface =>
    /^ether1(?:$|[^0-9])|^sfp(?:-?sfp)?1(?:$|[^0-9])/i.test(String(iface.name || '')));
  if (firstPort) return { name: firstPort.name, source: 'port' };
  if (physical.length) return { name: physical[0].name, source: 'first' };
  return { name: null, source: null };
}

function chooseUplink(interfaces, settings, routerId, detectedWanName) {
  return chooseUplinkWithSource(interfaces, settings, routerId, detectedWanName).name;
}


/**
 * Satu alarm akar per rantai induk-anak: ether4 down membuat
 * vlan100/vlan200 (vlanParent ether4) dan bridge yang semua
 * anggotanya down ikut alarm; yang dilaporkan hanya akarnya
 * (port fisik), anaknya dicatat sebagai suppressed agar ticker/
 * suara tidak membunyikan satu kejadian berkali-kali. Status
 * matrix anak tetap down/alarm apa adanya, hanya peringatan
 * gabungan yang didedupe. Mengembalikan salinan beranotasi
 * alarmRoot/alarmSuppressedBy + daftar roots/suppressed.
 */
function dedupeInterfaceAlarms(interfaces) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  const byName = new Map(list.map(i => [String(i && i.name || ''), i]));
  const parentsOf = (iface) => {
    if (!iface) return [];
    const out = [];
    const direct = iface.vlanParent || iface.parentInterface || null;
    if (direct && byName.has(String(direct))) out.push(byName.get(String(direct)));
    if (String(iface.type || '').toLowerCase() === 'bridge') {
      const members = list.filter(m => m && !truthy(m.disabled) &&
        String(m.bridgePort || '') === String(iface.name || ''));
      // Bridge hanya anak dari anggotanya bila tidak ada anggota
      // yang masih link: bridge down padahal anggota up adalah
      // masalah bridge sendiri, bukan akar di port fisik.
      if (members.length && members.every(m => !truthy(m.running))) {
        out.push(...members);
      }
    }
    return out;
  };
  const rootOf = (iface, seen = new Set()) => {
    if (!iface || seen.has(String(iface.name || ''))) return iface;
    seen.add(String(iface.name || ''));
    for (const parent of parentsOf(iface)) {
      if (parent && parent.alarm && String(parent.name) !== String(iface.name)) {
        return rootOf(parent, seen);
      }
    }
    return iface;
  };
  const annotated = list.map((iface) => {
    if (!iface || !iface.alarm) {
      return { ...iface, alarmRoot: null, alarmSuppressedBy: null };
    }
    const root = rootOf(iface);
    const rootName = root ? String(root.name || '') : null;
    const suppressed = rootName && rootName !== String(iface.name || '');
    return {
      ...iface,
      alarmRoot: rootName,
      alarmSuppressedBy: suppressed ? rootName : null
    };
  });
  const roots = annotated.filter(i => i.alarm && !i.alarmSuppressedBy);
  const suppressed = annotated.filter(i => i.alarm && i.alarmSuppressedBy)
    .map(i => ({ name: i.name, root: i.alarmSuppressedBy }));
  // Anak yang disembunyikan menempel ke akarnya untuk pesan gabungan.
  for (const root of roots) {
    root.alarmSuppressed = suppressed
      .filter(x => x.root === String(root.name || '')).map(x => x.name);
  }
  return { interfaces: annotated, roots, suppressed };
}

module.exports = {
  ROLES,
  ROLE_LABELS,
  normalizeRoles,
  rolesFromSettings,
  roleFor,
  setRole,
  detectUplinkEvidence, addsDefaultRoute,
  recommendation,
  applyRoles,
  isLogicalInterface,
  chooseUplink,
  chooseUplinkWithSource,
  isLan1Interface,
  hasKeywordToken,
  isSpecialInterfaceText,
  SPECIAL_INTERFACE_KEYWORDS,
  UPLINK_INTERFACE_KEYWORDS,
  dedupeInterfaceAlarms
};
