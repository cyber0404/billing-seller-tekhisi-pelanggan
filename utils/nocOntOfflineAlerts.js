'use strict';
/**
 * Insiden ONT offline dari ACS untuk suara Cindy + notifikasi.
 * - Offline dihitung dari lastInform; ambang 15 menit.
 * - Event offline sekali per insiden, pengingat tiap 1 jam.
 * - Pulih sekali bila insiden sempat diumumkan.
 * - >10 event sejenis dalam satu observasi diringkas satu event.
 * - State persisten agar restart tidak mengulang notifikasi yang sama.
 * Pemanggil wajib hanya memberi data ACS yang benar-benar terbaca
 * (bukan stale/gagal), supaya ACS putus tidak mengarang offline massal.
 */
const fs = require('fs');
const path = require('path');

const OFFLINE_THRESHOLD_MS = 15 * 60 * 1000;
const REMINDER_INTERVAL_MS = 60 * 60 * 1000;
const MASS_THRESHOLD = 10;
const EVENT_TTL_MS = 10 * 60 * 1000;
const MAX_EVENTS_KEPT = 100;

function clean(v, max = 120) {
  return String(v || '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function deviceKey(d) {
  const id = d && d.identity ? d.identity : {};
  const raw = clean(d && (d.key || d.deviceKey || id.serial || id.deviceId || d.serial || d.deviceId || d.secretName || d.label));
  return raw ? raw.toLowerCase() : '';
}
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'lebih dari 15 menit';
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m} menit`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} jam ${m % 60} menit`;
  return `${Math.floor(h / 24)} hari ${h % 24} jam`;
}
function createOntOfflineTracker(options = {}) {
  const filePath = options.filePath || null;
  const thresholdMs = options.thresholdMs ?? OFFLINE_THRESHOLD_MS;
  const reminderMs = options.reminderMs ?? REMINDER_INTERVAL_MS;
  const massThreshold = options.massThreshold ?? MASS_THRESHOLD;
  let devices = new Map();
  let events = [];
  let nextEventId = 1;
  let loaded = false;
  let dirty = false;
  let lastPersistAt = 0;

  function load() {
    loaded = true;
    if (!filePath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      for (const [k, v] of Object.entries(raw.devices || {})) {
        if (!v || typeof v !== 'object') continue;
        devices.set(k, {
          label: clean(v.label), speechLabel: clean(v.speechLabel),
          secretName: clean(v.secretName) || null,
          customerName: clean(v.customerName) || null,
          category: clean(v.category) || 'unknown',
          matched: v.matched === true,
          online: v.online === true,
          offlineSince: Number.isFinite(v.offlineSince) ? v.offlineSince : null,
          notifiedAt: Number.isFinite(v.notifiedAt) ? v.notifiedAt : 0,
          lastReminderAt: Number.isFinite(v.lastReminderAt) ? v.lastReminderAt : 0,
          reminderCount: Number.isFinite(v.reminderCount) ? Math.max(0, Math.floor(v.reminderCount)) : 0,
          baseline: v.baseline === true
        });
      }
      if (Number.isFinite(raw.nextEventId) && raw.nextEventId > 0) nextEventId = raw.nextEventId;
    } catch (_) { devices = new Map(); }
  }
  function persist(now, force) {
    if (!filePath || !dirty) return;
    if (!force && now - lastPersistAt < 30000) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ devices: Object.fromEntries(devices), nextEventId, savedAt: now }));
      fs.renameSync(tmp, filePath);
      lastPersistAt = now;
      dirty = false;
    } catch (_) {}
  }
  function pushEvent(ev, now) {
    const out = { id: nextEventId++, at: now, ...ev };
    events.push(out);
    if (events.length > MAX_EVENTS_KEPT) events = events.slice(events.length - MAX_EVENTS_KEPT);
    dirty = true;
    return out;
  }
  function observe(list, now = Date.now()) {
    if (!loaded) load();
    const fresh = [];
    const seen = new Set();
    for (const d of list || []) {
      const k = deviceKey(d);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      const label = clean(d.displayLabel || d.label) || 'Belum cocok akun PPPoE';
      const speechLabel = clean(d.speechLabel) || label;
      const lastInformMs = Number.isFinite(d.lastInformMs) ? d.lastInformMs : null;
      const offlineMs = d.offlineMs !== undefined && d.offlineMs !== null
        ? Number(d.offlineMs)
        : (lastInformMs ? Math.max(0, now - lastInformMs) : null);
      const isOnline = d.online === true ||
        (offlineMs !== null && offlineMs <= thresholdMs && d.online !== false);
      let state = devices.get(k);
      const isNewState = !state;
      if (!state) {
        state = {
          label, speechLabel, secretName: clean(d.secretName) || null,
          customerName: clean(d.customerName) || null,
          category: clean(d.category) || 'unknown', matched: d.matched === true,
          online: isOnline,
          offlineSince: isOnline ? null : (lastInformMs || (offlineMs !== null ? now - offlineMs : now)),
          notifiedAt: 0, lastReminderAt: 0, reminderCount: 0, baseline: false
        };
        devices.set(k, state);
        dirty = true;
      } else {
        // Identitas bisa baru cocok sesudah data pelanggan/AP dilengkapi.
        const next = {
          label, speechLabel, secretName: clean(d.secretName) || null,
          customerName: clean(d.customerName) || null,
          category: clean(d.category) || 'unknown', matched: d.matched === true
        };
        for (const [field, value] of Object.entries(next)) {
          if (state[field] !== value) { state[field] = value; dirty = true; }
        }
      }
      if (isOnline) {
        if (!state.online && state.notifiedAt && !state.baseline) {
          fresh.push({
            type: 'ont-online', key: k, label: state.label, speechLabel: state.speechLabel,
            secretName: state.secretName, customerName: state.customerName,
            category: state.category, matched: state.matched,
            offlineSince: state.offlineSince,
            offlineMs: state.offlineSince ? Math.max(0, now - state.offlineSince) : offlineMs,
            dedupeKey: `ont_online:${k}:${state.offlineSince || 0}`
          });
        }
        if (!state.online || state.offlineSince || state.notifiedAt) dirty = true;
        state.online = true;
        state.offlineSince = null;
        state.notifiedAt = 0;
        state.lastReminderAt = 0;
        state.reminderCount = 0;
        state.baseline = false;
        continue;
      }
      if (state.online || !state.offlineSince) {
        state.online = false;
        state.offlineSince = lastInformMs || (offlineMs !== null ? now - offlineMs : now);
        state.notifiedAt = 0;
        state.lastReminderAt = 0;
        state.reminderCount = 0;
        state.baseline = false;
        dirty = true;
      }
      const ageMs = Math.max(0, now - state.offlineSince);
      // Observasi pertama / state rusak: ONT yang SUDAH offline lama
      // menjadi baseline diam, bukan bunyi massal. Pengingat normal
      // tetap jalan 1 jam kemudian; pulih dari baseline tidak dibunyikan.
      if (isNewState && ageMs >= thresholdMs && !state.notifiedAt) {
        state.notifiedAt = now;
        state.lastReminderAt = now;
        state.baseline = true;
        dirty = true;
        continue;
      }
      if (ageMs < thresholdMs) continue;
      if (!state.notifiedAt) {
        state.notifiedAt = now;
        state.lastReminderAt = now;
        state.reminderCount = 0;
        dirty = true;
        fresh.push({
          type: 'ont-offline', key: k, label: state.label, speechLabel: state.speechLabel,
          secretName: state.secretName, customerName: state.customerName,
          category: state.category, matched: state.matched,
          offlineSince: state.offlineSince, offlineMs: ageMs,
          dedupeKey: `ont_offline:${k}:${state.offlineSince}`
        });
      } else if (now - state.lastReminderAt >= reminderMs) {
        state.lastReminderAt = now;
        state.baseline = false;
        state.reminderCount++;
        dirty = true;
        fresh.push({
          type: 'ont-offline-reminder', key: k, label: state.label, speechLabel: state.speechLabel,
          secretName: state.secretName, customerName: state.customerName,
          category: state.category, matched: state.matched,
          offlineSince: state.offlineSince, offlineMs: ageMs,
          reminderCount: state.reminderCount,
          dedupeKey: `ont_offline_reminder:${k}:${state.offlineSince}:${state.reminderCount}`
        });
      }
    }
    // Perangkat hilang dari daftar ACS tidak diklaim pulih. State lama
    // dibuang hanya sesudah 30 hari agar insiden tidak menggantung selamanya.
    for (const [k, state] of [...devices.entries()]) {
      if (!seen.has(k) && state.offlineSince && now - state.offlineSince > 30 * 24 * 3600 * 1000) {
        devices.delete(k);
        dirty = true;
      }
    }
    const byType = new Map();
    for (const ev of fresh) {
      if (!byType.has(ev.type)) byType.set(ev.type, []);
      byType.get(ev.type).push(ev);
    }
    const emitted = [];
    for (const [type, listForType] of byType) {
      if (listForType.length > massThreshold) {
        const names = listForType.slice(0, 3).map(e => e.speechLabel || e.label);
        const oldest = Math.max(...listForType.map(e => e.offlineMs || 0));
        emitted.push(pushEvent({
          type: `${type}-mass`, label: names.join(', '), speechLabel: names.join(', '),
          count: listForType.length, offlineMs: oldest,
          keys: listForType.map(e => e.key),
          dedupeKey: `${type}_mass:${listForType.map(e => e.dedupeKey).sort().join('|')}`
        }, now));
      } else {
        for (const ev of listForType) emitted.push(pushEvent(ev, now));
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
      tracked: devices.size,
      offline: [...devices.values()].filter(d => !d.online).length,
      notifiedOffline: [...devices.values()].filter(d => !d.online && d.notifiedAt).length,
      lastEventId: nextEventId - 1
    };
  }
  return { observe, recentEvents, snapshot };
}
module.exports = {
  createOntOfflineTracker, fmtDuration,
  OFFLINE_THRESHOLD_MS, REMINDER_INTERVAL_MS, MASS_THRESHOLD
};
