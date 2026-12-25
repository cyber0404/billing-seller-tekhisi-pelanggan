// Audit 20261223: NOC 1366x543 + full screen 1920x1080 + 1366x768.
// Fixture Chromium data realistis: clipped [] di 543 & 1080,
// KPI suhu satu baris, speedometer utuh, PON meta utuh,
// ringkasan 11 utuh, Chat AI tidak menimpa ticker,
// ikon Layar Penuh sinkron fullscreenchange (Esc).
const fs = require('fs');
const path = require('path');
const view = fs.readFileSync(path.join(__dirname, '..', 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
ok(view.includes('AUDIT 20261223 NOC 1366x543 + FULL SCREEN'), 'blok audit ada');
ok(view.includes('.center-section { grid-template-rows: 104px 158px minmax(0, 1fr); }'), 'grafik 104 speedometer 158');
ok(view.includes('#kpi-temp-val, #kpi-volt-val { font-size: 11px !important;'), 'KPI suhu satu baris');
ok(view.includes('@media (min-height: 900px) and (min-width: 981px)'), 'full screen layar tinggi');
ok(view.includes('@media (min-height: 621px) and (max-height: 899px) and (min-width: 981px)'), 'layar menengah 768');
ok(view.includes("['fullscreenchange','webkitfullscreenchange'].forEach(ev => document.addEventListener(ev, () => {") &&
   view.includes('syncFullscreenButton();'), 'fullscreen sinkron Esc');
ok(view.includes("text.textContent = active ? 'Keluar Layar Penuh' : 'Layar Penuh'"), 'label layar penuh konsisten');
for (const label of ['Pelanggan Tagihan Aktif','Terisolir','AP Voucher','Pengguna Voucher Terhubung','Stok Voucher','RX Terlemah','Modem Terputus Terlama','Tiket Terbuka','Cadangan Terakhir','Akun PPPoE (pelanggan+AP)','Blokir Serangan Login','Kesehatan PON / OLT','5 Bandwidth PPPoE Terbanyak Hari Ini','5 PPPoE Sering Terputus Hari Ini','Speedometer','Chat AI']) {
  ok(view.includes(label), 'isi tetap: ' + label);
}
// ─── Audit 20261223 lanjutan: ticker sinkron + teks MikroTik utuh ──
// (1) Ticker tidak sinkron kapasitas lama: SSE 1 detik hanya
// menggerakkan speedometer/KPI, kartu kapasitas + ticker hanya
// diisi poll penuh 2,5 detik (jarum 192 Mbps, ticker/kartu masih
// 84%/168 Mbps), dan poll lama sesudah SSE menimpanya mundur.
// Sekarang sampel SSE membawa capacity dari combined siklus yang
// sama (nocService), klien menyimpan liveTrafficSnapshot, dan
// kartu + ticker (token __LIVE_*__) dicat dari snapshot itu;
// poll yang sampelnya lebih tua tidak menimpa mundur.
// (2) Teks terpotong kartu MikroTik: 543 uptime/nama/pill/detail
// gauge/label penyimpanan/Node.js disembunyikan, 768 nama+uptime
// ellipsis. Sekarang membungkus utuh di 543/768/1080/959.
// Fixture/statis saja: tanpa pembayaran/WA/generate/hapus/isolir/
// MikroTik/setting live, tanpa upload GitHub/manifest.
const root = path.resolve(__dirname, '..');
const svc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
ok(svc.includes('const liveTrafficStats = combined') &&
   svc.includes('capacity: liveTrafficStats ? liveTrafficStats.capacity || null : null'),
  'SSE membawa capacity dari combined siklus yang sama');
ok(view.includes('function syncLiveCapacityTicker(combined, capacity, at)'),
  'snapshot live satu pintu kartu+ticker');
ok(view.includes("tickerItems.push('__LIVE_CAPACITY__')") &&
   view.includes("tickerItems.push('__LIVE_TRAFFIC__')") &&
   view.includes('function paintTickerLive()'),
  'item kapasitas/RX-TX ticker token live');
ok(view.includes('const liveSnapshotNewer = Boolean(liveTrafficSnapshot &&'),
  'poll lama tidak menimpa snapshot SSE lebih baru');
ok(view.includes('sample.capacity || null'), 'klien membaca capacity SSE');
ok(view.includes('AUDIT 20261223 TICKER SINKRON + TEKS MIKROTIK UTUH'),
  'blok CSS teks utuh ada');
const finalCss = view.slice(view.indexOf('AUDIT 20261223 TICKER SINKRON'));
ok(finalCss.includes('.hardware-head-badges .badge-pill:last-child { display: block; }'),
  'badge uptime tampil lagi di 543');
ok(finalCss.includes('.hardware-name { display: block; font-size: 9.5px; }'),
  'nama router tampil lagi di 543');
ok(!/\.hardware-(role|name)[^{]*\{[^}]*text-overflow: ellipsis/.test(finalCss),
  'peran/nama MikroTik tanpa ellipsis di blok final');

// Fixture Chromium: poll awal kapasitas 84% (168/42 Mbps), lalu
// SSE lebih baru 96% (192/96), lalu SSE lama 10% (20 Mbps) dan
// poll ulang payload lama (interval 2,5 dtk) — ticker, kartu
// kapasitas, dan KPI wajib tetap 96%/192 di semua ukuran, teks
// kartu MikroTik utuh (uptime 12mgg, papan, RouterOS, frekuensi,
// suhu, voltase), tidak ada teks daun terpotong/tersembunyi.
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
  const hw = (id, name, board, uptime) => ({ id, name, configured: true,
    connected: true, resourceAvailable: true, uptime, boardName: board,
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
    hardware: { pppoe: hw(1, 'MikroTik PPPoE Utama', 'RB5009UG+S+IN', '12w6d23h59m'),
                voucher: hw(2, 'MikroTik Voucher', 'RB750Gr3 hEX', '8w1d2h3m') },
    router: { ...hw(1, 'MikroTik PPPoE Utama', 'RB5009UG+S+IN', '12w6d23h59m'), role: 'pppoe' },
    traffic: {
      wanInterface: 'ether1-ISP-utama', wanRxBps: 168e6, wanTxBps: 42e6,
      wan: { interface: 'ether1-ISP-utama', rxBps: 168e6, txBps: 42e6, rateKnown: true },
      wanPppoe: { interface: 'ether1-ISP-utama', rxBps: 140e6, txBps: 35e6, rateKnown: true },
      wanVoucher: { interface: 'ether1-ke-pppoe', rxBps: 28e6, txBps: 7e6, rateKnown: true },
      pppoe: { rxBps: 140e6, txBps: 35e6 }, voucher: { rxBps: 28e6, txBps: 7e6 },
      combined: { rxBps: 168e6, txBps: 42e6, rateKnown: true, complete: true,
        knownSourceCount: 2, sampledAt: now,
        sources: [
          { role: 'pppoe', interface: 'ether1-ISP-utama', rxBps: 140e6, txBps: 35e6, rateKnown: true },
          { role: 'voucher', interface: 'ether1-ke-pppoe', rxBps: 28e6, txBps: 7e6, rateKnown: true }] },
      history: hist, historyPppoe: hist, historyVoucher: hist, sampledAt: now,
      stats: { available: true, monthComplete: false,
        peakToday: { totalMbps: 210, rxMbps: 180, txMbps: 30, hourLabel: '19.00–20.00 WIB' },
        month: { rxBytes: 4.2e12, txBytes: 1.1e12, totalBytes: 5.3e12, gapSeconds: 0, resets: 0, partial: false },
        capacity: { configured: true, partial: false, rxMbps: 200, txMbps: 100,
          rxPercent: 84, txPercent: 42, percent: 84, status: 'warning',
          heavierDirection: 'rx', peakRxPercent: 90, peakTxPercent: 30, peakPercent: 90 } } },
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
        secret: 'pppoe-user-' + (i + 1), totalBytes: (900 - i * 100) * 1e9,
        downloadBytes: (700 - i * 80) * 1e9, uploadBytes: (200 - i * 20) * 1e9 })),
      frequentOffline: Array.from({ length: 5 }, (_, i) => ({
        label: 'Pelanggan Sering Terputus Nomor ' + (i + 1) + ' Nama Panjang',
        secret: 'pppoe-user-' + (i + 1), offlineCount: 12 - i })),
      topSellers: [] },
    attendanceEvents: [], security: { blockedCount: 17, available: true },
    server: { nodeVersion: 'v20.0.0', hostMemoryUsedMb: 512, hostMemoryTotalMb: 1024, hostMemPercent: 50 }
  };
  const sseNew = {
    timestamp: now + 5000,
    combined: { rxBps: 192e6, txBps: 96e6, rateKnown: true, complete: true,
      knownSourceCount: 2, sampledAt: now + 5000,
      sources: [
        { role: 'pppoe', interface: 'ether1-ISP-utama', rxBps: 160e6, txBps: 80e6, rateKnown: true },
        { role: 'voucher', interface: 'ether1-ke-pppoe', rxBps: 32e6, txBps: 16e6, rateKnown: true }] },
    wanPppoe: { interface: 'ether1-ISP-utama', rxBps: 160e6, txBps: 80e6, rateKnown: true },
    wanVoucher: { interface: 'ether1-ke-pppoe', rxBps: 32e6, txBps: 16e6, rateKnown: true },
    capacity: { configured: true, partial: false, rxMbps: 200, txMbps: 100,
      rxPercent: 96, txPercent: 96, percent: 96, status: 'critical',
      heavierDirection: 'rx', peakRxPercent: 96, peakTxPercent: 96, peakPercent: 96 }
  };
  const sseOld = {
    timestamp: now - 10000,
    combined: { rxBps: 20e6, txBps: 10e6, rateKnown: true, complete: true,
      knownSourceCount: 2, sampledAt: now - 10000,
      sources: [
        { role: 'pppoe', interface: 'ether1-ISP-utama', rxBps: 16e6, txBps: 8e6, rateKnown: true },
        { role: 'voucher', interface: 'ether1-ke-pppoe', rxBps: 4e6, txBps: 2e6, rateKnown: true }] },
    wanPppoe: { interface: 'ether1-ISP-utama', rxBps: 16e6, txBps: 8e6, rateKnown: true },
    wanVoucher: { interface: 'ether1-ke-pppoe', rxBps: 4e6, txBps: 2e6, rateKnown: true },
    capacity: { configured: true, partial: false, rxMbps: 200, txMbps: 100,
      rxPercent: 10, txPercent: 10, percent: 10, status: 'normal',
      heavierDirection: 'rx', peakRxPercent: 90, peakTxPercent: 30, peakPercent: 90 }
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
      window.__sseNew = ${JSON.stringify(sseNew)};
      window.__sseOld = ${JSON.stringify(sseOld)};
      window.fetch = async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(window.__payload)) });
      window.EventSource = class { constructor() { window.__es = this; } close() {} };
    </script></head>`)
    .replace('</body>', `<script>
    window.addEventListener('load', () => {
      const send = s => { if (window.__es && window.__es.onmessage) window.__es.onmessage({ data: JSON.stringify(s) }); };
      setTimeout(() => send(window.__sseNew), 1200);
      setTimeout(() => send(window.__sseOld), 2000);
      setTimeout(() => {
        const txt = id => { const e = document.getElementById(id); return e ? e.textContent.trim() : null; };
        const vis = id => { const e = document.getElementById(id);
          if (!e) return false; const r = e.getBoundingClientRect();
          return getComputedStyle(e).display !== 'none' && r.width > 0 && r.height > 0; };
        const clipped = [];
        document.querySelectorAll('body *').forEach(el => {
          if (el.children.length) return;
          const t = (el.textContent || '').trim(); if (!t) return;
          if (el.closest('.noc-ticker-bar, .noc-chat-panel, .noc-chat-fab, canvas, select, #loading-overlay, .ai-voice-hud')) return;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return;
          const r = el.getBoundingClientRect(); if (!r.width || !r.height) return;
          if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2) {
            clipped.push((el.id || el.className) + ':' + t.slice(0, 50) +
              ' ' + el.scrollWidth + 'x' + el.scrollHeight + '>' + el.clientWidth + 'x' + el.clientHeight);
          }
        });
        const hiddenHw = [];
        document.querySelectorAll('.hardware-column *').forEach(el => {
          const t = (el.textContent || '').trim(); if (!t || el.children.length) return;
          if (getComputedStyle(el).display === 'none') hiddenHw.push((el.id || el.className) + ':' + t.slice(0, 40));
        });
        const panels = [...document.querySelectorAll('.hardware-panel')]
          .map(p => [p.scrollHeight, p.clientHeight]);
        const boxes = ['combined-traffic-box'].map(id => {
          const e = document.getElementById(id); return [e.scrollHeight, e.clientHeight]; });
        const topPanels = [...document.querySelectorAll('.top-panel')]
          .map(p => [p.scrollHeight, p.clientHeight]);
        const pre = document.createElement('pre'); pre.id = 'probe-result';
        pre.textContent = 'PROBE ' + JSON.stringify({
          kpiRx: txt('kpi-rx-val'), capPct: txt('combined-capacity-percent'),
          capText: txt('combined-capacity-text'), ticker: txt('noc-ticker-msg'),
          uptimeP: txt('hw-pppoe-uptime'), uptimeV: txt('hw-voucher-uptime'),
          board: txt('hw-pppoe-board'), version: txt('hw-pppoe-version'),
          freq: txt('hw-pppoe-freq'), temp: txt('hw-pppoe-temp'),
          volt: txt('hw-pppoe-voltage'),
          visUptime: vis('hw-pppoe-uptime') && vis('hw-voucher-uptime'),
          visName: vis('hw-pppoe-name'), visBoard: vis('hw-pppoe-board'),
          visVersion: vis('hw-pppoe-version'), visFreq: vis('hw-pppoe-freq'),
          scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
          panels, boxes, topPanels, clipped, hiddenHw });
        document.body.appendChild(pre);
      }, 3400);
    });
    </script></body>`);
  // NOC_AUDIT_OUT bisa diarahkan ke workspace bila /tmp penuh.
  const outDir = process.env.NOC_AUDIT_OUT || '/tmp/gobes-noc-audit-20261223';
  fs.mkdirSync(outDir, { recursive: true });
  const fixture = path.join(outDir, 'noc.html');
  fs.writeFileSync(fixture, html);
  for (const [w, h] of [[1366, 543], [1366, 768], [1920, 1080], [1920, 959]]) {
    const out = execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
      `--window-size=${w},${h}`, '--virtual-time-budget=8000', '--dump-dom',
      'file://' + fixture], { encoding: 'utf8', timeout: 60000,
      maxBuffer: 50e6, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/PROBE (\{.*?\})<\/pre>/s);
    ok(Boolean(m), `${w}x${h}: probe terbaca`);
    if (!m) continue;
    const d = JSON.parse(m[1]);
    console.log(`bukti ${w}x${h}: kpiRx=${d.kpiRx} cap=${d.capPct} ` +
      `panels=${JSON.stringify(d.panels)} clipped=${d.clipped.length} hiddenHw=${d.hiddenHw.length}`);
    ok(d.kpiRx === '192,00', `${w}x${h}: KPI/speedometer siklus SSE baru`);
    ok(d.capPct === 'sekarang 96,0%', `${w}x${h}: kartu kapasitas siklus sama 96%`);
    ok(d.capText.includes('KRITIS') && d.capText.includes('96,0%'),
      `${w}x${h}: teks kapasitas 96%`);
    ok(d.ticker.includes('KAPASITAS GABUNGAN 96,0%'),
      `${w}x${h}: ticker kapasitas 96% siklus sama`);
    ok(d.ticker.includes('RX/TX GABUNGAN 2 MIKROTIK: ↓ 192,00 Mbps / ↑ 96,00 Mbps'),
      `${w}x${h}: ticker RX/TX 192/96 siklus sama`);
    ok(!d.ticker.includes('84,0%') && !d.ticker.includes('168,00') &&
       !d.ticker.includes('10,0%'),
      `${w}x${h}: ticker tanpa angka lama poll/SSE tua`);
    ok(d.uptimeP === 'Aktif: 12mgg 6hr 23j 59mnt' && d.visUptime,
      `${w}x${h}: uptime utuh tampil`);
    ok(d.visName && d.visBoard && d.visVersion && d.visFreq,
      `${w}x${h}: nama/papan/RouterOS/frekuensi tampil`);
    ok(d.board === 'RB5009UG+S+IN' && d.version === '7.24.7 (long-term)' &&
       d.freq === '1400 MHz' && d.temp.includes('52,4') && d.volt.includes('24,1'),
      `${w}x${h}: vitals MikroTik utuh`);
    ok(d.clipped.length === 0,
      `${w}x${h}: tidak ada teks terpotong ${JSON.stringify(d.clipped.slice(0, 5))}`);
    ok(d.hiddenHw.length === 0,
      `${w}x${h}: tidak ada isi kartu MikroTik tersembunyi ${JSON.stringify(d.hiddenHw.slice(0, 5))}`);
    ok(d.panels.every(([sh, ch]) => sh <= ch + 2),
      `${w}x${h}: panel MikroTik muat utuh ${JSON.stringify(d.panels)}`);
    ok(d.boxes.every(([sh, ch]) => sh <= ch + 2) &&
       d.topPanels.every(([sh, ch]) => sh <= ch + 2),
      `${w}x${h}: kotak speedometer/Ringkasan muat ${JSON.stringify(d.boxes)}/${JSON.stringify(d.topPanels)}`);
    ok(d.scroll[0] <= w && d.scroll[1] <= h, `${w}x${h}: satu layar tanpa scroll`);
    execFileSync(chrome, ['--headless', '--disable-gpu', '--no-sandbox',
      `--window-size=${w},${h}`, '--virtual-time-budget=8000',
      `--screenshot=${path.join(outDir, `noc-${w}x${h}.png`)}`, 'file://' + fixture],
      { timeout: 60000, stdio: 'ignore' });
  }
  console.log('Screenshot:', outDir);
}

console.log(`test-noc-audit-20261223: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
