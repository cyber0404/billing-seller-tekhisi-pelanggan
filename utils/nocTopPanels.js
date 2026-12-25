'use strict';

/**
 * Panel ringkas NOC pengganti tabel Interface (keputusan Imam
 * 2026-12-21): 5 PPPoE bandwidth terbanyak hari ini, 5 PPPoE
 * offline terlama, 5 PPPoE paling sering offline hari ini.
 * (5 Seller penjualan terbanyak dihitung nocService dari DB,
 * tanpa nominal/omzet.)
 *
 * Kejujuran angka:
 *  - Bandwidth hari ini = delta counter byte interface sesi PPPoE
 *    yang benar-benar teramati sejak pencatatan aktif hari itu.
 *    Pengamatan pertama hanya jadi acuan (byte kumulatif sesi lama
 *    tidak diklaim sebagai pemakaian hari ini). Counter reset
 *    (sesi baru) dihitung dari byte sesi baru yang teramati.
 *  - Offline sejak = pertama teramati offline oleh pelacak ini;
 *    yang sudah offline sebelum pelacak jalan dihitung sejak
 *    pertama teramati, bukan karangan.
 *  - Sering offline = jumlah transisi online -> offline yang
 *    teramati hari ini (WIB). Baseline offline tidak dihitung.
 *  - Fetch MikroTik gagal = pemanggil tidak memberi makan pelacak,
 *    jadi router putus tidak membuat semua user "offline".
 *
 * State JSON di data/ (tidak ikut manifest update) agar hitungan
 * hari ini selamat dari restart.
 */

const fs = require('fs');
const path = require('path');

function wibDayKey(now) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(now));
}

function cleanText(raw, fallback) {
  const text = String(raw || '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return text || String(fallback || '').slice(0, 80);
}

function createTopPanelsTracker(options = {}) {
  const filePath = options.filePath || null;
  // username -> { label, secret, category, online, offlineSince,
  //   offlineCount, day, downBytes, upBytes, lastDown, lastUp }
  let users = new Map();
  let loaded = false;
  let dirty = false;
  let lastPersistAt = 0;
  let lastObservedAt = null;

  function load() {
    loaded = true;
    if (!filePath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      for (const [name, u] of Object.entries((raw && raw.users) || {})) {
        if (!u || typeof u !== 'object') continue;
        users.set(name, {
          label: cleanText(u.label, name),
          secret: cleanText(u.secret, name),
          category: u.category === 'ap' ? 'ap' : 'pelanggan',
          online: u.online === true,
          offlineSince: Number.isFinite(u.offlineSince) ? u.offlineSince : null,
          offlineCount: Number.isFinite(u.offlineCount) ? u.offlineCount : 0,
          day: typeof u.day === 'string' ? u.day : null,
          downBytes: Number.isFinite(u.downBytes) ? u.downBytes : 0,
          upBytes: Number.isFinite(u.upBytes) ? u.upBytes : 0,
          lastDown: Number.isFinite(u.lastDown) ? u.lastDown : null,
          lastUp: Number.isFinite(u.lastUp) ? u.lastUp : null
        });
      }
      if (Number.isFinite(raw && raw.lastObservedAt)) lastObservedAt = raw.lastObservedAt;
    } catch (_) {
      users = new Map();
    }
  }

  function persist(now, force) {
    if (!filePath || !dirty) return;
    if (!force && now - lastPersistAt < 30000) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        users: Object.fromEntries(users), lastObservedAt, savedAt: now
      }));
      fs.renameSync(tmp, filePath);
      lastPersistAt = now;
      dirty = false;
    } catch (_) { /* gagal simpan tidak mengganggu NOC */ }
  }

  /**
   * roster: [{ username, label, category }] secret PPPoE aktif.
   * active: Map username -> { downBytes, upBytes } counter kumulatif
   * interface sesi (null bila interface sesi belum terbaca), hanya
   * untuk yang online. Username tidak ada di active = offline.
   */
  function observe(roster, active, now = Date.now()) {
    if (!loaded) load();
    const day = wibDayKey(now);
    const seen = new Set();
    for (const entry of roster || []) {
      const username = String((entry && entry.username) || '').trim();
      if (!username || seen.has(username)) continue;
      seen.add(username);
      const label = cleanText(entry.label, username);
      const category = entry.category === 'ap' ? 'ap' : 'pelanggan';
      const session = active && active.has(username) ? active.get(username) : undefined;
      const isOnline = session !== undefined;
      let u = users.get(username);
      if (!u) {
        u = {
          label, secret: username, category,
          online: isOnline,
          offlineSince: isOnline ? null : now,
          offlineCount: 0, day,
          downBytes: 0, upBytes: 0,
          lastDown: session && Number.isFinite(session.downBytes) ? session.downBytes : null,
          lastUp: session && Number.isFinite(session.upBytes) ? session.upBytes : null
        };
        users.set(username, u);
        dirty = true;
        continue;
      }
      if (u.day !== day) {
        // Hari WIB berganti: hitungan harian mulai lagi, acuan counter
        // dipertahankan agar delta sesudah tengah malam tetap terhitung.
        u.day = day;
        u.offlineCount = 0;
        u.downBytes = 0;
        u.upBytes = 0;
        dirty = true;
      }
      if (u.label !== label || u.category !== category) {
        u.label = label; u.category = category; dirty = true;
      }
      if (isOnline && !u.online) {
        u.online = true;
        u.offlineSince = null;
        u.lastDown = session && Number.isFinite(session.downBytes) ? session.downBytes : null;
        u.lastUp = session && Number.isFinite(session.upBytes) ? session.upBytes : null;
        dirty = true;
      } else if (!isOnline && u.online) {
        u.online = false;
        u.offlineSince = now;
        u.offlineCount += 1;
        u.lastDown = null;
        u.lastUp = null;
        dirty = true;
      } else if (!isOnline && u.offlineSince === null) {
        u.offlineSince = now;
        dirty = true;
      }
      if (isOnline && session &&
          Number.isFinite(session.downBytes) && Number.isFinite(session.upBytes)) {
        if (u.lastDown !== null && u.lastUp !== null) {
          // Counter naik = delta teramati. Counter turun = sesi baru,
          // byte sesi baru yang teramati ikut terhitung.
          u.downBytes += session.downBytes >= u.lastDown
            ? session.downBytes - u.lastDown : session.downBytes;
          u.upBytes += session.upBytes >= u.lastUp
            ? session.upBytes - u.lastUp : session.upBytes;
          dirty = true;
        }
        u.lastDown = session.downBytes;
        u.lastUp = session.upBytes;
      }
    }
    for (const username of [...users.keys()]) {
      if (!seen.has(username)) { users.delete(username); dirty = true; }
    }
    lastObservedAt = now;
    persist(now, false);
  }

  function panels(now = Date.now(), limit = 5) {
    if (!loaded) load();
    const day = wibDayKey(now);
    // Daftar PPPoE = pelanggan tagihan saja. AP Voucher memang
    // memakai secret PPPoE, tetapi kategorinya terpisah dan tidak
    // boleh mengisi peringkat PPPoE pelanggan.
    const rows = [...users.values()].filter(u => u.category !== 'ap').map(u => ({
      label: u.label,
      secret: u.secret,
      category: u.category,
      online: u.online,
      offlineMs: !u.online && u.offlineSince !== null
        ? Math.max(0, now - u.offlineSince) : null,
      offlineCount: u.day === day ? u.offlineCount : 0,
      downBytes: u.day === day ? u.downBytes : 0,
      upBytes: u.day === day ? u.upBytes : 0,
      totalBytes: u.day === day ? u.downBytes + u.upBytes : 0
    }));
    const byLabel = (a, b) => a.label.localeCompare(b.label);
    return {
      available: lastObservedAt !== null,
      day,
      fetchedAt: lastObservedAt ? new Date(lastObservedAt).toISOString() : null,
      tracked: rows.length,
      topBandwidth: rows.filter(r => r.totalBytes > 0)
        .sort((a, b) => b.totalBytes - a.totalBytes || byLabel(a, b))
        .slice(0, limit),
      longestOffline: rows.filter(r => !r.online && r.offlineMs !== null)
        .sort((a, b) => b.offlineMs - a.offlineMs || byLabel(a, b))
        .slice(0, limit),
      frequentOffline: rows.filter(r => r.offlineCount > 0)
        .sort((a, b) => b.offlineCount - a.offlineCount ||
          (b.offlineMs || 0) - (a.offlineMs || 0) || byLabel(a, b))
        .slice(0, limit)
    };
  }

  return { observe, panels };
}

/**
 * Sering Terputus untuk APK teknisi: kosong hanya boleh dibaca
 * "tidak ada" bila snapshot benar segar hari ini (WIB), panel
 * tersedia, dan ada pelanggan terpantau. Snapshot basi/hari
 * kemarin/belum pernah teramati = rows null (belum terbaca),
 * bukan klaim tidak ada yang terputus.
 */
const FREQUENT_OFFLINE_MAX_AGE_MS = 15 * 60 * 1000;
function frequentOfflineForTech(snap, now = Date.now()) {
  const tp = snap && snap.payload && snap.payload.topPanels;
  const fetchedAt = tp && tp.fetchedAt ? String(tp.fetchedAt) : null;
  const fetchedMs = fetchedAt ? Date.parse(fetchedAt) : NaN;
  const ageMs = Number.isFinite(fetchedMs)
    ? Math.max(0, now - fetchedMs) : null;
  const meta = {
    available: Boolean(tp && tp.available),
    fetchedAt,
    day: tp && tp.day ? String(tp.day) : null,
    ageMs,
    tracked: tp && Number.isFinite(Number(tp.tracked))
      ? Number(tp.tracked) : null,
    stale: ageMs === null || ageMs > FREQUENT_OFFLINE_MAX_AGE_MS ||
      !tp || tp.day !== wibDayKey(now)
  };
  if (!tp || !Array.isArray(tp.frequentOffline) ||
      !meta.available || meta.stale || !meta.tracked) {
    return { rows: null, meta };
  }
  return {
    rows: tp.frequentOffline.slice(0, 5).map((r) => ({
      nama: r.label || null,
      secret: r.secret || null,
      kaliTerputus: r.offlineCount ?? null,
      online: r.online === true,
      fetchedAt
    })),
    meta
  };
}

module.exports = {
  createTopPanelsTracker, wibDayKey,
  frequentOfflineForTech, FREQUENT_OFFLINE_MAX_AGE_MS
};
