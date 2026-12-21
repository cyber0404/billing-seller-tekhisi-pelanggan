'use strict';
/**
 * Fallback snapshot NOC cache untuk dashboard/full.
 *
 * techMonitoring bisa gagal/unknown (query MikroTik timeout) atau
 * mengembalikan 0 mencurigakan (0 online/0 AP/0 user voucher/0
 * traffic padahal NOC live menunjukkan ratusan) sementara snapshot
 * NOC cache masih segar. Dalam keadaan itu angka NOC cache dipakai
 * DENGAN label sumber + umur, bukan 0 palsu dan bukan diklaim live.
 * Bila tidak ada cache segar, angka yang belum terbaca tetap null.
 * Murni terhadap input (fixture bisa memanggil langsung).
 */
const NOC_FALLBACK_COUNT_MAX_AGE_MS = 30 * 60 * 1000;
const NOC_FALLBACK_TRAFFIC_MAX_AGE_MS = 5 * 60 * 1000;
function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function mergeNocCacheFallback(monitoring, nocSnapshot, now = Date.now()) {
  const mon = monitoring && typeof monitoring === 'object' ? monitoring : {};
  const counts = { ...(mon.counts || {}) };
  let apVoucher = mon.apVoucher && typeof mon.apVoucher === 'object'
    ? { ...mon.apVoucher } : { available: false, total: null, enabled: null, online: null, offline: null, disabled: null, items: [] };
  const routers = (Array.isArray(mon.routers) ? mon.routers : []).map(r => ({
    ...r, traffic: r && r.traffic ? { ...r.traffic } : r && r.traffic
  }));
  const trafficTotal = { ...(mon.trafficTotal || {}) };
  const payload = nocSnapshot && nocSnapshot.payload ? nocSnapshot.payload
    : (nocSnapshot && nocSnapshot.clients ? nocSnapshot : null);
  const nocTs = payload ? finiteOrNull(payload.timestamp) : null;
  const nocAgeMs = nocTs !== null ? Math.max(0, now - nocTs)
    : (nocSnapshot ? finiteOrNull(nocSnapshot.ageMs) : null);
  const meta = {
    source: 'techMonitoring',
    fallback: false,
    fallbackFields: [],
    techSnapshotTs: finiteOrNull(mon.serverTime),
    nocSnapshotTs: nocTs,
    nocAgeMs,
    label: null
  };
  const finish = () => {
    counts.source = meta.fallback ? 'NOC cache' : (counts.source || 'techMonitoring');
    if (meta.fallback) { counts.snapshotTs = nocTs; counts.ageMs = nocAgeMs; }
    return { ...mon, counts, apVoucher, routers, trafficTotal, monitoringMeta: meta };
  };
  if (!payload || nocAgeMs === null) {
    meta.label = 'Monitoring langsung belum terbaca dan snapshot NOC cache belum ada.';
    return finish();
  }
  const clients = payload.clients || {};
  const cats = clients.categories || {};
  const nocAp = clients.apVoucher || {};
  const catAp = cats.apVoucher || {};
  const secret = cats.pppoeSecrets || {};
  const billingOnline = finiteOrNull(nocAp.billingSecretOnline ?? secret.billingSecretOnline);
  const secretOnline = finiteOrNull(secret.online ?? (clients.pppoe && clients.pppoe.active) ?? nocAp.secretOnline);
  const secretTotal = finiteOrNull(secret.total ?? (clients.pppoe && clients.pppoe.total) ?? nocAp.secretTotal);
  const apOnline = finiteOrNull(catAp.online ?? nocAp.online);
  const apEnabled = finiteOrNull(catAp.enabled ?? nocAp.enabled);
  const apTotal = finiteOrNull(catAp.total ?? nocAp.total);
  const apOffline = finiteOrNull(catAp.offline ?? nocAp.offline);
  const voucherUsers = finiteOrNull(cats.voucherUsersOnline
    ?? (clients.hotspot && clients.hotspot.activeUsers));
  const voucherSessions = finiteOrNull(cats.voucherSessionsOnline
    ?? (clients.hotspot && clients.hotspot.activeSessions)
    ?? (clients.hotspot && clients.hotspot.active));
  const countsFresh = nocAgeMs <= NOC_FALLBACK_COUNT_MAX_AGE_MS;
  const trafficFresh = nocAgeMs <= NOC_FALLBACK_TRAFFIC_MAX_AGE_MS;
  const mark = (field) => {
    if (!meta.fallbackFields.includes(field)) meta.fallbackFields.push(field);
    meta.fallback = true;
  };

  // Total/terisolir dari DB billing di snapshot NOC bila monitoring
  // langsung gagal total (null), agar kartu tidak setengah kosong.
  if (countsFresh) {
    if (counts.total === null || counts.total === undefined) {
      const t = finiteOrNull(clients.billing && clients.billing.total)
        ?? finiteOrNull(cats.billingCustomers && cats.billingCustomers.total);
      if (t !== null) { counts.total = t; mark('counts.total'); }
    }
    if (counts.isolated === null || counts.isolated === undefined) {
      const iso = finiteOrNull(clients.billing && clients.billing.suspended)
        ?? finiteOrNull(cats.billingCustomers && cats.billingCustomers.suspended);
      if (iso !== null) { counts.isolated = iso; mark('counts.isolated'); }
    }
  }

  // ── Pelanggan tagihan online/offline + sesi PPPoE ──
  const pppoeBad = counts.online === null || counts.online === undefined
    || counts.pppoeActive === null || counts.pppoeActive === undefined
    || (counts.pppoeActive === 0 && secretOnline > 0)
    || (counts.online === 0 && billingOnline > 0);
  if (pppoeBad && countsFresh && (billingOnline !== null || secretOnline !== null)) {
    const online = billingOnline !== null ? billingOnline
      : (secretOnline !== null && apOnline !== null ? Math.max(0, secretOnline - apOnline) : null);
    if (online !== null) {
      const activeCustomers = finiteOrNull(counts.billingCustomers && counts.billingCustomers.active)
        ?? finiteOrNull(cats.billingCustomers && cats.billingCustomers.active)
        ?? finiteOrNull(clients.billing && clients.billing.active);
      // billingSecretOnline ikut menghitung sesi pelanggan terisolir;
      // pelanggan aktif online tidak boleh melebihi pelanggan aktif
      // agar online+offline+terisolir rekonsiliasi dengan total.
      counts.online = activeCustomers !== null ? Math.min(online, activeCustomers) : online;
      counts.offline = activeCustomers !== null ? Math.max(0, activeCustomers - online) : null;
      counts.billingCustomers = {
        ...(counts.billingCustomers || {}),
        total: counts.total ?? null,
        active: activeCustomers,
        isolated: counts.isolated ?? null,
        online: counts.online, offline: counts.offline
      };
      mark('counts.online');
    }
    if (secretOnline !== null) { counts.pppoeActive = secretOnline; mark('counts.pppoeActive'); }
    if (secretTotal !== null || secretOnline !== null) {
      counts.pppoeSecrets = {
        total: secretTotal,
        enabled: finiteOrNull(secret.enabled ?? (clients.pppoe && clients.pppoe.enabled) ?? nocAp.secretEnabled),
        online: secretOnline,
        offline: finiteOrNull(secret.offline ?? (clients.pppoe && clients.pppoe.offline) ?? nocAp.secretOffline),
        disabled: finiteOrNull(secret.disabled ?? (clients.pppoe && clients.pppoe.disabled) ?? nocAp.disabledSecretTotal),
        billingSecretTotal: finiteOrNull(nocAp.billingSecretTotal ?? secret.billingSecretTotal),
        billingSecretOnline: billingOnline
      };
    }
  }

  // ── AP Voucher ──
  const apBad = !apVoucher.available || apVoucher.online === null || apVoucher.online === undefined
    || (apVoucher.online === 0 && apOnline > 0);
  if (apBad && countsFresh && apOnline !== null) {
    apVoucher = {
      ...apVoucher,
      available: true,
      total: apTotal, enabled: apEnabled, online: apOnline,
      offline: apOffline !== null ? apOffline
        : (apEnabled !== null ? Math.max(0, apEnabled - apOnline) : null),
      disabled: finiteOrNull(catAp.disabled ?? nocAp.disabled),
      secretTotal, secretOnline,
      billingSecretTotal: finiteOrNull(nocAp.billingSecretTotal ?? secret.billingSecretTotal),
      billingSecretOnline: billingOnline,
      items: Array.isArray(nocAp.items)
        ? nocAp.items.map(({ sales, ...rest }) => ({ ...rest, sales: null })) : (apVoucher.items || []),
      source: 'NOC cache', snapshotTs: nocTs, ageMs: nocAgeMs
    };
    counts.apVoucher = {
      available: true, total: apVoucher.total, enabled: apVoucher.enabled,
      online: apVoucher.online, offline: apVoucher.offline, disabled: apVoucher.disabled
    };
    mark('apVoucher');
  }

  // ── User/sesi voucher ──
  const voucherBad = counts.voucherUsersOnline === null || counts.voucherUsersOnline === undefined
    || counts.voucherActive === null || counts.voucherActive === undefined
    || (counts.voucherUsersOnline === 0 && voucherUsers > 0)
    || (counts.voucherActive === 0 && voucherSessions > 0);
  if (voucherBad && countsFresh && (voucherUsers !== null || voucherSessions !== null)) {
    if (voucherUsers !== null) counts.voucherUsersOnline = voucherUsers;
    counts.voucherActive = voucherSessions !== null ? voucherSessions : voucherUsers;
    mark('counts.voucherUsersOnline');
  }

  // ── Traffic PPPoE / Voucher / gabungan uplink ──
  const nocTraffic = payload.traffic || {};
  const trafficBad = (t, nocT) => !t || t.rateKnown !== true
    || finiteOrNull(t.rxBps) === null || finiteOrNull(t.txBps) === null
    || ((t.rxBps === 0 && t.txBps === 0)
      && nocT && (finiteOrNull(nocT.rxBps) > 0 || finiteOrNull(nocT.txBps) > 0));
  const nocRate = (t) => t && finiteOrNull(t.rxBps) !== null && finiteOrNull(t.txBps) !== null
    ? {
      rxBps: Number(t.rxBps), txBps: Number(t.txBps),
      rateKnown: t.rateKnown !== false,
      complete: t.complete !== undefined ? Boolean(t.complete) : t.rateKnown !== false,
      partial: Boolean(t.partial) || t.rateKnown === false,
      interface: t.interface || null,
      source: 'NOC cache', snapshotTs: nocTs, ageMs: nocAgeMs
    } : null;
  if (trafficFresh) {
    const pairs = [
      ['pppoe', nocTraffic.pppoe],
      ['voucher', nocTraffic.voucher || nocTraffic.hotspot],
      ['wan', nocTraffic.combined || nocTraffic.wan || nocTraffic.total]
    ];
    for (const [key, nocT] of pairs) {
      const rate = nocRate(nocT);
      if (rate && trafficBad(trafficTotal[key], nocT)) {
        trafficTotal[key] = rate;
        if (key === 'wan') trafficTotal.combined = rate;
        mark(`trafficTotal.${key}`);
      }
    }
    if (trafficTotal.wan) {
      trafficTotal.complete = Boolean(trafficTotal.wan.complete);
      trafficTotal.partial = Boolean(trafficTotal.wan.partial);
    }
  }

  // ── Per-router: sesi/traffic router peran PPPoE & Voucher ──
  if (meta.fallback && countsFresh) {
    const roleIds = {
      pppoe: payload.routers && payload.routers.pppoe ? String(payload.routers.pppoe.id) : null,
      voucher: payload.routers && payload.routers.voucher ? String(payload.routers.voucher.id) : null
    };
    for (const r of routers) {
      const isPppoe = (roleIds.pppoe && String(r.id) === roleIds.pppoe) || r.role === 'pppoe';
      const isVoucher = (roleIds.voucher && String(r.id) === roleIds.voucher) || r.role === 'voucher';
      if (isPppoe && secretOnline !== null
        && (r.pppoeActive === null || r.pppoeActive === undefined || (r.pppoeActive === 0 && secretOnline > 0))) {
        r.pppoeActive = secretOnline; r.dataSource = 'NOC cache'; r.fallbackAgeMs = nocAgeMs;
      }
      if (isVoucher && voucherSessions !== null
        && (r.hotspotActive === null || r.hotspotActive === undefined || (r.hotspotActive === 0 && voucherSessions > 0))) {
        r.hotspotActive = voucherSessions; r.dataSource = 'NOC cache'; r.fallbackAgeMs = nocAgeMs;
      }
      if (trafficFresh && r.traffic) {
        if (isPppoe && trafficBad(r.traffic.pppoe, nocTraffic.pppoe) && nocRate(nocTraffic.pppoe)) {
          r.traffic.pppoe = nocRate(nocTraffic.pppoe);
        }
        if (isVoucher && trafficBad(r.traffic.voucher, nocTraffic.voucher || nocTraffic.hotspot)
          && nocRate(nocTraffic.voucher || nocTraffic.hotspot)) {
          r.traffic.voucher = nocRate(nocTraffic.voucher || nocTraffic.hotspot);
        }
      }
    }
  }

  if (meta.fallback) {
    meta.source = 'NOC cache';
    const ageSec = Math.round(nocAgeMs / 1000);
    meta.label = `Sebagian data jaringan dari snapshot NOC cache (umur ${ageSec} detik) karena monitoring langsung belum terbaca/0.`;
    counts.available = true;
  } else if (!countsFresh && (pppoeBad || apBad || voucherBad)) {
    meta.label = 'Monitoring langsung belum terbaca dan snapshot NOC cache sudah terlalu lama; angka ditampilkan belum terbaca, bukan 0.';
  }
  return finish();
}


module.exports = { mergeNocCacheFallback, NOC_FALLBACK_COUNT_MAX_AGE_MS, NOC_FALLBACK_TRAFFIC_MAX_AGE_MS };
