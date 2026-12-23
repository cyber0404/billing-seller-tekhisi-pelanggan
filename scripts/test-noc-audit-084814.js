'use strict';
/**
 * Audit 2026-12-23 08.48.14 (live): NOC 1366x543/fullscreen
 * tumpang tindih, label RX beda, skala speedometer melompat,
 * ACS basi tanpa label, peta tanpa layar penuh, AP online
 * meragukan (nonaktif tapi sesi hidup + status foto sekali muat).
 *
 * Bukti fixture Chromium data realistis (228 PPPoE, 74/76 AP,
 * PON1 64/64, ACS umur 95 dtk): sebelum perbaikan overlap
 * voltase PPPoE x uptime Voucher di 1366x768, label peran pecah
 * per huruf, versi RouterOS terpotong semua ukuran, tick
 * speedometer 13/38 untuk skala 50, sub-label RX gabungan
 * menampilkan WAN grafik terpilih.
 * Tidak menyentuh pembayaran/WA/generate/hapus/isolir/MikroTik live.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const view = read('views/admin/mikrotik_display.ejs');
const map = read('views/admin/map.ejs');
const apMap = read('views/admin/ap_voucher.ejs');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const eq = (a, b, n) => ok(a === b, `${n}: ${a} !== ${b}`);

// ─── Statis: NOC ──────────────────────────────────────────────
ok(view.includes('AUDIT 20261223-084814 NOC'), 'blok CSS audit 084814 ada');
ok(view.includes('.hardware-role, .hardware-name {') &&
   view.includes('text-overflow: ellipsis; overflow-wrap: normal;'),
  'label peran/nama hardware ellipsis, tidak pecah per huruf');
ok(view.includes('uptimeParts') && view.includes("'mgg '"), 'uptime ringkas mgg/hr/j/mnt');
ok(view.includes('stableSpeedoScale') && view.includes('mbps < current * 0.18'),
  'skala speedometer stabil (naik segera, turun hanya jauh di bawah)');
ok(view.includes("maximumFractionDigits: 1"), 'tick speedometer persis (12,5 bukan 13)');
ok(view.includes('maks ${scale.toLocaleString'), 'label skala speedometer = maks');
ok(view.includes("sourceLabel('pppoe', 'PPPoE')") &&
   view.includes('Download (RX) gabungan'),
  'sub-label RX menyebut sumber gabungan, bukan interface grafik');
ok(!view.includes('Trafik Unduh (RX)') && !view.includes('Trafik Unggah (TX)'),
  'label awal RX/TX sama dengan label sesudah data masuk');
ok(view.includes('Redaman RX Terlemah'), 'label redaman RX sama di semua panel');
ok(view.includes('nonaktif sesi hidup') || view.includes('sesinya masih hidup'), 'NOC menyebut AP nonaktif sesi hidup');
// ─── Statis: peta ─────────────────────────────────────────────
for (const [name, src, id] of [['map', map, '#map'], ['ap_voucher', apMap, '#ap-map']]) {
  ok(src.includes(id + ':fullscreen{height:100%!important'),
    name + ': peta layar penuh memenuhi layar');
  ok(src.includes('id="btn-map-fullscreen"') && src.includes('fullscreenchange'),
    name + ': tombol Layar Penuh + invalidateSize saat berubah');
}
ok(apMap.includes('refreshApStatus') && apMap.includes('setInterval(refreshApStatus,30000)'),
  'status AP diperbarui otomatis 30 detik, bukan foto sekali muat');
ok(apMap.includes('ap-status-age') && apMap.includes('diperbarui otomatis 30 dtk'),
  'umur status AP disebut di kartu');
ok(map.includes('apStatusAt') && map.includes('muat ulang untuk terbaru'),
  'peta PPPoE menyebut waktu status AP diambil');
ok(map.includes("a.hasActiveSession?'Nonaktif • sesi masih hidup'"),
  'popup AP peta menyebut sesi masih hidup, label Indonesia');

// ─── Logika: ACS basi + klasifikasi AP (stub DB, tanpa jaringan) ──
const dbStub = { prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 1 }) }),
  exec: () => {} };
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'axios') return { get: async () => ({ data: [] }) };
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('services/mikrotikService') || request === './mikrotikService') {
    return { getAllRouters: () => [], getConnection: async () => null };
  }
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (k, d) => d, getSettings: () => ({}), saveSettings: () => true };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.call(this, request, ...args);
};
try {
  const noc = require(path.join(root, 'services/nocService.js'));
  const now = 1_800_000_000_000;
  const base = { available: true, total: 229, online: 227, stale: false };
  eq(noc._internals.withAcsAge({ ...base, lastSuccessAt: now - 30000 }, now).stale,
    false, 'ACS umur 30 dtk (TTL normal) belum basi');
  eq(noc._internals.withAcsAge({ ...base, lastSuccessAt: now - 44000 }, now).stale,
    false, 'ACS umur 44 dtk belum basi');
  eq(noc._internals.withAcsAge({ ...base, lastSuccessAt: now - 46000 }, now).stale,
    true, 'ACS umur 46 dtk basi (fetch gagal/lambat)');
  eq(noc._internals.withAcsAge({ ...base, lastSuccessAt: now - 95000 }, now).stale,
    true, 'ACS umur 95 dtk basi, tidak lagi tampil segar');
  eq(noc._internals.withAcsAge({ ...base, lastSuccessAt: now - 95000 }, now).ageMs,
    95000, 'umur ACS eksplisit');

  const apSvc = require(path.join(root, 'services/apVoucherService.js'));
  const summary = apSvc.classify({
    now,
    customers: [{ pppoe_username: 'pelanggan1' }],
    secrets: [
      { name: 'pelanggan1', service: 'pppoe', disabled: 'false' },
      { name: 'AP-Online', service: 'pppoe', disabled: 'false' },
      { name: 'AP-Putus', service: 'pppoe', disabled: 'false' },
      { name: 'AP-Nonaktif-Hidup', service: 'pppoe', disabled: 'true' },
      { name: 'AP-Nonaktif-Mati', service: 'pppoe', disabled: 'true' }
    ],
    active: [
      { name: 'pelanggan1', service: 'pppoe' },
      { name: 'AP-Online', service: 'pppoe' },
      { name: 'AP-Online', service: 'pppoe' }, // only-one=no: 2 sesi, tetap 1 AP
      { name: 'AP-Nonaktif-Hidup', service: 'pppoe' }
    ],
    profiles: [], states: [], odps: [], interfaces: []
  });
  eq(summary.online, 1, 'AP online hanya secret aktif bersesi');
  eq(summary.offline, 1, 'AP offline secret aktif tanpa sesi');
  eq(summary.disabled, 2, 'AP nonaktif terhitung');
  eq(summary.disabledWithSession, 1, 'AP nonaktif sesi hidup terhitung terpisah');
  const online = summary.items.find(i => i.secretName === 'AP-Online');
  eq(online.sessionCount, 2, 'dua sesi satu AP tercatat');
  eq(summary.items.filter(i => i.online).length, 1, 'dua sesi tidak menggandakan AP online');
  const dis = summary.items.find(i => i.secretName === 'AP-Nonaktif-Hidup');
  eq(dis.status, 'disabled', 'AP nonaktif sesi hidup bukan online');
  eq(dis.hasActiveSession, true, 'AP nonaktif sesi hidup ditandai');
  eq(apSvc.publicSummary(summary).disabledWithSession, 1,
    'ringkasan publik NOC membawa disabledWithSession');
} catch (e) {
  fail++; console.log('FAIL logika:', e && e.stack || e);
} finally {
  Module._load = origLoad;
}

// ─── Fixture Chromium ─────────────────────────────────────────
function loadEjs() {
  try { return require('ejs'); } catch (_) {}
  for (const p of ['../../local-test/node_modules/ejs', '../../restore-test/node_modules/ejs']) {
    try { return require(path.join(root, p)); } catch (_) {}
  }
  return null;
}
function findChrome() {
  const cands = [process.env.CHROME_BIN,
    path.join(os.homedir(), 'workspace/.qa-browser/chrome/chrome-headless-shell-linux64/chrome-headless-shell'),
    '/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome', '/opt/meta-chromium/chrome'];
  return cands.find(c => c && fs.existsSync(c)) || null;
}
const ejs = loadEjs();
const chrome = findChrome();
if (!ejs || !chrome) {
  console.log('LEWATI visual: ' + (!ejs ? 'ejs tidak ada ' : '') + (!chrome ? 'chromium tidak ada' : ''));
  console.log(`test-noc-audit-084814: ${pass} lulus, ${fail} gagal (statis+logika)`);
  process.exit(fail ? 1 : 0);
}

const now = Date.now();
const hist = Array.from({ length: 40 }, (_, i) => ({
  time: now - (40 - i) * 2500, label: '08.4' + (i % 10),
  rxMbps: 150 + ((i * 37) % 120), txMbps: 40 + ((i * 13) % 50)
}));
const hw = (id, name, board) => ({
  id, name, configured: true, connected: true, resourceAvailable: true,
  uptime: '2w3d4h5m', boardName: board, version: '7.24.7 (long-term)',
  cpuFrequency: 1400, cpuCount: 4, temperature: 52.4, voltage: 24.1, cpuLoad: 45,
  memoryPercent: 69.5, freeMemory: 312 * 1048576, totalMemory: 1024 * 1048576,
  hddPercent: 38, freeHdd: 120 * 1048576, totalHdd: 512 * 1048576
});
const payload = {
  ok: true, offline: false,
  warning: 'PON1 penuh 64/64 • 3 ONT redaman kritis',
  alerts: [{ type: 'pon-full', message: 'PON penuh: PON1 64/64' },
           { type: 'rx-critical', count: 3, message: '3 ONT redaman kritis' }],
  health: { status: 'degraded', reasons: ['pon-full', 'rx-critical'] },
  timestamp: now,
  routers: { pppoe: { id: 1, name: 'MikroTik PPPoE Utama' }, voucher: { id: 2, name: 'MikroTik Voucher' } },
  hardware: { pppoe: hw(1, 'MikroTik PPPoE Utama', 'RB5009UG+S+'), voucher: hw(2, 'MikroTik Voucher', 'RB750Gr3 hEX') },
  router: { ...hw(1, 'MikroTik PPPoE Utama', 'RB5009UG+S+'), role: 'pppoe' },
  traffic: {
    wanInterface: 'ether1-ISP-utama', wanRxBps: 209.4e6, wanTxBps: 61.2e6,
    wan: { interface: 'ether1-ISP-utama', rxBps: 209.4e6, txBps: 61.2e6, rateKnown: true, wanSource: 'route' },
    wanPppoe: { interface: 'ether1-ISP-utama', rxBps: 209.4e6, txBps: 61.2e6, rateKnown: true, wanSource: 'route' },
    wanVoucher: { interface: 'ether1-ke-pppoe', rxBps: 31.2e6, txBps: 9.4e6, rateKnown: true, wanSource: 'route' },
    pppoe: { rxBps: 198e6, txBps: 205e6 }, voucher: { rxBps: 17e6, txBps: 18e6 },
    combined: { rxBps: 240.6e6, txBps: 70.6e6, rateKnown: true, complete: true, knownSourceCount: 2, sampledAt: now,
      sources: [
        { role: 'pppoe', interface: 'ether1-ISP-utama', rxBps: 209.4e6, txBps: 61.2e6, rateKnown: true, wanSource: 'route' },
        { role: 'voucher', interface: 'ether1-ke-pppoe', rxBps: 31.2e6, txBps: 9.4e6, rateKnown: true, wanSource: 'route' }] },
    history: hist, historyPppoe: hist,
    historyVoucher: hist.map(h => ({ ...h, rxMbps: h.rxMbps / 10, txMbps: h.txMbps / 10 })),
    sampledAt: now,
    stats: { available: true, monthComplete: false,
      peakToday: { totalMbps: 328.9, rxMbps: 260.1, txMbps: 68.8, hourLabel: '19.00–20.00 WIB' },
      month: { rxBytes: 4.2e12, txBytes: 1.1e12, totalBytes: 5.3e12, gapSeconds: 0, resets: 0, partial: false },
      capacity: { rxMbps: null, txMbps: null, status: 'unconfigured', percent: null } }
  },
  interfaces: [], interfacesRouter: { id: 1, name: 'MikroTik PPPoE Utama', role: 'pppoe' },
  interfaceSetup: { pppoe: { uplink: 'ether1-ISP-utama', activeUnused: ['ether5'] },
                    voucher: { uplink: 'ether1-ke-pppoe', activeUnused: [] } },
  pppoeInterfaces: [], voucherInterfaces: [],
  clients: {
    pppoe: { total: 312, enabled: 305, active: 228, offline: 77, disabled: 7, activePercent: 74.8 },
    hotspot: { total: 5075, enabled: 4900, activeUsers: 196, activeSessions: 201, disabled: 175, available: true, activePercent: 4.1 },
    voucherSource: { stock: { available: true, total: 5075, onlineUsers: 196, availableStock: 3200, used: 1700 } },
    billing: { total: 157, active: 150, suspended: 7 },
    apVoucher: { available: true, total: 78, enabled: 76, online: 74, offline: 2, disabled: 2, disabledWithSession: 1 },
    categories: {
      billingCustomers: { total: 157, active: 150, suspended: 7 },
      apVoucher: { available: true, total: 78, enabled: 76, online: 74, offline: 2, disabled: 2, disabledWithSession: 1 },
      voucherUsersOnline: 196, voucherSessionsOnline: 201,
      voucherStock: { available: true, total: 5075, availableStock: 3200, used: 1700 },
      pppoeSecrets: { total: 312, enabled: 305, online: 228, offline: 77, disabled: 7 }
    }
  },
  acs: { configured: true, available: true, partial: false, pending: false,
    stale: true, ageMs: 95000, total: 229, online: 227, onlinePercent: 99.1, onlineViaPppoe: 2,
    critical: 3, staleCritical: 1, weak: 9, rxWeak: 9, rxKnown: 210, rxUnknown: 19, redamanOk: false,
    worstRxFresh: [{ label: 'Pelanggan Nama Panjang', displayLabel: 'Pelanggan Nama Panjang', rx: -31.24, fresh: true, ageMs: 60000 }],
    worstRxStale: [{ label: 'ONT Lama', rx: -33.1, fresh: false, ageMs: 7200000 }], worstRx: [],
    longestOffline: [{ label: 'Pelanggan Offline Terlama', displayLabel: 'Pelanggan Offline Terlama', offlineMs: 3 * 86400000, ageMs: 3 * 86400000, rx: -28.4 }],
    servers: [{ name: 'ACS Utama GobesNet', total: 229, online: 227, available: true }], ontOfflineEvents: [] },
  oltPon: { configured: true, available: true, pending: false, stale: false, partial: false, total: 229, online: 229,
    pons: [1, 2, 3, 4].map(i => ({ ponPort: i, onuCount: [64, 63, 51, 51][i - 1],
      online: [64, 63, 51, 51][i - 1], offline: 0, capacity: 64,
      freePorts: 64 - [64, 63, 51, 51][i - 1], usedPercent: [100, 98.4, 79.7, 79.7][i - 1],
      full: i === 1, nearFull: i === 2 })) },
  operations: { openTickets: 4, staleTickets24h: 1,
    lastBackup: { modifiedAt: new Date(now - 3600000).toISOString(), ageHours: 1 } },
  topPanels: {
    topBandwidth: Array.from({ length: 5 }, (_, i) => ({
      label: 'Pelanggan Bandwidth Terbesar Nomor ' + (i + 1) + ' Nama Panjang',
      secret: 'pelanggan-uji-' + (i + 1), totalBytes: (900 - i * 100) * 1e9,
      downloadBytes: (700 - i * 80) * 1e9, uploadBytes: (200 - i * 20) * 1e9 })),
    frequentOffline: Array.from({ length: 5 }, (_, i) => ({
      label: 'Pelanggan Sering Terputus Nomor ' + (i + 1),
      secret: 'sering-putus-' + (i + 1), offlineCount: 12 - i })),
    topSellers: [] },
  attendanceEvents: [], security: { blockedCount: 17, available: true },
  server: { nodeVersion: 'v20.0.0', hostMemoryUsedMb: 512, hostMemoryTotalMb: 1024, hostMemPercent: 50 }
};

let html = ejs.render(view, {
  lang: 'id', title: 'NOC', company: 'Gobes Net',
  routers: [{ id: 1, name: 'MikroTik PPPoE Utama', role: 'pppoe' },
            { id: 2, name: 'MikroTik Voucher', role: 'voucher' }],
  isPublicNoc: false, nocApiUrl: '/admin/api/mikrotik/monitoring-display-data'
}, { filename: path.join(root, 'views/admin/mikrotik_display.ejs') });
html = html.replace(/<link[^>]+>/g, '')
  .replace('<script src="/js/chart.umd.js"></script>',
    '<script>' + fs.readFileSync(path.join(root, 'public/js/chart.umd.js'), 'utf8') + '</script>')
  .replace('</head>', `<script>
    window.__payload = ${JSON.stringify(payload)};
    window.fetch = async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(window.__payload)) });
    window.EventSource = class { constructor() {} close() {} };
  </script></head>`)
  .replace('</body>', `<script>
  window.addEventListener('load', () => setTimeout(() => {
    const vis = el => { const s = getComputedStyle(el), b = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
    const name = el => (el.id ? '#' + el.id : el.tagName + '.' + String(el.className||'').split(' ')[0]) + ' "' + (el.textContent||'').trim().slice(0,30) + '"';
    const inTicker = el => Boolean(el.closest('.noc-ticker-bar'));
    const clipped = [], overlaps = [];
    document.querySelectorAll('body *').forEach(el => {
      if (!vis(el) || inTicker(el) || el.children.length) return;
      const cs = getComputedStyle(el);
      if (!(el.textContent || '').trim() || cs.overflow === 'visible') return;
      if (cs.textOverflow === 'ellipsis') return; // ellipsis + title = disengaja
      // clamp baris dengan title rincian penuh juga disengaja
      if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none' && el.title) return;
      if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2)
        clipped.push(name(el) + ' "' + el.textContent.trim().slice(0, 40) + '"');
    });
    const leaves = [...document.querySelectorAll('body *')]
      .filter(el => vis(el) && !inTicker(el) && !el.children.length && (el.textContent || '').trim());
    for (let i = 0; i < leaves.length; i++) for (let j = i + 1; j < leaves.length; j++) {
      const a = leaves[i].getBoundingClientRect(), b = leaves[j].getBoundingClientRect();
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ox > 3 && oy > 3) overlaps.push(name(leaves[i]) + ' <> ' + name(leaves[j]));
    }
    const txt = id => { const e = document.getElementById(id); return e ? e.textContent.trim() : null; };
    const pre = document.createElement('pre'); pre.id = 'probe-result';
    pre.textContent = 'PROBE ' + JSON.stringify({
      clipped, overlaps,
      scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      kpiRxLabel: txt('kpi-rx-label'), kpiRxIface: txt('kpi-rx-interface'),
      ontSummary: txt('kpi-ont-summary'), apVal: txt('ap-voucher-val'),
      speedoP: txt('speedo-pppoe-scale'), speedoV: txt('speedo-voucher-scale'),
      ticksV: [0, 1, 2, 3, 4].map(i => txt('speedo-voucher-tick-' + i)),
      uptime: txt('hw-pppoe-uptime'),
      roleH: Math.round(document.querySelector('.hardware-role').getBoundingClientRect().height)
    });
    document.body.appendChild(pre);
  }, 1800));
  </script></body>`);

const outDir = process.env.NOC_AUDIT_OUT || '/tmp/gobes-noc-audit-084814';
fs.mkdirSync(outDir, { recursive: true });
const fixture = path.join(outDir, 'noc.html');
fs.writeFileSync(fixture, html);

for (const [w, h] of [[1366, 543], [1366, 768], [1920, 1080], [1093, 614]]) {
  const out = execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
    `--window-size=${w},${h}`, '--virtual-time-budget=6000', '--dump-dom',
    'file://' + fixture], { encoding: 'utf8', timeout: 60000, maxBuffer: 50e6, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = out.match(/PROBE (\{.*?\})<\/pre>/s);
  ok(Boolean(m), `${w}x${h}: probe terbaca`);
  if (!m) continue;
  const d = JSON.parse(m[1]);
  console.log(`bukti ${w}x${h}:`, JSON.stringify(d));
  eq(d.overlaps.length, 0, `${w}x${h}: tidak ada tumpang tindih teks`);
  eq(d.clipped.length, 0, `${w}x${h}: tidak ada teks terpotong tanpa ellipsis`);
  eq(d.scroll[0] <= w && d.scroll[1] <= h, true, `${w}x${h}: satu layar tanpa scroll`);
  eq(d.kpiRxLabel, 'Download (RX) Gabungan 2 MikroTik', `${w}x${h}: label RX gabungan`);
  ok(d.kpiRxIface.includes('PPPoE: ether1-ISP-utama') && d.kpiRxIface.includes('Voucher: ether1-ke-pppoe'),
    `${w}x${h}: sub-label RX menyebut dua sumber`);
  ok(d.ontSummary.includes('(basi)'), `${w}x${h}: ACS umur 95 dtk berlabel basi`);
  ok(d.apVal.includes('1 nonaktif'), `${w}x${h}: AP nonaktif sesi hidup disebut`);
  eq(d.ticksV.join('/'), '0/12,5/25/37,5/50', `${w}x${h}: tick speedometer voucher persis`);
  ok(d.speedoP.startsWith('maks ') && d.speedoV === 'maks 50 Mbps',
    `${w}x${h}: skala speedometer berlabel maks`);
  ok(d.uptime.includes('2mgg'), `${w}x${h}: uptime ringkas`);
  ok(d.roleH <= 20, `${w}x${h}: label peran satu baris (h=${d.roleH})`);
  execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
    `--window-size=${w},${h}`, '--virtual-time-budget=6000',
    `--screenshot=${path.join(outDir, `noc-${w}x${h}.png`)}`, 'file://' + fixture],
    { timeout: 60000, stdio: 'ignore' });
}
console.log('Screenshot:', outDir);
console.log(`test-noc-audit-084814: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
