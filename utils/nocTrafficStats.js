'use strict';

const fs = require('fs');
const path = require('path');

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const MAX_GAP_MS = 10 * 60 * 1000;
const RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

function wibParts(at) {
  const d = new Date(Number(at) + WIB_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return {
    date,
    month: date.slice(0, 7),
    hour: d.getUTCHours(),
    hourKey: `${date}T${pad(d.getUTCHours())}`,
    label: `${pad(d.getUTCHours())}.00–${pad((d.getUTCHours() + 1) % 24)}.00 WIB`
  };
}

function finiteNonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function capacityStatus(rxBps, txBps, capacity) {
  const rxMbps = finiteNonNegative(capacity && capacity.rxMbps);
  const txMbps = finiteNonNegative(capacity && capacity.txMbps);
  const configured = Boolean((rxMbps && rxMbps > 0) || (txMbps && txMbps > 0));
  const rxPercent = rxMbps > 0 && finiteNonNegative(rxBps) !== null
    ? (Number(rxBps) / 1e6) / rxMbps * 100 : null;
  const txPercent = txMbps > 0 && finiteNonNegative(txBps) !== null
    ? (Number(txBps) / 1e6) / txMbps * 100 : null;
  const percent = Math.max(rxPercent || 0, txPercent || 0);
  const hasPercent = rxPercent !== null || txPercent !== null;
  return {
    configured,
    rxMbps: rxMbps > 0 ? rxMbps : null,
    txMbps: txMbps > 0 ? txMbps : null,
    rxPercent: rxPercent === null ? null : Number(rxPercent.toFixed(1)),
    txPercent: txPercent === null ? null : Number(txPercent.toFixed(1)),
    percent: hasPercent ? Number(percent.toFixed(1)) : null,
    status: !configured ? 'unconfigured'
      : !hasPercent ? 'unknown'
      : percent >= 95 ? 'critical'
      : percent >= 80 ? 'warning' : 'normal',
    warningThresholdPercent: 80,
    criticalThresholdPercent: 95
  };
}

function emptyState() {
  return { version: 1, startedAt: null, lastRecordedAt: null, sources: {}, hourly: {} };
}

function createTrafficStatsStore(options = {}) {
  const filePath = options.filePath || null;
  let state = emptyState();
  let loaded = false;

  function load() {
    if (loaded) return state;
    loaded = true;
    if (!filePath) return state;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        state = {
          ...emptyState(),
          ...parsed,
          sources: parsed.sources && typeof parsed.sources === 'object' ? parsed.sources : {},
          hourly: parsed.hourly && typeof parsed.hourly === 'object' ? parsed.hourly : {}
        };
      }
    } catch (_) {
      // File belum ada/rusak: mulai baru jujur, jangan mengarang total lama.
      state = emptyState();
    }
    return state;
  }

  function save() {
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  function prune(now) {
    const cutoff = now - RETENTION_MS;
    for (const [key, row] of Object.entries(state.hourly)) {
      if (!row || Number(row.lastAt || 0) < cutoff) delete state.hourly[key];
    }
  }

  function record(sample = {}) {
    load();
    const at = Number(sample.at || Date.now());
    if (!Number.isFinite(at) || at <= 0) return summary(at, sample.capacity);
    if (!state.startedAt) state.startedAt = at;
    const parts = wibParts(at);
    const bucket = state.hourly[parts.hourKey] || {
      hourKey: parts.hourKey,
      date: parts.date,
      month: parts.month,
      hour: parts.hour,
      rxBytes: 0,
      txBytes: 0,
      peakRxBps: 0,
      peakTxBps: 0,
      peakTotalBps: 0,
      peakAt: null,
      samples: 0,
      gapSeconds: 0,
      resets: 0,
      firstAt: at,
      lastAt: at
    };

    let deltaRx = 0;
    let deltaTx = 0;
    for (const source of Array.isArray(sample.sources) ? sample.sources : []) {
      const key = String(source && source.key || '').trim();
      const rxBytes = finiteNonNegative(source && source.rxBytes);
      const txBytes = finiteNonNegative(source && source.txBytes);
      if (!key || rxBytes === null || txBytes === null) continue;
      const prev = state.sources[key];
      if (prev && Number(prev.at) < at) {
        const gapMs = at - Number(prev.at);
        const monotonic = rxBytes >= Number(prev.rxBytes || 0) &&
          txBytes >= Number(prev.txBytes || 0);
        if (gapMs <= MAX_GAP_MS && monotonic) {
          deltaRx += rxBytes - Number(prev.rxBytes || 0);
          deltaTx += txBytes - Number(prev.txBytes || 0);
        } else {
          // Jeda panjang/reset counter tidak dihitung sebagai pemakaian
          // kalender; baseline diganti dan celahnya dicatat.
          if (gapMs > MAX_GAP_MS) bucket.gapSeconds += Math.round(gapMs / 1000);
          if (!monotonic) bucket.resets += 1;
        }
      }
      state.sources[key] = { rxBytes, txBytes, at };
    }

    bucket.rxBytes += deltaRx;
    bucket.txBytes += deltaTx;
    bucket.samples += 1;
    bucket.lastAt = at;
    const rxBps = finiteNonNegative(sample.rxBps);
    const txBps = finiteNonNegative(sample.txBps);
    const peakRxBps = finiteNonNegative(sample.peakRxBps) ?? rxBps;
    const peakTxBps = finiteNonNegative(sample.peakTxBps) ?? txBps;
    if (sample.rateKnown && peakRxBps !== null && peakTxBps !== null) {
      bucket.peakRxBps = Math.max(bucket.peakRxBps || 0, peakRxBps);
      bucket.peakTxBps = Math.max(bucket.peakTxBps || 0, peakTxBps);
      if (peakRxBps + peakTxBps > (bucket.peakTotalBps || 0)) {
        bucket.peakTotalBps = peakRxBps + peakTxBps;
        bucket.peakAt = Number(sample.peakAt || at);
      }
    }
    state.hourly[parts.hourKey] = bucket;
    state.lastRecordedAt = at;
    prune(at);
    save();
    return summary(at, sample.capacity, { rxBps, txBps });
  }

  function summary(at = Date.now(), capacity = {}, current = {}) {
    load();
    const now = Number(at || Date.now());
    const parts = wibParts(now);
    const rows = Object.values(state.hourly || {});
    const todayRows = rows.filter((r) => r && r.date === parts.date);
    const monthRows = rows.filter((r) => r && r.month === parts.month);
    const sum = (list, key) => list.reduce((total, r) => total + (Number(r[key]) || 0), 0);
    const peak = todayRows.reduce((best, row) => {
      if (!best || Number(row.peakTotalBps || 0) > Number(best.peakTotalBps || 0)) return row;
      return best;
    }, null);
    const startedAt = state.startedAt || null;
    const monthStartWib = Date.UTC(
      Number(parts.month.slice(0, 4)), Number(parts.month.slice(5, 7)) - 1, 1
    ) - WIB_OFFSET_MS;
    return {
      available: Boolean(startedAt),
      startedAt,
      lastRecordedAt: state.lastRecordedAt || null,
      // Total bulan hanya lengkap bila pencatatan sudah jalan sejak awal
      // bulan dan tidak ada celah/reset; selain itu UI wajib melabeli
      // "sejak pencatatan aktif".
      monthComplete: Boolean(startedAt && startedAt <= monthStartWib + MAX_GAP_MS &&
        sum(monthRows, 'gapSeconds') === 0 && sum(monthRows, 'resets') === 0),
      today: {
        date: parts.date,
        rxBytes: sum(todayRows, 'rxBytes'),
        txBytes: sum(todayRows, 'txBytes'),
        totalBytes: sum(todayRows, 'rxBytes') + sum(todayRows, 'txBytes'),
        samples: sum(todayRows, 'samples'),
        gapSeconds: sum(todayRows, 'gapSeconds'),
        resets: sum(todayRows, 'resets')
      },
      peakToday: peak && Number(peak.peakTotalBps || 0) > 0 ? {
        hour: peak.hour,
        label: wibParts(peak.peakAt || now).label,
        hourLabel: `${String(peak.hour).padStart(2, '0')}.00–${String((peak.hour + 1) % 24).padStart(2, '0')}.00 WIB`,
        at: peak.peakAt || null,
        rxBps: Number(peak.peakRxBps || 0),
        txBps: Number(peak.peakTxBps || 0),
        totalBps: Number(peak.peakTotalBps || 0),
        rxMbps: Number((Number(peak.peakRxBps || 0) / 1e6).toFixed(2)),
        txMbps: Number((Number(peak.peakTxBps || 0) / 1e6).toFixed(2)),
        totalMbps: Number((Number(peak.peakTotalBps || 0) / 1e6).toFixed(2))
      } : null,
      month: {
        month: parts.month,
        rxBytes: sum(monthRows, 'rxBytes'),
        txBytes: sum(monthRows, 'txBytes'),
        totalBytes: sum(monthRows, 'rxBytes') + sum(monthRows, 'txBytes'),
        samples: sum(monthRows, 'samples'),
        gapSeconds: sum(monthRows, 'gapSeconds'),
        resets: sum(monthRows, 'resets')
      },
      capacity: capacityStatus(current.rxBps, current.txBps, capacity)
    };
  }

  return { record, summary, _state: () => load() };
}

function formatBytesId(bytes) {
  const n = finiteNonNegative(bytes);
  if (n === null) return 'belum terbaca';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = n;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 1 : 2;
  return `${value.toFixed(digits).replace('.', ',')} ${units[unit]}`;
}

module.exports = {
  createTrafficStatsStore,
  capacityStatus,
  formatBytesId,
  wibParts,
  MAX_GAP_MS
};
