'use strict';

/**
 * Penandaan interface MikroTik di aplikasi saja (settings.json).
 * Tidak pernah mengubah port/interface di MikroTik.
 * Role: uplink | used | unused.
 */
const ROLES = new Set(['uplink', 'used', 'unused']);
const ROLE_LABELS = {
  uplink: 'Uplink Utama',
  used: 'Dipakai',
  unused: 'Tidak Dipakai'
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
      let role = String(roleRaw || '').trim().toLowerCase();
      if (!name || name.startsWith('<') || !ROLES.has(role)) continue;
      // Satu router hanya boleh punya satu Uplink Utama.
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
  const role = String(roleRaw || '').trim().toLowerCase();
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

function isDynamic(iface) {
  const name = String(iface && iface.name || '');
  const type = String(iface && iface.type || '').toLowerCase();
  return Boolean(iface && iface.isDynamic) || type === 'pppoe-in' || /^<pppoe[- >]/i.test(name);
}

function recommendation(iface, detectedWanName) {
  if (!iface || isDynamic(iface) || iface.disabled) {
    return { recommendedRole: null, recommendedUplink: false, score: -1, reason: null };
  }
  const name = String(iface.name || '');
  const text = `${name} ${iface.comment || ''}`.toLowerCase();
  const rate = Math.max(0, Number(iface.rxSpeedBps) || 0) + Math.max(0, Number(iface.txSpeedBps) || 0);
  const bytes = Math.max(0, Number(iface.bytesIn) || 0) + Math.max(0, Number(iface.bytesOut) || 0);

  // Ether8-Ke Payment dan fungsi khusus lain tidak diasumsikan uplink.
  const special = /payment|pembayaran|hotspot|voucher|olt|pon|onu|ont|lokal|local|management|mgmt|bridge/.test(text) || /(^|[^a-z0-9])lan([^a-z0-9]|$)/.test(text);
  let score = 0;
  const reasons = [];
  if (detectedWanName && name === detectedWanName) {
    score += 100;
    reasons.push('dipakai rute internet MikroTik');
  }
  if (/(^|[^a-z0-9])(isp|wan|uplink|internet|gateway)([^a-z0-9]|$)/.test(text)) {
    score += 45;
    reasons.push('nama/komentar menunjukkan uplink');
  }
  if (/^vlan\d+/i.test(name)) {
    score += 18;
    reasons.push('interface VLAN yang mungkin jalur uplink');
  }
  if (/^ether1(?:$|[^0-9])/i.test(name) || /^sfp/i.test(name)) score += 10;
  if (iface.running) score += 15;
  if (iface.rateKnown && rate > 0) {
    score += Math.min(35, Math.log10(rate + 1) * 5);
    reasons.push('traffic nyata terbaca');
  } else if (bytes > 0) {
    score += 5;
  }
  if (special && !(detectedWanName && name === detectedWanName)) score -= 80;

  const recommendedUplink = score >= 45 && iface.running;
  let recommendedRole = null;
  if (recommendedUplink) recommendedRole = 'uplink';
  else if (iface.running || bytes > 0 || iface.linkDowns > 0 || special) recommendedRole = 'used';
  else recommendedRole = 'unused';
  return {
    recommendedRole,
    recommendedUplink,
    score: Math.round(score),
    reason: reasons.length ? reasons.join(', ') : null
  };
}

function applyRoles(interfaces, settings, routerId, detectedWanName) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  const recs = list.map(iface => recommendation(iface, detectedWanName));
  // Hanya kandidat skor tertinggi yang ditandai rekomendasi uplink,
  // supaya tombol Pakai Ini tidak membingungkan.
  let bestIdx = -1;
  recs.forEach((rec, idx) => {
    if (rec.recommendedUplink && (bestIdx < 0 || rec.score > recs[bestIdx].score)) bestIdx = idx;
  });

  return list.map((iface, idx) => {
    const manualRole = isDynamic(iface) ? null : roleFor(settings, routerId, iface.name);
    const rec = recs[idx];
    const recommendedUplink = idx === bestIdx;
    const recommendedRole = recommendedUplink ? 'uplink'
      : (rec.recommendedRole === 'uplink' ? 'used' : rec.recommendedRole);
    const effectiveRole = manualRole || (iface.isWan ? 'uplink' : recommendedRole);
    const rate = Math.max(0, Number(iface.rxSpeedBps) || 0) + Math.max(0, Number(iface.txSpeedBps) || 0);
    const activeUnused = manualRole === 'unused' && Boolean(iface.running) &&
      Boolean(iface.rateKnown) && rate >= 1000;

    let status = iface.status;
    let statusLabel = iface.statusLabel;
    let alarm = Boolean(iface.alarm);
    if (manualRole === 'unused' && !iface.disabled) {
      status = 'unused';
      statusLabel = activeUnused ? 'Tidak Dipakai (sekarang aktif)' : 'Tidak Dipakai';
      alarm = false;
    } else if ((manualRole === 'used' || manualRole === 'uplink') &&
        !iface.running && !iface.disabled && !isDynamic(iface)) {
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
      recommendationReason: recommendedUplink ? rec.reason : null,
      recommendationScore: rec.score,
      activeUnused,
      needsMonitorPrompt: activeUnused,
      isWan: manualRole ? manualRole === 'uplink' : Boolean(iface.isWan),
      status,
      statusLabel,
      alarm
    };
  }).sort((a, b) => {
    if (a.isWan !== b.isWan) return a.isWan ? -1 : 1;
    if (Boolean(a.isDynamic) !== Boolean(b.isDynamic)) return a.isDynamic ? 1 : -1;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

function chooseUplink(interfaces, settings, routerId, detectedWanName) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  const manual = list.find(iface => !isDynamic(iface) &&
    roleFor(settings, routerId, iface.name) === 'uplink');
  if (manual) return manual.name;
  // Bila admin sudah menandai interface lain tetapi belum memilih uplink,
  // jangan diam-diam menganggap deteksi lama pasti benar untuk Voucher.
  // Deteksi rute tetap dipakai hanya bila belum ada penandaan sama sekali
  // atau interface terdeteksi tidak ditandai Tidak Dipakai/Dipakai.
  if (detectedWanName) {
    const detectedRole = roleFor(settings, routerId, detectedWanName);
    if (!detectedRole) return detectedWanName;
  }
  return null;
}

module.exports = {
  ROLES,
  ROLE_LABELS,
  normalizeRoles,
  rolesFromSettings,
  roleFor,
  setRole,
  recommendation,
  applyRoles,
  chooseUplink
};
