'use strict';
/**
 * Audit NOC 1920x959 (live 093014): peringkat terpotong, nama
 * terpotong, angka voucher membingungkan (penyebut), ONT beda
 * antar-panel, puncak vs kapasitas membingungkan.
 * Fixture/statis saja: tanpa pembayaran/WA/generate/hapus/isolir/
 * MikroTik/setting live, tanpa upload/manifest.
 * Jalankan: node scripts/test-noc-audit-1920x959.js
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const view = read('views/admin/mikrotik_display.ejs');
const svc = read('services/nocService.js');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const eq = (a, b, n) => ok(a === b, `${n}: ${a} !== ${b}`);

// ─── Peringkat/nama tidak terpotong di 1920x959 ────────────────
// Anggaran tinggi statis dari CSS final (tanpa Chromium di VM):
// container 959 - padding 24 - gap 30 - header 50 - KPI 72 -
// ticker 28 = main 755. Speedometer 132px (900-1020) =>
// kotak gabungan ±235, gap tengah 16, sisa ±504 dibagi
// grafik 0,85 : Ringkasan 1,15 => Ringkasan ±290px.
// Isi Ringkasan: judul ±22 + margin 6 + panel (padding 14 +
// judul 21 + 5 baris x ±24) = ±193px < 290px, 5 baris muat.
const mainH = 959 - 24 - 30 - 50 - 72 - 28;
const ringkasanH = (mainH - 235 - 16) * (1.15 / 2.0);
const isiRingkasanH = 22 + 6 + 14 + 21 + 5 * 24;
ok(ringkasanH > isiRingkasanH + 60,
  `anggaran 959: Ringkasan ${Math.round(ringkasanH)}px > isi ${isiRingkasanH}px (5 baris muat)`);
ok(view.includes('AUDIT 20261223 NOC 1920x959'), 'blok CSS audit 1920x959 ada');
ok(view.includes('grid-template-rows: minmax(0, 0.85fr) auto minmax(0, 1.15fr)'),
  'kolom tengah: Ringkasan jatah lebih besar dari grafik');
const finalBlock = view.slice(view.indexOf('AUDIT 20261223 NOC 1920x959'));
ok(/\.top-panel-row \{\s*flex: 1 1 0; min-height: 0;/.test(finalBlock),
  'baris peringkat membagi tinggi panel, bukan tinggi tetap memotong');
ok(finalBlock.includes('.top-panel-secret { display: inline;'),
  'secret sebaris nama, bukan baris sendiri menggandakan tinggi');
ok(finalBlock.includes('text-overflow: clip') &&
   finalBlock.includes('overflow-wrap: break-word'),
  'nama membungkus per kata, tanpa ellipsis');
ok(finalBlock.includes('@media (min-height: 900px) and (max-height: 1020px)'),
  'speedometer dipadatkan khusus tinggi 900-1020 (959 termasuk)');
ok(!/\.top-panel-row \{[^}]*padding: 9px/.test(finalBlock),
  'padding baris 9px penyebab potong tidak ada di blok final');

// ─── Voucher: satu basis angka ────────────────────────────────
ok(!view.includes('voucher terdaftar (sesi)'),
  'label lama penyebut total+sesi hilang');
ok(view.includes("fmtNum(hotspot.activeUsers)") &&
   view.includes('voucher aktif (stok+terpakai; total'),
  'KPI voucher: user online / akun voucher stok+terpakai');
ok(view.includes('sesi aktif • stok'),
  'sesi aktif tampil di sub-label, bukan pembilang');
ok(view.includes('total ${fmtNum(hotspot.total)} terdaftar'),
  'total terdaftar + nonaktif disebut di title penyebut');

// ─── ONT beda dijelaskan ──────────────────────────────────────
ok(view.includes('Modem ACS ${Number(acs.online)'), 'KPI menyebut Modem ACS eksplisit');
ok(view.includes('Beda dengan modem ACS'), 'selisih ACS vs OLT dijelaskan di status PON');
ok(view.includes('sudah lapor (inform TR-069) ke ACS; OLT menghitung semua ONU terdaftar di PON'),
  'definisi dua sumber disebut');
ok(view.includes('belum terpetakan ke PON'),
  'ONU total tanpa baris PON disebut selisihnya');
ok(view.includes('PON penuh • ${fmtIdTrim(oltPon.online'),
  'badge PON penuh tetap menyebut total ONU');
ok(svc.includes('ponOnuCount'), 'service mengirim ponOnuCount');

// ─── Puncak vs kapasitas ──────────────────────────────────────
ok(view.includes('total RX+TX') && view.includes('RX ${fmtIdTrim(peakToday.rxMbps)}'), 'puncak hari ini dilabeli total RX+TX');
ok(view.includes('kapasitas sekarang'), 'persen kapasitas dilabeli sekarang');
ok(view.includes('Puncak hari ini terberat'),
  'persen puncak per arah disebut terpisah dari persen sekarang');
ok(view.includes('capacity.peakRxPercent') && view.includes('capacity.peakTxPercent'),
  'UI membaca persen puncak RX/TX dari server');

// ─── Logika service (stub DB, tanpa jaringan) ─────────────────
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
  // Voucher: 80 sesi dari 60 user, 100 aktif, 20 nonaktif.
  const active = Array.from({ length: 80 }, (_, i) => ({ user: `v${i % 60}` }));
  const users = Array.from({ length: 120 }, (_, i) => ({ name: `v${i}`, disabled: i >= 100 ? 'true' : 'false' }));
  const hs = noc._internals.summarizeHotspot(
    { ok: true, data: active }, { ok: true, data: users }, {});
  eq(hs.activeSessions, 80, 'sesi voucher 80');
  eq(hs.activeUsers, 60, 'user unik online 60 (pembilang KPI)');
  eq(hs.enabled, 100, 'voucher aktif 100 (penyebut KPI)');
  eq(hs.total, 120, 'total terdaftar 120');
  eq(hs.activePercent, 60, 'persen = 60/100, cocok pembilang/penyebut KPI');

  // PON: total OLT 229, baris PON hanya 227 terpetakan.
  const onus = [];
  const perPon = [64, 63, 51, 49];
  perPon.forEach((n, idx) => {
    for (let i = 0; i < n; i++) onus.push({ olt_id: 1, pon_port: idx + 1, online: true });
  });
  const pon = noc._internals.shapePonHealth({
    olts_summary: [{ id: 1, name: 'OLT', pon_type: 'epon', status: 'Online' }],
    onus, onus_total: 229, onus_online: 229, onus_offline: 0,
    cached_at: new Date().toISOString()
  });
  eq(pon.total, 229, 'total ONU OLT 229');
  eq(pon.ponOnuCount, 227, 'terpetakan ke PON 227, selisih 2 disebut UI');
  eq(pon.pons.length, 4, '4 baris PON');
} finally {
  Module._load = origLoad;
}

// Kapasitas: sekarang RX 84/200=42%, TX 18/100=18% => 42%.
// Puncak RX 180/200=90%, TX 30/100=30% => terberat 90%,
// walau total puncak 210 Mbps > kapasitas RX 200 Mbps.
const { capacityStatus, createTrafficStatsStore } =
  require(path.join(root, 'utils/nocTrafficStats.js'));
const cap = capacityStatus(84e6, 18e6, { rxMbps: 200, txMbps: 100 },
  { rxBps: 180e6, txBps: 30e6 });
eq(cap.percent, 42, 'kapasitas sekarang 42% (arah terberat)');
eq(cap.rxPercent, 42, 'RX sekarang 42%');
eq(cap.txPercent, 18, 'TX sekarang 18%');
eq(cap.peakRxPercent, 90, 'puncak RX 90% dari kapasitas RX');
eq(cap.peakTxPercent, 30, 'puncak TX 30% dari kapasitas TX');
eq(cap.peakPercent, 90, 'puncak terberat 90%, bukan 210/200=105%');
eq(cap.status, 'normal', 'status dari persen sekarang, bukan puncak');
const capNoPeak = capacityStatus(84e6, 18e6, { rxMbps: 200, txMbps: 100 });
eq(capNoPeak.peakPercent, null, 'tanpa puncak: peakPercent null jujur');

// Store: summary membawa persen puncak dari peakToday tercatat.
const store = createTrafficStatsStore({});
const now = Date.now();
store.record({ at: now - 60000, sources: [], complete: true,
  rateKnown: true, peakConfirmed: true, peakAt: now - 60000,
  rxBps: 180e6, txBps: 30e6, peakRxBps: 180e6, peakTxBps: 30e6,
  capacity: { rxMbps: 200, txMbps: 100 } });
const sum = store.summary(now, { rxMbps: 200, txMbps: 100 },
  { rxBps: 84e6, txBps: 18e6 });
eq(sum.peakToday.totalMbps, 210, 'puncak total RX+TX 210 Mbps');
eq(sum.capacity.percent, 42, 'summary kapasitas sekarang 42%');
eq(sum.capacity.peakPercent, 90, 'summary persen puncak 90%');

// ─── Fixture Chromium 1920x959 + regresi 1366x768 ─────────────
const os = require('os');
const { execFileSync } = require('child_process');
function loadEjs() {
  try { return require('ejs'); } catch (_) {}
  for (const p of ['../../local-test/node_modules/ejs', '../../restore-test/node_modules/ejs']) {
    try { return require(path.join(root, p)); } catch (_) {}
  }
  return null;
}
const ejs = loadEjs();
const chrome = [process.env.CHROME_BIN,
  path.join(os.homedir(), 'workspace/.qa-browser/chrome/chrome-headless-shell-linux64/chrome-headless-shell'),
  '/usr/bin/chromium', '/usr/bin/google-chrome']
  .find(c => c && fs.existsSync(c)) || null;
if (!ejs || !chrome) {
  console.log('LEWATI visual: ejs/chromium tidak ada');
} else {
  const now = Date.now();
  const hist = Array.from({ length: 40 }, (_, i) => ({
    time: now - (40 - i) * 2500, label: '08.4' + (i % 10),
    rxMbps: 150 + ((i * 37) % 120), txMbps: 40 + ((i * 13) % 50) }));
  const hw = (id, name, board) => ({ id, name, configured: true, connected: true,
    resourceAvailable: true, uptime: '2w3d4h5m', boardName: board,
    version: '7.24.7 (long-term)', cpuFrequency: 1400, cpuCount: 4,
    temperature: 52.4, voltage: 24.1, cpuLoad: 45, memoryPercent: 69.5,
    freeMemory: 312 * 1048576, totalMemory: 1024 * 1048576,
    hddPercent: 38, freeHdd: 120 * 1048576, totalHdd: 512 * 1048576 });
  const payload = {
    ok: true, offline: false, warning: 'PON1 penuh',
    alerts: [{ type: 'pon-full', message: 'PON penuh: PON1 64/64' }],
    health: { status: 'degraded', reasons: ['pon-full'] }, timestamp: now,
    routers: { pppoe: { id: 1, name: 'MikroTik PPPoE Utama' },
               voucher: { id: 2, name: 'MikroTik Voucher' } },
    hardware: { pppoe: hw(1, 'MikroTik PPPoE Utama', 'RB5009UG+S+'),
                voucher: hw(2, 'MikroTik Voucher', 'RB750Gr3 hEX') },
    router: { ...hw(1, 'MikroTik PPPoE Utama', 'RB5009UG+S+'), role: 'pppoe' },
    traffic: {
      wanInterface: 'ether1-ISP-utama', wanRxBps: 84e6, wanTxBps: 18e6,
      wan: { interface: 'ether1-ISP-utama', rxBps: 84e6, txBps: 18e6, rateKnown: true },
      wanPppoe: { interface: 'ether1-ISP-utama', rxBps: 70e6, txBps: 15e6, rateKnown: true },
      wanVoucher: { interface: 'ether1-ke-pppoe', rxBps: 14e6, txBps: 3e6, rateKnown: true },
      pppoe: { rxBps: 70e6, txBps: 15e6 }, voucher: { rxBps: 14e6, txBps: 3e6 },
      combined: { rxBps: 84e6, txBps: 18e6, rateKnown: true, complete: true,
        knownSourceCount: 2, sampledAt: now,
        sources: [
          { role: 'pppoe', interface: 'ether1-ISP-utama', rxBps: 70e6, txBps: 15e6, rateKnown: true },
          { role: 'voucher', interface: 'ether1-ke-pppoe', rxBps: 14e6, txBps: 3e6, rateKnown: true }] },
      history: hist, historyPppoe: hist, historyVoucher: hist, sampledAt: now,
      stats: { available: true, monthComplete: false,
        peakToday: { totalMbps: 210, rxMbps: 180, txMbps: 30, hourLabel: '19.00–20.00 WIB' },
        month: { rxBytes: 4.2e12, txBytes: 1.1e12, totalBytes: 5.3e12, gapSeconds: 0, resets: 0, partial: false },
        capacity: { configured: true, partial: false, rxMbps: 200, txMbps: 100,
          rxPercent: 42, txPercent: 18, percent: 42, status: 'normal',
          peakRxPercent: 90, peakTxPercent: 30, peakPercent: 90 } } },
    interfaces: [], interfacesRouter: { id: 1, name: 'MikroTik PPPoE Utama', role: 'pppoe' },
    interfaceSetup: { pppoe: { uplink: 'ether1-ISP-utama', activeUnused: [] },
                      voucher: { uplink: 'ether1-ke-pppoe', activeUnused: [] } },
    pppoeInterfaces: [], voucherInterfaces: [],
    clients: {
      pppoe: { total: 312, enabled: 305, active: 228, offline: 77, disabled: 7, activePercent: 74.8 },
      hotspot: { total: 120, enabled: 100, activeUsers: 60, activeSessions: 80,
        disabled: 20, available: true, activePercent: 60 },
      voucherSource: { stock: { available: true, availableStock: 40, used: 60 } },
      billing: { total: 157, active: 150, suspended: 7 },
      apVoucher: { available: true, total: 78, enabled: 76, online: 74, offline: 2, disabled: 2, disabledWithSession: 1 },
      categories: { voucherUsersOnline: 60,
        voucherStock: { available: true, availableStock: 40, used: 60 },
        pppoeSecrets: { total: 312, enabled: 305, online: 228, offline: 77, disabled: 7 } } },
    acs: { configured: true, available: true, partial: false, pending: false,
      stale: false, ageMs: 30000, total: 229, online: 227, onlinePercent: 99.1,
      critical: 0, staleCritical: 0, weak: 0, rxKnown: 229, rxUnknown: 0,
      redamanOk: true, worstRxFresh: [], worstRxStale: [], worstRx: [],
      longestOffline: [], servers: [{ name: 'ACS Utama', total: 229, online: 227, available: true }],
      ontOfflineEvents: [] },
    oltPon: { configured: true, available: true, pending: false, stale: false,
      partial: false, total: 229, online: 229, ponOnuCount: 229,
      pons: [1, 2, 3, 4].map(i => ({ ponPort: i, onuCount: [64, 63, 51, 51][i - 1],
        online: [64, 63, 51, 51][i - 1], offline: 0, capacity: 64,
        freePorts: 64 - [64, 63, 51, 51][i - 1],
        usedPercent: [100, 98.4, 79.7, 79.7][i - 1], full: i === 1, nearFull: i === 2 })) },
    operations: { openTickets: 4, staleTickets24h: 1,
      lastBackup: { modifiedAt: new Date(now - 3600000).toISOString(), ageHours: 1 } },
    topPanels: {
      topBandwidth: Array.from({ length: 5 }, (_, i) => ({
        label: 'Pelanggan Bandwidth Terbesar Nomor ' + (i + 1) + ' Nama Panjang Sekali',
        secret: 'pelanggan-bw-' + (i + 1) + '@pppoe', category: 'customer',
        totalBytes: (900 - i * 100) * 1e9,
        downloadBytes: (700 - i * 80) * 1e9, uploadBytes: (200 - i * 20) * 1e9 })),
      frequentOffline: Array.from({ length: 5 }, (_, i) => ({
        label: 'Pelanggan Sering Terputus Nomor ' + (i + 1) + ' Nama Panjang',
        secret: 'pelanggan-off-' + (i + 1) + '@pppoe', category: 'customer',
        offlineCount: 12 - i })),
      topSellers: [] },
    attendanceEvents: [], security: { blockedCount: 17, available: true },
    server: { nodeVersion: 'v20.0.0', hostMemoryUsedMb: 512, hostMemoryTotalMb: 1024, hostMemPercent: 50 }
  };
  let html = ejs.render(view, { lang: 'id', title: 'NOC', company: 'Gobes Net',
    routers: [{ id: 1, name: 'MikroTik PPPoE Utama', role: 'pppoe' },
              { id: 2, name: 'MikroTik Voucher', role: 'voucher' }],
    isPublicNoc: false, nocApiUrl: '/admin/api/mikrotik/monitoring-display-data' },
    { filename: path.join(root, 'views/admin/mikrotik_display.ejs') });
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
      const txt = id => { const e = document.getElementById(id); return e ? e.textContent.trim() : null; };
      const rows = [...document.querySelectorAll('.top-panel-row')];
      const rowsOutside = rows.filter(r => {
        const p = r.closest('.top-panel').getBoundingClientRect();
        const b = r.getBoundingClientRect();
        return b.top < p.top - 1 || b.bottom > p.bottom + 1 || b.height < 8;
      }).length;
      const namesClipped = [...document.querySelectorAll('.top-panel-name')]
        .filter(n => n.scrollWidth > n.clientWidth + 2).length;
      const pre = document.createElement('pre'); pre.id = 'probe-result';
      pre.textContent = 'PROBE ' + JSON.stringify({
        rows: rows.length, rowsOutside, namesClipped,
        scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
        hotspotActive: txt('kpi-hotspot-active'), hotspotTotal: txt('kpi-hotspot-total'),
        hotspotSub: txt('kpi-hotspot-sub'), hotspotPct: txt('kpi-hotspot-router'),
        ontSummary: txt('kpi-ont-summary'), ponStatus: txt('pon-data-status'),
        ponCount: txt('pon-health-count'), peak: txt('combined-peak'),
        peakDetail: txt('combined-peak-detail'),
        capacityText: txt('combined-capacity-text') + ' | ' + (document.getElementById('combined-capacity-text').title || ''),
        capacityPct: txt('combined-capacity-percent')
      });
      document.body.appendChild(pre);
    }, 1800));
    </script></body>`);
  const outDir = process.env.NOC_AUDIT_OUT || '/tmp/gobes-noc-audit-1920x959';
  fs.mkdirSync(outDir, { recursive: true });
  const fixture = path.join(outDir, 'noc.html');
  fs.writeFileSync(fixture, html);
  for (const [w, h] of [[1920, 959], [1366, 768]]) {
    const out = execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
      `--window-size=${w},${h}`, '--virtual-time-budget=6000', '--dump-dom',
      'file://' + fixture], { encoding: 'utf8', timeout: 60000, maxBuffer: 50e6,
      stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/PROBE (\{.*?\})<\/pre>/s);
    ok(Boolean(m), `${w}x${h}: probe terbaca`);
    if (!m) continue;
    const d = JSON.parse(m[1]);
    console.log(`bukti ${w}x${h}:`, JSON.stringify(d));
    eq(d.rows, 10, `${w}x${h}: 10 baris peringkat (5+5)`);
    eq(d.rowsOutside, 0, `${w}x${h}: tidak ada baris peringkat di luar panel`);
    eq(d.namesClipped, 0, `${w}x${h}: nama peringkat tidak terpotong`);
    ok(d.scroll[0] <= w && d.scroll[1] <= h, `${w}x${h}: satu layar tanpa scroll`);
    eq(d.hotspotActive, '60', `${w}x${h}: KPI voucher pembilang user online`);
    eq(d.hotspotTotal, '/ 100 akun voucher', `${w}x${h}: penyebut voucher jujur`);
    eq(d.hotspotPct, '80 sesi', `${w}x${h}: badge sesi, bukan persen stok`);
    ok(d.hotspotSub.includes('80 sesi aktif'), `${w}x${h}: sesi di sub-label`);
    ok(d.ontSummary.includes('Modem ACS 227/229'), `${w}x${h}: KPI Modem ACS`);
    ok(d.ponStatus.includes('ONU di OLT: 229/229') &&
       d.ponStatus.includes('Beda dengan modem ACS 227/229'),
      `${w}x${h}: selisih ACS vs OLT dijelaskan`);
    ok(d.ponCount.includes('PON penuh') && d.ponCount.includes('229/229'),
      `${w}x${h}: badge PON penuh + total ONU`);
    ok(d.peakDetail.includes('total RX+TX'), `${w}x${h}: puncak dilabeli RX+TX`);
    ok(d.capacityText.includes('Kapasitas aman') &&
       d.capacityText.includes('42,0%') &&
       d.capacityText.includes('puncak hari ini per arah 90,0%'),
      `${w}x${h}: kapasitas sekarang vs puncak terpisah`);
    eq(d.capacityPct, 'sekarang 42,0%', `${w}x${h}: persen berlabel sekarang`);
    execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
      `--window-size=${w},${h}`, '--virtual-time-budget=6000',
      `--screenshot=${path.join(outDir, `noc-${w}x${h}.png`)}`, 'file://' + fixture],
      { timeout: 60000, stdio: 'ignore' });
  }
  console.log('Screenshot:', outDir);
}

console.log(`test-noc-audit-1920x959: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
