'use strict';
/* Satu sumber angka RAM server Billing untuk Monitoring, NOC/
   Dashboard, briefing, dan API admin. Definisi tunggal:
   terpakai = total - tersedia (MemAvailable di Linux).
   MemAvailable sudah memperhitungkan cache yang bisa dilepas,
   jadi cache TIDAK dihitung terpakai. Dulu Monitoring memakai
   MemAvailable sedangkan NOC memakai os.freemem() (MemFree,
   cache dihitung terpakai) sehingga persennya beda jauh untuk
   server yang sama. */
const os = require('os');
const fs = require('fs');

const HOST_MEMORY_LABEL =
  'RAM server Billing (total − tersedia; cache tidak dihitung terpakai)';

function parseMemAvailableBytes(meminfoText) {
  const m = String(meminfoText || '').match(/^MemAvailable:\s+(\d+)\s+kB/m);
  if (!m) return null;
  const bytes = Number(m[1]) * 1024;
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}

function hostMemoryFrom(totalBytes, availableBytes) {
  const total = Number(totalBytes);
  if (!Number.isFinite(total) || total <= 0) {
    return { totalBytes: null, availableBytes: null, usedBytes: null,
      percent: null, source: 'belum-terbaca', label: HOST_MEMORY_LABEL };
  }
  let available = Number(availableBytes);
  if (!Number.isFinite(available) || available < 0) available = null;
  if (available !== null && available > total) available = total;
  const used = available === null ? null : Math.max(0, total - available);
  return {
    totalBytes: total,
    availableBytes: available,
    usedBytes: used,
    percent: used === null ? null
      : Math.min(100, Math.max(0, (used / total) * 100)),
    source: available === null ? 'belum-terbaca' : 'memavailable',
    label: HOST_MEMORY_LABEL
  };
}

function getHostMemory(deps = {}) {
  const osImpl = deps.os || os;
  const readFile = deps.readFileSync || fs.readFileSync;
  let available = null;
  try {
    available = parseMemAvailableBytes(readFile('/proc/meminfo', 'utf8'));
  } catch (_) { available = null; }
  if (available === null) {
    /* Non-Linux / meminfo tidak terbaca: os.freemem() adalah
       pendekatan tersedia terbaik yang ada; label tetap sama
       agar tidak ada dua definisi di tampilan. */
    try { available = Number(osImpl.freemem()); } catch (_) { available = null; }
  }
  let total = null;
  try { total = Number(osImpl.totalmem()); } catch (_) { total = null; }
  return hostMemoryFrom(total, available);
}

module.exports = {
  HOST_MEMORY_LABEL, parseMemAvailableBytes, hostMemoryFrom, getHostMemory
};
