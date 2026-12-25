'use strict';

const fs = require('fs');
const path = require('path');

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const MAX_GAP_MS = 10 * 60 * 1000;
const RETENTION_MS = 400 * 24 * 60 * 60 * 1000;
// Gabungan dua uplink gigabit tidak masuk akal di atas 2,5 Gbps;
// puncak lama 6.669 Mbps adalah artefak counter, jangan tampil lagi.
const MAX_PLAUSIBLE_PEAK_BPS = 2500 * 1000 * 1000;
// Bila kapasitas uplink diisi (mis. 750 Mbps), puncak per arah di
// atas kapasitas +10% toleransi jitter adalah artefak counter
// (puncak unduh 1.722 Mbps pernah tampil), bukan puncak nyata.
const CAPACITY_PEAK_TOLERANCE = 1.10;

function peakPlausible(rxBps, txBps, capacity) {
  const rx = finiteNonNegative(rxBps);
  const tx = finiteNonNegative(txBps);
  if (rx === null || tx === null) return false;
  if (rx > MAX_PLAUSIBLE_PEAK_BPS || tx > MAX_PLAUSIBLE_PEAK_BPS ||
      rx + tx > MAX_PLAUSIBLE_PEAK_BPS) return false;
  const capRx = finiteNonNegative(capacity && capacity.rxMbps);
  const capTx = finiteNonNegative(capacity && capacity.txMbps);
  if (capRx > 0 && rx > capRx * 1e6 * CAPACITY_PEAK_TOLERANCE) return false;
  if (capTx > 0 && tx > capTx * 1e6 * CAPACITY_PEAK_TOLERANCE) return false;
  return true;
}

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
  // null/undefined/'' berarti belum terbaca, bukan 0: Number(null)===0
  // pernah membuat kapasitas tampil aman 0% padahal traffic belum ada.
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function capacityStatus(rxBps, txBps, capacity, peak = null) {
  const rxMbps = finiteNonNegative(capacity && capacity.rxMbps);
  const txMbps = finiteNonNegative(capacity && capacity.txMbps);
  const configured = Boolean((rxMbps && rxMbps > 0) || (txMbps && txMbps > 0));
  const rxPercent = rxMbps > 0 && finiteNonNegative(rxBps) !== null
    ? (Number(rxBps) / 1e6) / rxMbps * 100 : null;
  const txPercent = txMbps > 0 && finiteNonNegative(txBps) !== null
    ? (Number(txBps) / 1e6) / txMbps * 100 : null;
  const percent = Math.max(rxPercent || 0, txPercent || 0);
  const hasPercent = rxPercent !== null || txPercent !== null;
  // Puncak hari ini per arah terhadap kapasitas yang sama: angka
  // puncak total (RX+TX) tidak boleh dibandingkan mentah dengan
  // kapasitas satu arah, jadi UI menampilkan persen per arah ini.
  const peakRxPercent = rxMbps > 0 && peak && finiteNonNegative(peak.rxBps) !== null
    ? (Number(peak.rxBps) / 1e6) / rxMbps * 100 : null;
  const peakTxPercent = txMbps > 0 && peak && finiteNonNegative(peak.txBps) !== null
    ? (Number(peak.txBps) / 1e6) / txMbps * 100 : null;
  const hasPeakPercent = peakRxPercent !== null || peakTxPercent !== null;
  return {
    configured,
    // Sebagian = baru satu arah diisi; UI wajib bilang begitu, bukan
    // mengklaim kapasitas dua arah sudah diatur/aman.
    partial: configured && !(rxMbps > 0 && txMbps > 0),
    rxMbps: rxMbps > 0 ? rxMbps : null,
    txMbps: txMbps > 0 ? txMbps : null,
    rxPercent: rxPercent === null ? null : Number(rxPercent.toFixed(1)),
    txPercent: txPercent === null ? null : Number(txPercent.toFixed(1)),
    percent: hasPercent ? Number(percent.toFixed(1)) : null,
    heavierDirection: !hasPercent ? null
      : (txPercent !== null && (rxPercent === null || txPercent > rxPercent)) ? 'tx' : 'rx',
    peakRxPercent: peakRxPercent === null ? null : Number(peakRxPercent.toFixed(1)),
    peakTxPercent: peakTxPercent === null ? null : Number(peakTxPercent.toFixed(1)),
    peakPercent: hasPeakPercent
      ? Number(Math.max(peakRxPercent || 0, peakTxPercent || 0).toFixed(1)) : null,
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

  function bucketFor(at) {
    const parts = wibParts(at);
    if (!state.hourly[parts.hourKey]) {
      state.hourly[parts.hourKey] = {
        hourKey: parts.hourKey, date: parts.date, month: parts.month,
        hour: parts.hour, rxBytes: 0, txBytes: 0,
        peakRxBps: 0, peakTxBps: 0, peakTotalBps: 0, peakAt: null, peakConfirmed: false,
        samples: 0, partialSamples: 0, gapSeconds: 0, resets: 0, firstAt: at, lastAt: at
      };
    }
    return state.hourly[parts.hourKey];
  }

  // Delta counter yang melewati batas jam/bulan dibagi menurut lama
  // tiap segmen, supaya pemakaian akhir bulan tidak masuk bulan baru.
  function allocateDelta(fromAt, toAt, deltaRx, deltaTx) {
    let cursor = fromAt;
    const totalMs = Math.max(1, toAt - fromAt);
    while (cursor < toAt) {
      const shifted = new Date(cursor + WIB_OFFSET_MS);
      const nextHourWib = Date.UTC(
        shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(),
        shifted.getUTCHours() + 1) - WIB_OFFSET_MS;
      const segmentEnd = Math.min(toAt, nextHourWib);
      const fraction = (segmentEnd - cursor) / totalMs;
      const bucket = bucketFor(cursor);
      bucket.rxBytes += deltaRx * fraction;
      bucket.txBytes += deltaTx * fraction;
      bucket.lastAt = Math.max(bucket.lastAt || 0, segmentEnd);
      cursor = segmentEnd;
    }
  }

  function record(sample = {}) {
    load();
    const at = Number(sample.at || Date.now());
    if (!Number.isFinite(at) || at <= 0) return summary(at, sample.capacity);
    if (!state.startedAt) state.startedAt = at;
    const bucket = bucketFor(at);

    // Celah adalah jeda waktu dinding, bukan per sumber: dua MikroTik
    // yang sama-sama tidak tercatat 155 menit adalah celah 155 menit,
    // bukan 310 menit. Ambil jeda terpanjang sekali per sampel.
    let longestGapMs = 0;
    for (const source of Array.isArray(sample.sources) ? sample.sources : []) {
      const key = String(source && source.key || '').trim();
      const rxBytes = finiteNonNegative(source && source.rxBytes);
      const txBytes = finiteNonNegative(source && source.txBytes);
      if (!key || rxBytes === null || txBytes === null) continue;
      const prev = state.sources[key];
      if (prev && Number(prev.at) < at) {
        const prevAt = Number(prev.at);
        const gapMs = at - prevAt;
        const monotonic = rxBytes >= Number(prev.rxBytes || 0) &&
          txBytes >= Number(prev.txBytes || 0);
        // Delta naik tetapi menyiratkan >2,5 Gbps = counter berganti
        // sumber/identitas, bukan pemakaian: jangan masuk total.
        const deltaPlausible = monotonic &&
          (rxBytes - Number(prev.rxBytes || 0)) * 8 / (gapMs / 1000) <=
            MAX_PLAUSIBLE_PEAK_BPS &&
          (txBytes - Number(prev.txBytes || 0)) * 8 / (gapMs / 1000) <=
            MAX_PLAUSIBLE_PEAK_BPS;
        if (gapMs <= MAX_GAP_MS && deltaPlausible) {
          allocateDelta(prevAt, at,
            rxBytes - Number(prev.rxBytes || 0),
            txBytes - Number(prev.txBytes || 0));
        } else {
          // Jeda panjang/reset counter tidak dihitung sebagai pemakaian
          // kalender; baseline diganti dan celahnya dicatat sekali
          // (jeda terpanjang antar sumber, lihat longestGapMs).
          if (gapMs > MAX_GAP_MS) longestGapMs = Math.max(longestGapMs, gapMs);
          if (!deltaPlausible) bucket.resets += 1;
        }
      } else if (prev && Number(prev.at) > at) {
        continue; // sampel lama/tidak urut tidak boleh menggeser baseline
      }
      state.sources[key] = { rxBytes, txBytes, at };
    }
    if (longestGapMs > 0) bucket.gapSeconds += Math.round(longestGapMs / 1000);

    bucket.samples += 1;
    if (sample.complete === false) bucket.partialSamples = (bucket.partialSamples || 0) + 1;
    bucket.lastAt = at;
    const rxBps = finiteNonNegative(sample.rxBps);
    const txBps = finiteNonNegative(sample.txBps);
    const peakRxBps = finiteNonNegative(sample.peakRxBps) ?? rxBps;
    const peakTxBps = finiteNonNegative(sample.peakTxBps) ?? txBps;
    // Puncak lama sebelum konfirmasi anti-artefak tidak ditampilkan lagi:
    // sampel pertama sesudah restart pernah menghasilkan 2.097 Mbps palsu.
    // RX/TX puncak berasal dari sampel yang sama, bukan max terpisah.
    const peakAtRaw = Number(sample.peakAt || at);
    const peakFresh = Number.isFinite(peakAtRaw) && Math.abs(at - peakAtRaw) <= 30000 &&
      wibParts(peakAtRaw).date === wibParts(at).date;
    // Peak hanya dari gabungan lengkap yang terkonfirmasi: sampel
    // sebagian (satu MikroTik) tidak boleh jadi "puncak gabungan",
    // dan tiap arah juga dibatasi masuk akal, bukan hanya totalnya.
    if (sample.rateKnown && sample.peakConfirmed && sample.complete !== false &&
        peakFresh && peakPlausible(peakRxBps, peakTxBps, sample.capacity)) {
      const peakAt = peakAtRaw;
      const peakBucket = bucketFor(Number.isFinite(peakAt) ? peakAt : at);
      // Peak tersimpan yang mustahil (di atas kapasitas) tidak boleh
      // menghalangi peak sah yang lebih rendah menggantikannya.
      const storedImplausible = peakBucket.peakConfirmed &&
        !peakPlausible(peakBucket.peakRxBps, peakBucket.peakTxBps, sample.capacity);
      if (storedImplausible) {
        peakBucket.peakRxMaxBps = 0; peakBucket.peakRxMaxAt = null;
        peakBucket.peakTxMaxBps = 0; peakBucket.peakTxMaxAt = null;
      }
      if (!peakBucket.peakConfirmed || storedImplausible ||
          peakRxBps + peakTxBps > (peakBucket.peakTotalBps || 0)) {
        peakBucket.peakRxBps = peakRxBps;
        peakBucket.peakTxBps = peakTxBps;
        peakBucket.peakTotalBps = peakRxBps + peakTxBps;
        peakBucket.peakAt = peakAt;
        peakBucket.peakConfirmed = true;
      }
      // Maksimum per arah terpisah: persen puncak terberat hari
      // tidak boleh hanya dari sampel puncak total simultan.
      if (peakRxBps > (peakBucket.peakRxMaxBps || 0)) {
        peakBucket.peakRxMaxBps = peakRxBps; peakBucket.peakRxMaxAt = peakAt;
      }
      if (peakTxBps > (peakBucket.peakTxMaxBps || 0)) {
        peakBucket.peakTxMaxBps = peakTxBps; peakBucket.peakTxMaxAt = peakAt;
      }
    }
    state.lastRecordedAt = Math.max(state.lastRecordedAt || 0, at);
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
    const peak = todayRows.filter(r => r && r.peakConfirmed &&
      peakPlausible(r.peakRxBps, r.peakTxBps, capacity)).reduce((best, row) => {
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
        sum(monthRows, 'gapSeconds') === 0 && sum(monthRows, 'resets') === 0 &&
        sum(monthRows, 'partialSamples') === 0),
      today: {
        date: parts.date,
        rxBytes: Math.round(sum(todayRows, 'rxBytes')),
        txBytes: Math.round(sum(todayRows, 'txBytes')),
        totalBytes: Math.round(sum(todayRows, 'rxBytes') + sum(todayRows, 'txBytes')),
        samples: sum(todayRows, 'samples'),
        partialSamples: sum(todayRows, 'partialSamples'),
        partial: sum(todayRows, 'partialSamples') > 0,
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
        rxBytes: Math.round(sum(monthRows, 'rxBytes')),
        txBytes: Math.round(sum(monthRows, 'txBytes')),
        totalBytes: Math.round(sum(monthRows, 'rxBytes') + sum(monthRows, 'txBytes')),
        samples: sum(monthRows, 'samples'),
        partialSamples: sum(monthRows, 'partialSamples'),
        partial: sum(monthRows, 'partialSamples') > 0,
        gapSeconds: sum(monthRows, 'gapSeconds'),
        resets: sum(monthRows, 'resets')
      },
      capacity: capacityStatus(current.rxBps, current.txBps, capacity,
        peak ? {
          // Maksimum per arah dari bucket artefak (>kapasitas) tidak
          // ikut persen puncak; hanya nilai yang masuk akal.
          rxBps: Math.max(...todayRows.map(r => {
            const v = Number(r.peakRxMaxBps || r.peakRxBps || 0);
            return peakPlausible(v, 0, capacity) ? v : 0;
          }), 0),
          txBps: Math.max(...todayRows.map(r => {
            const v = Number(r.peakTxMaxBps || r.peakTxBps || 0);
            return peakPlausible(0, v, capacity) ? v : 0;
          }), 0)
        } : null)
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

/** Durasi celah manusiawi: 310 menit tampil "5 jam 10 menit". */
function formatGapId(gapSeconds) {
  const totalMinutes = Math.round((finiteNonNegative(gapSeconds) || 0) / 60);
  if (totalMinutes <= 0) return 'kurang dari 1 menit';
  if (totalMinutes < 60) return `${totalMinutes} menit`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours} jam ${minutes} menit` : `${hours} jam`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days} hari ${restHours} jam` : `${days} hari`;
}

module.exports = {
  createTrafficStatsStore,
  capacityStatus,
  formatBytesId,
  formatGapId,
  wibParts,
  peakPlausible,
  MAX_GAP_MS,
  MAX_PLAUSIBLE_PEAK_BPS,
  CAPACITY_PEAK_TOLERANCE
};
