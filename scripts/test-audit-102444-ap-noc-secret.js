'use strict';
/**
 * Audit 2026-12-23 10.24.44 (live): badge Offline AP 004 hilang
 * di Peta Voucher, NOC 1366x543 frekuensi/suhu/voltase/kapasitas
 * terpotong, label secret membingungkan ("Secret Secret PPPoE"
 * di Router + "Secret PPPoE" tanpa penjelasan pelanggan+AP di
 * NOC). Titik AP skip. Pembayaran/WA/generate/hapus/isolir/
 * MikroTik/setting live tidak disentuh.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const noc = read('views/admin/mikrotik_display.ejs');
const apMap = read('views/admin/ap_voucher.ejs');
const routers = read('views/admin/routers.ejs');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };

// ─── Statis: badge AP tidak bisa hilang ───────────────────────
ok(apMap.includes('ap-badge-row'), 'badge AP di baris sendiri di bawah nama/secret');
ok(apMap.includes("document.createElement('span')") &&
   apMap.includes('badge.className'),
  'refresh status membuat ulang badge bila hilang dari kartu');
ok(apMap.includes("querySelectorAll('.ap-side-item')") &&
   apMap.includes('data-secret'),
  'badge daftar samping AP ikut diperbarui refresh');
ok(apMap.includes('ap-offline-duration'),
  'lama offline kartu ikut diperbarui refresh');
// ─── Statis: NOC teks pendek + label jelas ────────────────────
ok(noc.includes('Akun PPPoE (pelanggan+AP)'),
  'label ringkasan NOC jelas: akun PPPoE pelanggan+AP');
ok(!noc.includes('Belum cocok secret'),
  'tidak ada jargon "Belum cocok secret" di NOC');
ok(!routers.includes('Secret Secret'),
  'tidak ada label dobel "Secret Secret" di Router');
ok(noc.includes('capacityShortText') || noc.includes('Kapasitas aman'),
  'teks kapasitas pendek, rincian penuh di title');
ok(noc.includes("'—'") && noc.includes('tidak terbaca'),
  'suhu/voltase/frekuensi belum terbaca tampil — + title penuh');

// ─── Fixture Chromium data mirip live ─────────────────────────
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
  console.log(`test-audit-102444: ${pass} lulus, ${fail} gagal (statis)`);
  process.exit(fail ? 1 : 0);
}

const now = Date.now();
const hist = Array.from({ length: 40 }, (_, i) => ({
  time: now - (40 - i) * 2500, label: '10.2' + (i % 10),
  rxMbps: 300 + ((i * 37) % 200), txMbps: 60 + ((i * 13) % 80)
}));
const hw = (id, name, board, version, freq, temp, volt) => ({
  id, name, configured: true, connected: true, resourceAvailable: true,
  uptime: '4d4h42m10s', boardName: board, version,
  cpuFrequency: freq, cpuCount: 4, temperature: temp, voltage: volt, cpuLoad: 45,
  memoryPercent: 69.5, freeMemory: 312 * 1048576, totalMemory: 1024 * 1048576,
  hddPercent: 38, freeHdd: 120 * 1048576, totalHdd: 512 * 1048576
});
const payload = {
  ok: true, offline: false,
  warning: 'PON1 penuh 64/64',
  alerts: [{ type: 'pon-full', message: 'PON penuh: PON1 64/64' }],
  health: { status: 'degraded', reasons: ['pon-full'] },
  timestamp: now,
  routers: { pppoe: { id: 1, name: 'MikroTik PPPoE' }, voucher: { id: 2, name: 'MikroTik Voucher' } },
  hardware: {
    pppoe: hw(1, 'MikroTik PPPoE', 'RB5009UG+S+IN', '7.24.7 (long-term)', 1400, 41, null),
    voucher: hw(2, 'MikroTik Voucher', 'RB450Gx4', '6.49.23 (stable)', 716, 25, 25.3)
  },
  router: { ...hw(1, 'MikroTik PPPoE', 'RB5009UG+S+IN', '7.24.7 (long-term)', 1400, 41, null), role: 'pppoe' },
  traffic: {
    wanInterface: 'ether1', wanRxBps: 494e6, wanTxBps: 120e6,
    wan: { interface: 'ether1', rxBps: 494e6, txBps: 120e6, rateKnown: true, wanSource: 'route' },
    wanPppoe: { interface: 'ether1', rxBps: 494e6, txBps: 120e6, rateKnown: true, wanSource: 'route' },
    wanVoucher: { interface: 'ether1-ke-pppoe', rxBps: 140e6, txBps: 30e6, rateKnown: true, wanSource: 'route' },
    pppoe: { rxBps: 480e6, txBps: 500e6 }, voucher: { rxBps: 130e6, txBps: 140e6 },
    combined: { rxBps: 634e6, txBps: 150e6, rateKnown: true, complete: true, knownSourceCount: 2, sampledAt: now,
      sources: [
        { role: 'pppoe', interface: 'ether1', rxBps: 494e6, txBps: 120e6, rateKnown: true, wanSource: 'route' },
        { role: 'voucher', interface: 'ether1-ke-pppoe', rxBps: 140e6, txBps: 30e6, rateKnown: true, wanSource: 'route' }] },
    history: hist, historyPppoe: hist,
    historyVoucher: hist.map(h => ({ ...h, rxMbps: h.rxMbps / 4, txMbps: h.txMbps / 4 })),
    sampledAt: now,
    stats: { available: true, monthComplete: false,
      peakToday: { totalMbps: 1011.15, rxMbps: 800, txMbps: 211.15, hourLabel: '19.00–20.00 WIB' },
      month: { rxBytes: 4.2e12, txBytes: 1.1e12, totalBytes: 5.3e12, gapSeconds: 0, resets: 0, partial: false },
      capacity: { rxMbps: 750, txMbps: 750, status: 'critical', percent: 95.1,
        rxPercent: 84.5, txPercent: 20, peakPercent: 122, peakRxPercent: 106.7,
        peakTxPercent: 28.2, partial: false } }
  },
  interfaces: [], interfacesRouter: { id: 1, name: 'MikroTik PPPoE', role: 'pppoe' },
  interfaceSetup: { pppoe: { uplink: 'ether1', activeUnused: [] },
                    voucher: { uplink: 'ether1-ke-pppoe', activeUnused: [] } },
  pppoeInterfaces: [], voucherInterfaces: [],
  clients: {
    pppoe: { total: 233, enabled: 233, active: 228, offline: 5, disabled: 0, activePercent: 97.9 },
    hotspot: { total: 4799, enabled: 4799, activeUsers: 158, activeSessions: 160, disabled: 0, available: true, activePercent: 3.3 },
    voucherSource: { stock: { available: true, total: 4799, onlineUsers: 158, availableStock: 4509, used: 290 } },
    billing: { total: 157, active: 150, suspended: 7 },
    apVoucher: { available: true, total: 76, enabled: 76, online: 74, offline: 2, disabled: 0, disabledWithSession: 0 },
    categories: {
      billingCustomers: { total: 157, active: 150, suspended: 7 },
      apVoucher: { available: true, total: 76, enabled: 76, online: 74, offline: 2, disabled: 0, disabledWithSession: 0 },
      voucherUsersOnline: 158, voucherSessionsOnline: 160,
      voucherStock: { available: true, total: 4799, availableStock: 4509, used: 290 },
      pppoeSecrets: { total: 233, enabled: 233, online: 228, offline: 5, disabled: 0 }
    }
  },
  acs: { configured: true, available: true, partial: false, pending: false,
    stale: false, ageMs: 5000, total: 226, online: 226, onlinePercent: 100, onlineViaPppoe: 0,
    critical: 1, staleCritical: 0, weak: 20, rxWeak: 20, rxKnown: 225, rxUnknown: 1, redamanOk: false,
    worstRxFresh: [{ label: 'NUS-IIS-SUSANTI', displayLabel: 'NUS-IIS-SUSANTI', rx: -27.45, fresh: true, ageMs: 60000 }],
    worstRxStale: [], worstRx: [],
    longestOffline: [], servers: [{ name: 'ACS', total: 226, online: 226, available: true }],
    ontOfflineEvents: [] },
  oltPon: { configured: true, available: true, pending: false, stale: false, partial: false, total: 229, online: 229,
    pons: [1, 2, 3, 4].map(i => ({ ponPort: i, onuCount: [64, 63, 51, 51][i - 1],
      online: [64, 63, 51, 51][i - 1], offline: 0, capacity: 64,
      freePorts: 64 - [64, 63, 51, 51][i - 1], usedPercent: [100, 98.4, 79.7, 79.7][i - 1],
      full: i === 1, nearFull: i === 2 })) },
  operations: { openTickets: 4, staleTickets24h: 3,
    lastBackup: { modifiedAt: new Date(now - 3600000).toISOString(), ageHours: 1 } },
  topPanels: {
    topBandwidth: Array.from({ length: 5 }, (_, i) => ({
      label: 'Pelanggan Bandwidth Terbesar Nomor ' + (i + 1),
      secret: 'secret-pelanggan-' + (i + 1),
      downloadBytes: (700 - i * 80) * 1e9, uploadBytes: (200 - i * 20) * 1e9 })),
    frequentOffline: Array.from({ length: 5 }, (_, i) => ({
      label: 'Pelanggan Sering Terputus Nomor ' + (i + 1),
      secret: 'secret-putus-' + (i + 1), count: 9 - i })),
    topSellers: [] },
  attendanceEvents: [], security: { blockedCount: 52, available: true },
  server: { nodeVersion: 'v20.0.0', hostMemoryUsedMb: 512, hostMemoryTotalMb: 1024, hostMemPercent: 50 }
};

let html = ejs.render(noc, {
  lang: 'id', title: 'NOC', company: 'Gobes Net',
  routers: [{ id: 1, name: 'MikroTik PPPoE', role: 'pppoe' },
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
    const rect = id => { const e = document.getElementById(id);
      if (!e) return null; const b = e.getBoundingClientRect();
      return { text: e.textContent.trim(), title: e.title || '',
        x: Math.round(b.x), y: Math.round(b.y),
        w: Math.round(b.width), h: Math.round(b.height),
        right: Math.round(b.right), bottom: Math.round(b.bottom),
        sw: e.scrollWidth, cw: e.clientWidth, sh: e.scrollHeight, ch: e.clientHeight }; };
    const panels = {};
    for (const key of ['pppoe', 'voucher']) {
      const p = document.getElementById('hardware-' + key);
      const b = p.getBoundingClientRect();
      panels[key] = { x: Math.round(b.x), y: Math.round(b.y),
        right: Math.round(b.right), bottom: Math.round(b.bottom),
        w: Math.round(b.width), h: Math.round(b.height) };
    }
    const ids = ['hw-pppoe-freq','hw-pppoe-temp','hw-pppoe-voltage',
      'hw-voucher-freq','hw-voucher-temp','hw-voucher-voltage',
      'hw-pppoe-board','hw-pppoe-version','hw-voucher-board','hw-voucher-version',
      'combined-capacity-text','combined-capacity-percent','pppoe-secret-val'];
    const out = { panels, els: {} };
    ids.forEach(id => { out.els[id] = rect(id); });
    const labels = [];
    document.querySelectorAll('.hardware-vital > span').forEach(e => {
      const b = e.getBoundingClientRect();
      labels.push({ text: e.textContent.trim(), sw: e.scrollWidth, cw: e.clientWidth,
        right: Math.round(b.right), bottom: Math.round(b.bottom) });
    });
    out.vitalLabels = labels;
    const pre = document.createElement('pre'); pre.id = 'probe-result';
    pre.textContent = 'PROBE ' + JSON.stringify(out);
    document.body.appendChild(pre);
  }, 1800));
  </script></body>`);

const outDir = process.env.NOC_AUDIT_OUT || '/tmp/gobes-noc-audit-102444';
fs.mkdirSync(outDir, { recursive: true });
const fixture = path.join(outDir, 'noc.html');
fs.writeFileSync(fixture, html);

for (const [w, h] of [[1366, 543], [1366, 768], [1920, 1080]]) {
  const out = execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
    `--window-size=${w},${h}`, '--virtual-time-budget=6000', '--dump-dom',
    'file://' + fixture], { encoding: 'utf8', timeout: 60000, maxBuffer: 50e6, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = out.match(/PROBE (\{.*?\})<\/pre>/s);
  ok(Boolean(m), `${w}x${h}: probe terbaca`);
  if (!m) continue;
  const d = JSON.parse(m[1]);
  console.log(`bukti ${w}x${h}:`, JSON.stringify(d));
  for (const key of ['pppoe', 'voucher']) {
    const p = d.panels[key];
    for (const part of ['freq', 'temp', 'voltage', 'board', 'version']) {
      const e = d.els[`hw-${key}-${part}`];
      ok(e && e.bottom <= p.bottom + 1 && e.right <= p.right + 1 && e.y >= p.y - 1,
        `${w}x${h}: ${key} ${part} utuh di dalam panel ("${e && e.text}" bottom=${e && e.bottom} panel=${p.bottom})`);
      ok(e && e.sw <= e.cw + 2,
        `${w}x${h}: ${key} ${part} tidak terpotong mendatar ("${e && e.text}" sw=${e && e.sw} cw=${e && e.cw})`);
    }
  }
  d.vitalLabels.forEach(l => ok(l.sw <= l.cw + 2,
    `${w}x${h}: label vital "${l.text}" tidak terpotong (sw=${l.sw} cw=${l.cw})`));
  const cap = d.els['combined-capacity-text'];
  ok(cap && cap.sw <= cap.cw + 2 && cap.sh <= cap.ch + 2,
    `${w}x${h}: teks kapasitas tidak terpotong ("${cap && cap.text}" sw=${cap && cap.sw} cw=${cap && cap.cw})`);
  ok(cap && cap.text.length <= 70,
    `${w}x${h}: teks kapasitas pendek (${cap && cap.text.length} huruf)`);
  ok(cap && cap.title.length > cap.text.length,
    `${w}x${h}: rincian kapasitas penuh di title`);
  execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
    `--window-size=${w},${h}`, '--virtual-time-budget=6000',
    `--screenshot=${path.join(outDir, `noc-${w}x${h}.png`)}`, 'file://' + fixture],
    { timeout: 60000, stdio: 'ignore' });
}
console.log('Screenshot:', outDir);
console.log(`test-audit-102444: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
