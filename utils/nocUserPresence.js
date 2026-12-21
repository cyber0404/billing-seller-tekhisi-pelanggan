'use strict';

/**
 * Pelacak kehadiran user PPPoE untuk pengumuman suara NOC.
 *
 * Aturan anti-spam (keputusan Imam 2026-12-21):
 *  - User baru offline TIDAK langsung dibunyikan: tunggu konfirmasi
 *    5 menit (anti kedip/flapping). Kembali online sebelum 5 menit
 *    = diam total, tidak ada pengumuman offline maupun online.
 *  - Sesudah 5 menit masih offline: bunyi sekali
 *    "User X baru saja offline. Kita tunggu 5 menit ke depan..."
 *    (teks menyebut sudah 5 menit agar jujur soal waktunya).
 *  - Kembali online sesudah pengumuman offline: bunyi sekali
 *    "User X baru saja online kembali."
 *  - Offline lebih dari 1 hari: bunyi pengingat tindak lanjut,
 *    lalu diulang paling cepat tiap 12 jam selama masih offline.
 *  - Gangguan massal (>10 user berubah bersamaan dalam satu poll):
 *    satu pengumuman ringkasan, bukan belasan nama berurutan.
 *  - Pengamatan pertama (baseline, mis. server baru restart tanpa
 *    state tersimpan) tidak membunyikan apa pun: user yang sudah
 *    offline sejak sebelum pelacak jalan tidak diklaim "baru offline"
 *    dan durasi offline-nya dihitung sejak pertama teramati, jadi
 *    pengingat >1 hari hanya bunyi bila benar teramati >1 hari.
 *  - Fetch MikroTik gagal = tidak ada transisi sama sekali (pemanggil
 *    hanya memberi makan pelacak bila data secret+sesi benar terbaca),
 *    jadi router/API putus tidak membunyikan semua user offline.
 *
 * State disimpan ke berkas JSON (data/, tidak ikut manifest update)
 * supaya hitungan >1 hari selamat dari restart aplikasi.
 */

const fs = require('fs');
const path = require('path');

const OFFLINE_CONFIRM_MS = 5 * 60 * 1000;
const LONG_OFFLINE_MS = 24 * 60 * 60 * 1000;
const LONG_REMINDER_INTERVAL_MS = 12 * 60 * 60 * 1000;
const MASS_THRESHOLD = 10;
const EVENT_TTL_MS = 10 * 60 * 1000;
const MAX_EVENTS_KEPT = 100;

function cleanLabel(raw, fallback) {
  const text = String(raw || '')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return text || String(fallback || 'tanpa nama').slice(0, 60);
}

function createPresenceTracker(options = {}) {
  const filePath = options.filePath || null;
  const confirmMs = options.confirmMs ?? OFFLINE_CONFIRM_MS;
  const longOfflineMs = options.longOfflineMs ?? LONG_OFFLINE_MS;
  const reminderMs = options.reminderMs ?? LONG_REMINDER_INTERVAL_MS;
  const massThreshold = options.massThreshold ?? MASS_THRESHOLD;

  // username -> { label, online, offlineSince, announcedOffline,
  //               lastLongReminderAt, baseline }
  let users = new Map();
  let events = [];
  let nextEventId = 1;
  let loaded = false;
  let lastPersistAt = 0;
  let dirty = false;

  function load() {
    loaded = true;
    if (!filePath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [name, u] of Object.entries(raw.users || {})) {
          if (!u || typeof u !== 'object') continue;
          users.set(name, {
            label: cleanLabel(u.label, name),
            online: u.online === true,
            offlineSince: Number.isFinite(u.offlineSince) ? u.offlineSince : null,
            announcedOffline: u.announcedOffline === true,
            lastLongReminderAt: Number.isFinite(u.lastLongReminderAt) ? u.lastLongReminderAt : 0,
            baseline: false
          });
        }
        if (Number.isFinite(raw.nextEventId) && raw.nextEventId > 0) {
          nextEventId = raw.nextEventId;
        }
      }
    } catch (_) {
      // Berkas belum ada / rusak: mulai baseline baru, jangan crash NOC.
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
        users: Object.fromEntries(users),
        nextEventId,
        savedAt: now
      }));
      fs.renameSync(tmp, filePath);
      lastPersistAt = now;
      dirty = false;
    } catch (_) {
      // Gagal simpan tidak boleh mengganggu NOC; coba lagi poll berikut.
    }
  }

  function pushEvent(type, label, now, extra = {}) {
    events.push({ id: nextEventId++, type, label, at: now, ...extra });
    if (events.length > MAX_EVENTS_KEPT) {
      events = events.slice(events.length - MAX_EVENTS_KEPT);
    }
    dirty = true;
  }

  /**
   * Beri makan satu potret keadaan PPPoE yang BENAR terbaca.
   * roster: [{ username, label }] secret aktif (tidak disabled).
   * activeUsernames: Set/Array username yang sedang online.
   * Mengembalikan daftar event baru dari potret ini.
   */
  function observe(roster, activeUsernames, now = Date.now()) {
    if (!loaded) load();
    const active = new Set(
      [...(activeUsernames || [])].map(u => String(u || '').trim()).filter(Boolean)
    );
    const seen = new Set();
    const fresh = [];
    const collect = (type, label, extra) => {
      fresh.push({ type, label, ...extra });
    };

    for (const entry of roster || []) {
      const username = String((entry && entry.username) || '').trim();
      if (!username || seen.has(username)) continue;
      seen.add(username);
      const label = cleanLabel(entry.label, username);
      const isOnline = active.has(username);
      let u = users.get(username);

      if (!u) {
        // Baseline: catat saja, jangan bunyikan. Offline sejak sebelum
        // pelacak jalan dihitung sejak sekarang (jujur, bukan karangan).
        users.set(username, {
          label,
          online: isOnline,
          offlineSince: isOnline ? null : now,
          announcedOffline: false,
          lastLongReminderAt: 0,
          baseline: true
        });
        dirty = true;
        continue;
      }
      if (u.label !== label) { u.label = label; dirty = true; }

      if (isOnline && !u.online) {
        // Kembali online. Hanya bunyi bila offline-nya sempat
        // diumumkan (sudah lewat konfirmasi 5 menit); kedip singkat
        // diam total.
        if (u.announcedOffline) collect('online', label, { username });
        u.online = true;
        u.offlineSince = null;
        u.announcedOffline = false;
        u.lastLongReminderAt = 0;
        u.baseline = false;
        dirty = true;
      } else if (!isOnline && u.online) {
        // Baru terdeteksi offline: mulai hitung konfirmasi 5 menit,
        // belum bunyi.
        u.online = false;
        u.offlineSince = now;
        u.announcedOffline = false;
        u.lastLongReminderAt = 0;
        u.baseline = false;
        dirty = true;
      } else if (!isOnline && !u.online) {
        if (u.offlineSince === null) { u.offlineSince = now; dirty = true; }
        const offlineFor = now - u.offlineSince;
        if (!u.announcedOffline && !u.baseline && offlineFor >= confirmMs) {
          u.announcedOffline = true;
          dirty = true;
          collect('offline', label, { username, offlineMs: offlineFor });
        }
        if (offlineFor >= longOfflineMs &&
            now - (u.lastLongReminderAt || 0) >= reminderMs) {
          // Pengingat >1 hari juga untuk user baseline yang benar
          // teramati offline >1 hari, dan tetap berkala 12 jam.
          u.lastLongReminderAt = now;
          u.announcedOffline = true;
          dirty = true;
          collect('long-offline', label, { username, offlineMs: offlineFor });
        }
      }
    }

    // Secret yang sudah dihapus/dinonaktifkan: buang dari pelacak,
    // jangan bunyikan offline/online untuk user yang tidak ada lagi.
    for (const username of [...users.keys()]) {
      if (!seen.has(username)) { users.delete(username); dirty = true; }
    }

    // Gangguan massal: ringkas per jenis, jangan bunyikan belasan nama.
    const byType = new Map();
    for (const ev of fresh) {
      if (!byType.has(ev.type)) byType.set(ev.type, []);
      byType.get(ev.type).push(ev);
    }
    const emitted = [];
    for (const [type, list] of byType) {
      if (list.length > massThreshold) {
        const names = list.slice(0, 3).map(e => e.label);
        const ev = {
          type: `${type}-mass`,
          label: names.join(', '),
          count: list.length
        };
        pushEvent(ev.type, ev.label, now, { count: ev.count });
        emitted.push({ ...ev, id: nextEventId - 1, at: now });
      } else {
        for (const ev of list) {
          pushEvent(ev.type, ev.label, now, {
            username: ev.username,
            ...(ev.offlineMs !== undefined ? { offlineMs: ev.offlineMs } : {})
          });
          emitted.push({ ...ev, id: nextEventId - 1, at: now });
        }
      }
    }

    events = events.filter(e => now - e.at <= EVENT_TTL_MS);
    persist(now, emitted.length > 0);
    return emitted;
  }

  function recentEvents(now = Date.now()) {
    if (!loaded) load();
    return events.filter(e => now - e.at <= EVENT_TTL_MS);
  }

  function snapshot() {
    return {
      tracked: users.size,
      offline: [...users.values()].filter(u => !u.online).length,
      lastEventId: nextEventId - 1
    };
  }

  return { observe, recentEvents, snapshot };
}

module.exports = {
  createPresenceTracker,
  cleanLabel,
  OFFLINE_CONFIRM_MS,
  LONG_OFFLINE_MS,
  LONG_REMINDER_INTERVAL_MS,
  MASS_THRESHOLD
};
