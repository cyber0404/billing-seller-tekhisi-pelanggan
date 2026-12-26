'use strict';
/* Audit portal pelanggan 26 Des 2026 — HANYA tampilan.
   Temuan: topup overflow HP bila riwayat ada; nav bawah Nama WiFi
   modal kosong (global customer tidak ada) + hash dari halaman
   publik membuka modal/akordeon tiket sesudah tiba di dashboard;
   register Pilih di Peta mati bila koordinat kantor kosong
   (pickerMarker null); chat tiket header terjepit tema + bubble
   meregang; dashboard tabel tiket HP scroll 2x, Poll ONU gagal
   diam, SSID kosong '-', notif jatuh tempo keras Tgl 2, PDF HP
   tidak konsisten desktop, target sentuh Isi saldo; cek tagihan
   publik Invalid Date + nominal null jadi Rp0.
   Pembayaran/route/service/APK tidak disentuh tes ini.
   Fixture render memakai data uji fiktif (bukan data pelanggan).
   CDN tidak diandalkan fixture lokal: tautan/skrip eksternal
   dilepas dan diganti stub Bootstrap subset (kelas layout +
   Modal/Collapse) agar tes jalan offline; CSS/JS lokal repo
   (/css/style.css, gobes-error-text) tetap dipakai apa adanya. */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

const topup = read('views/customer/topup.ejs');
const nav = read('views/partials/customer_bottom_nav.ejs');
const register = read('views/register.ejs');
const chat = read('views/customer/ticket_chat.ejs');
const dash = read('views/dashboard.ejs');
const pub = read('views/public_check_billing.ejs');

/* 1) Topup overflow HP */
ok(topup.includes('grid-template-columns:minmax(0,1fr)') &&
   topup.includes('.topup-grid>*{min-width:0;max-width:100%}'),
  'topup grid minmax(0,1fr) + anak grid min-width:0');
ok(topup.includes('.table-responsive{overflow-x:auto;max-width:100%;min-width:0;') &&
   topup.includes('.history-card{') && topup.includes('overflow:hidden}'),
  'topup tabel riwayat scroll di dalam kartu, bukan halaman');
ok(topup.includes('.payment-radio{position:absolute;left:0;top:0;width:1px;height:1px;'),
  'topup radio metode tersembunyi tidak ikut width:100% mendorong overflow');

/* 2) Nav bawah SSID dari DOM + hash publik */
ok(!nav.includes("typeof customer !== 'undefined'"),
  'nav bawah tidak lagi membaca global customer yang tidak ada');
ok(nav.includes("document.querySelector('[data-dash-action=\"' + action + '\"]')") &&
   nav.includes('el.dataset.ssid') && nav.includes('el.dataset.deviceId'),
  'nav bawah ambil SSID/device dari DOM kartu aksi dashboard');
ok(nav.includes("'/customer/dashboard#edit-ssid'") &&
   nav.includes("'/customer/dashboard#edit-password'") &&
   nav.includes("'/customer/dashboard#ticket-create'"),
  'nav dari halaman publik menuju dashboard dengan hash aksi');
ok(nav.includes("case '#ticket-section': openAccordionNav('collapseTicket', 'ticket-section')") &&
   nav.includes("case '#ticket-create': showTicketModalNav()") &&
   nav.includes('openDashboardHashAction(); });'),
  'hash sesudah tiba di dashboard membuka modal/akordeon tiket');

/* 3) Register pickerMarker null */
ok(!/pickerMarker\.on\('dragend'/.test(register.split('ensurePickerMarker')[0].split('openPicker')[1] || '') &&
   register.includes('const ensurePickerMarker = (latlng) => {') &&
   register.includes("pickerMap.on('click', (e) => {"),
  'register handler klik peta terpasang walau marker awal null');
ok(register.includes('pickerMarker = null;') &&
   register.includes('Klik titik lokasi rumah Anda pada peta'),
  'register koordinat kantor kosong: petunjuk klik peta tampil');

/* 4) Chat tiket header + bubble */
ok(chat.includes('header .head-text{flex:1 1 220px;min-width:0}') &&
   chat.includes('header .head-text{order:3;flex:1 1 100%}') &&
   chat.includes('class="head-text"'),
  'chat tiket judul baris sendiri di HP, tidak terjepit tombol tema');
ok(chat.includes('.msg{width:fit-content;max-width:min(85%,560px);'),
  'chat tiket bubble selebar isi, tidak meregang');

/* 5) Dashboard */
ok(dash.includes('ticket-table-wrap') && dash.includes('.ticket-table tr{') &&
   dash.includes('flex-direction:column') &&
   dash.includes('.ticket-table-wrap{overflow:visible!important}'),
  'dashboard tabel tiket HP jadi kartu, tanpa scroll mendatar');
ok(dash.includes("data.ok !== true") &&
   dash.includes('Gagal tidak diam dan tidak reload membabi buta') &&
   (dash.match(/location\.reload\(\)/g) || []).length >= 1 &&
   !dash.includes("} catch (e) {\n            location.reload();"),
  'dashboard Poll ONU gagal: pesan jujur, reload hanya sesudah ok');
ok(dash.includes("'Nama WiFi belum terbaca'") && !dash.includes("customer.ssid || '-'"),
  'dashboard SSID kosong tampil belum terbaca, bukan -');
ok(!dash.includes("time: 'Jatuh Tempo Tgl 2'") &&
   dash.includes('profile.isolate_day') && dash.includes("'Jatuh Tempo Tgl ' + d") &&
   dash.includes("'Jatuh tempo belum terbaca'"),
  'dashboard notif jatuh tempo memakai isolate_day pelanggan');
ok((dash.match(/invoice-pdf-link/g) || []).length >= 7 &&
   !dash.includes('Unduh Tagihan PDF</span>') &&
   (dash.match(/title="Unduh Tagihan PDF"/g) || []).length >= 6,
  'dashboard PDF HP konsisten desktop (semua cabang, label+title sama)');
ok(dash.includes('.topup-touch-link{display:inline-flex;align-items:center;min-height:44px;') &&
   (dash.match(/class="topup-touch-link"/g) || []).length === 2,
  'dashboard Isi saldo target sentuh >=44px desktop+HP');

/* 6) Cek tagihan publik */
ok(pub.includes('_formatTanggalWib(inv.paid_at)') &&
   pub.includes("return 'tanggal belum terbaca'") &&
   pub.includes("timeZone: 'Asia/Jakarta'") &&
   !pub.includes('new Date(inv.paid_at).toLocaleString'),
  'publik tanggal lunas WIB / tanggal belum terbaca, bukan Invalid Date');
ok(pub.includes('_amtLabel(inv.amount)') &&
   pub.includes("'nominal belum terbaca'") &&
   !pub.includes('Number(inv.amount || 0).toLocaleString'),
  'publik nominal null tampil nominal belum terbaca, bukan Rp0');

/* ── Fixture render + browser ─────────────────────────────── */
function loadEjs() {
  try { return require('ejs'); } catch (_) { /* lanjut */ }
  const sibling = path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs');
  try { return require(sibling); } catch (_) { return null; }
}
function findFirefox() {
  const candidates = [];
  if (process.env.FIREFOX_BIN) candidates.push(process.env.FIREFOX_BIN);
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    for (const d of fs.readdirSync(cache).filter((x) => x.startsWith('firefox-')).sort().reverse()) {
      candidates.push(path.join(cache, d, 'firefox', 'firefox'));
    }
  } catch (_) { /* tidak ada cache */ }
  candidates.push('/usr/bin/firefox', '/usr/bin/firefox-esr');
  return candidates.find((c) => { try { return fs.existsSync(c); } catch (_) { return false; } }) || null;
}

/* Stub Bootstrap subset khusus fixture offline (bukan kode kirim). */
function bootstrapStub() {
  let spacing = '';
  for (const [cls, prop] of [['m', 'margin'], ['mt', 'margin-top'], ['mb', 'margin-bottom'],
    ['ms', 'margin-left'], ['me', 'margin-right'], ['p', 'padding'],
    ['pt', 'padding-top'], ['pb', 'padding-bottom'], ['ps', 'padding-left'], ['pe', 'padding-right']]) {
    [0, 4, 8, 16, 24, 48].forEach((v, i) => { spacing += `.${cls}-${i}{${prop}:${v}px!important}`; });
  }
  spacing += '.mx-auto{margin-left:auto!important;margin-right:auto!important}' +
    '.px-2{padding-left:8px!important;padding-right:8px!important}' +
    '.px-3{padding-left:16px!important;padding-right:16px!important}' +
    '.px-4{padding-left:24px!important;padding-right:24px!important}' +
    '.py-2{padding-top:8px!important;padding-bottom:8px!important}' +
    '.py-4{padding-top:24px!important;padding-bottom:24px!important}';
  const css = `*{box-sizing:border-box}img{max-width:100%}
    .container{width:100%;margin-left:auto;margin-right:auto;padding-left:12px;padding-right:12px}
    @media(min-width:768px){.container{max-width:720px}}
    @media(min-width:992px){.container{max-width:960px}}
    @media(min-width:1200px){.container{max-width:1140px}}
    .row{display:flex;flex-wrap:wrap}.col-6{width:50%}.col-12,.col-lg-6{width:100%}
    @media(min-width:768px){.col-md-4{width:33.333%}.col-md-8{width:66.666%}}
    @media(min-width:992px){.col-lg-6{width:50%}}
    .d-none{display:none!important}.d-block{display:block}.d-flex{display:flex}
    .d-inline{display:inline}.d-inline-block{display:inline-block}
    .d-inline-flex{display:inline-flex}.d-grid{display:grid}
    @media(min-width:768px){.d-md-block{display:block!important}.d-md-none{display:none!important}
      .d-md-inline-flex{display:inline-flex!important}.d-md-flex{display:flex!important}}
    @media(min-width:576px){.d-sm-inline-flex{display:inline-flex!important}}
    .flex-column{flex-direction:column}.flex-wrap{flex-wrap:wrap}.flex-fill{flex:1 1 auto}
    .flex-grow-1{flex-grow:1}.align-items-center{align-items:center}
    .align-items-start{align-items:flex-start}.justify-content-between{justify-content:space-between}
    .justify-content-center{justify-content:center}.justify-content-end{justify-content:flex-end}
    .gap-1{gap:4px}.gap-2{gap:8px}.gap-3{gap:16px}.w-100{width:100%!important}
    .btn{display:inline-block;text-align:center}.badge{display:inline-block}
    .table{width:100%}.table-responsive{overflow-x:auto}
    .form-control,.form-select{display:block;width:100%}
    .modal{display:none}.modal.show{display:block;position:fixed;inset:0;overflow:auto;z-index:1055;background:rgba(0,0,0,.5)}
    .modal-dialog{margin:12px}.modal-content{width:100%}
    @media(min-width:576px){.modal-dialog{max-width:500px;margin:24px auto}.modal-lg{max-width:800px}}
    .accordion-collapse{display:none}.accordion-collapse.show{display:block}
    .visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden}
    .text-end{text-align:right}.text-center{text-align:center}.fw-bold{font-weight:700}
    ${spacing}`;
  const js = `window.bootstrap={
    Modal:class{constructor(el){this.el=el;el._bsModal=this}
      static getInstance(el){return el._bsModal||null}
      show(){this.el.classList.add('show');this.el.style.display='block';this.el.removeAttribute('aria-hidden')}
      hide(){this.el.classList.remove('show');this.el.style.display='none'}},
    Collapse:class{constructor(el){this.el=el;el._bsCollapse=this}
      static getOrCreateInstance(el){return el._bsCollapse||new window.bootstrap.Collapse(el)}
      show(){this.el.classList.add('show')} hide(){this.el.classList.remove('show')}}};
    document.addEventListener('click',function(e){
      var t=e.target.closest('[data-bs-toggle="collapse"]');if(!t)return;
      var el=document.querySelector(t.getAttribute('data-bs-target'));if(!el)return;
      var open=el.classList.toggle('show');t.classList.toggle('collapsed',!open);
      t.setAttribute('aria-expanded',String(open));});`;
  return `<style id="fixture-bootstrap-stub">${css}</style><script>${js}<\/script>`;
}
function fixtureHtml(html) {
  return html
    .replace(/<link[^>]+href="https?:\/\/[^"]*"[^>]*>/g, '')
    .replace(/<script[^>]+src="https?:\/\/[^"]*"[^>]*><\/script>/g, '')
    .replace('</head>', bootstrapStub() + '</head>');
}

async function renderFixtures(ejs, dir) {
  const settings = { company_header: 'Gobes Net', office_lat: '', office_lng: '',
    qris_static_qr_url: '', qris_static_payload: '' };
  const write = async (name, file, locals) => {
    const html = await ejs.renderFile(path.join(root, file), locals) /* sinkron seperti Express: include bukan Promise */;
    fs.writeFileSync(path.join(dir, name + '.html'), fixtureHtml(html));
    return html;
  };
  await write('topup', 'views/customer/topup.ejs', { settings, error: null, info: null,
    customer: { balance: 50000 },
    paymentChannels: [{ code: 'QRIS', name: 'QRIS', group: 'QRIS', total_fee: { percent: 0.7, flat: 0 } }],
    history: [
      { created_at: '2026-12-20 10:15:00', amount: 100000, payment_gateway: 'gerbang-nama-sangat-panjang', status: 'pending', payment_link: '#bayar' },
      { created_at: '2026-12-19 09:00:00', amount: 50000, payment_gateway: 'qris', status: 'paid', payment_link: null },
      { created_at: 'rusak', amount: null, payment_gateway: '', status: 'aneh', payment_link: null }] });

  const dashLocals = { lang: 'id', t: (k, d) => d,
    settings: { ...settings, qris_static_payload: 'payload-uji' },
    customer: { id: 'dev-uji', tags: ['dev-uji'], ssid: 'WiFi-Uji-123', model: 'ONT Uji',
      status: 'Online', rxPower: -21.5, pppoeUsername: 'pppoe-uji', totalAssociations: 3,
      syncInProgress: false, phone: 'uji' },
    profile: { name: 'Pelanggan Uji', status: 'active', birth_date: '1990-01-01',
      isolate_day: 17, genieacs_tag: 'TAG-UJI', pppoe_username: 'pppoe-uji' },
    invoices: [
      { id: 11, period_month: 12, period_year: 2026, amount: 150000, package_name: 'Paket Uji', status: 'unpaid' },
      { id: 12, period_month: 2, period_year: 2027, amount: 150000, package_name: 'Paket Uji', status: 'unpaid' },
      { id: 10, period_month: 11, period_year: 2026, amount: 150000, package_name: 'Paket Uji', status: 'paid' }],
    tickets: [
      { id: 7, subject: 'Internet lambat sejak kemarin sore, lampu modem berkedip terus',
        technician_name: 'Teknisi Uji', created_at: '2026-12-20 10:00:00', status: 'in_progress', eta: null },
      { id: 8, subject: 'Sudah diperbaiki', technician_name: 'Teknisi Uji',
        created_at: '2026-12-18 08:00:00', status: 'resolved', eta: null, rating_stars: null }],
    paymentChannels: [], connectedUsers: [{ hostname: 'HP-Uji', ip: '192.168.1.2', mac: 'AA:BB:CC:DD:EE:FF' }],
    customerBalance: 10000, isLoggedIn: true, showPPOB: true, notif: null, qrisPayable: null,
    trafficMaxDownMbps: 20, trafficMaxUpMbps: 10, trafficScaleDownKnown: true, trafficScaleUpKnown: true };
  const dashHtml = await write('dashboard', 'views/dashboard.ejs', dashLocals);
  ok(dashHtml.includes('Jatuh Tempo Tgl 17'), 'render dashboard notif jatuh tempo tgl 17 (isolate_day uji)');
  const dashKosong = await ejs.renderFile(path.join(root, 'views/dashboard.ejs'),
    { ...dashLocals, customer: { ...dashLocals.customer, ssid: '-' },
      profile: { ...dashLocals.profile, isolate_day: null } });
  ok(dashKosong.includes('Nama WiFi belum terbaca') &&
     dashKosong.includes('Jatuh tempo belum terbaca') &&
     !dashKosong.includes('Jatuh Tempo Tgl 2'),
    'render dashboard SSID/isolate_day kosong jujur belum terbaca');

  await write('register', 'views/register.ejs', { settings, error: null, success: null,
    form: {}, selectedPackageId: '',
    packages: [{ id: 1, name: 'Paket Uji', price: 150000, speed_down: 20000 }] });
  await write('ticket-chat', 'views/customer/ticket_chat.ejs', { msg: null,
    ticket: { id: 7, subject: 'Internet lambat sejak kemarin sore',
      technicianName: 'Teknisi Uji', status: 'in_progress', canChat: true },
    messages: [
      { senderRole: 'customer', senderName: 'Anda', message: 'Halo', createdAt: '20 Des 2026 10.00 WIB' },
      { senderRole: 'tech', senderName: 'Teknisi Uji',
        message: 'Baik, kami cek dari sisi jaringan dulu ya. '.repeat(4), createdAt: '20 Des 2026 10.05 WIB' }] });
  const pubHtml = await write('public-check', 'views/public_check_billing.ejs',
    { lang: 'id', settings, error: null, info: null,
      customer: { name: 'Pelanggan Uji', phone_masked: 'WA tersamar', package_name: 'Paket Uji' },
      unpaidInvoices: [{ id: 11, period_month: 12, period_year: 2026, amount: null }],
      invoices: [
        { id: 10, period_month: 11, period_year: 2026, amount: null, status: 'paid', paid_at: 'bukan-tanggal' },
        { id: 9, period_month: 10, period_year: 2026, amount: 150000, status: 'paid', paid_at: '2026-12-02 09:30:00' }],
      paymentChannels: [], invoiceTokens: { 11: 'token-uji' }, qrisPayable: null });
  ok((pubHtml.match(/nominal belum terbaca/g) || []).length >= 3 &&
     pubHtml.includes('tanggal belum terbaca') &&
     /2 Desember 2026/.test(pubHtml) && /09[.:]30 WIB/.test(pubHtml) &&
     !pubHtml.includes('Invalid Date'),
    'render publik nominal null + tanggal rusak/valid WIB jujur');
}

/* Klien Marionette minimal (Firefox headless lokal). */
async function browserChecks(firefox, dir) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    let file;
    if (/^\/(css|js|img)\//.test(u.pathname)) file = path.join(root, 'public', u.pathname);
    else file = path.join(dir, path.basename(u.pathname));
    fs.readFile(file, (e, d) => {
      if (e) { res.writeHead(404); res.end('nf'); return; }
      res.writeHead(200, { 'Content-Type': file.endsWith('.css') ? 'text/css'
        : file.endsWith('.js') ? 'text/javascript' : 'text/html' });
      res.end(d);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  fs.writeFileSync(path.join(dir, 'harness.html'),
    '<!doctype html><body style="margin:0"><iframe id="f" style="border:0;display:block" height="1100"></iframe></body>');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-audit-ff-'));
  const proc = spawn(firefox, ['--headless', '--marionette', '--profile', profile, '--no-remote'],
    { stdio: ['ignore', 'ignore', 'ignore'] });
  let buf = Buffer.alloc(0); const waiters = new Map(); let nextId = 1; let sock;
  let helloResolve; const hello = new Promise((r) => { helloResolve = r; });
  const connect = (attempt) => {
    sock = net.connect(2828, '127.0.0.1');
    sock.on('error', () => { if (attempt < 75) setTimeout(() => connect(attempt + 1), 200); });
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const c = buf.indexOf(58); if (c < 0) break;
        const len = Number(buf.slice(0, c).toString());
        if (buf.length < c + 1 + len) break;
        const msg = JSON.parse(buf.slice(c + 1, c + 1 + len).toString());
        buf = buf.slice(c + 1 + len);
        if (msg.applicationType) { helloResolve(msg); continue; }
        const w = waiters.get(msg[1]);
        if (w) { waiters.delete(msg[1]); w(msg); }
      }
    });
  };
  const send = (name, params = {}) => {
    const id = nextId++; const s = JSON.stringify([0, id, name, params]);
    sock.write(Buffer.byteLength(s) + ':' + s);
    return new Promise((r) => waiters.set(id, r));
  };
  const exec = async (script) => {
    const r = await send('WebDriver:ExecuteScript', { script, args: [] });
    if (r[2]) throw new Error('executeScript: ' + JSON.stringify(r[2]).slice(0, 400));
    return r[3].value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const loadFrame = async (page, width, hash = '') => {
    await exec(`const f=document.getElementById('f');f.width=${width};` +
      `f.src='http://127.0.0.1:${port}/${page}.html?x='+Date.now()+'${hash}';return 1`);
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      const ready = await exec(`const w=document.getElementById('f').contentWindow;` +
        `return !!(w&&w.document&&w.document.body&&w.document.readyState==='complete')`);
      if (ready) break;
    }
    await sleep(350);
  };
  const overflow = () => exec(`const w=document.getElementById('f').contentWindow,d=w.document;` +
    `return {iw:w.innerWidth,sw:d.documentElement.scrollWidth}`);

  try {
    connect(0);
    await Promise.race([hello, sleep(30000).then(() => { throw new Error('Marionette tidak menjawab'); })]);
    await send('WebDriver:NewSession', { capabilities: { alwaysMatch: {} } });
    await send('WebDriver:SetWindowRect', { width: 1440, height: 1150 });
    await send('WebDriver:Navigate', { url: `http://127.0.0.1:${port}/harness.html` });

    for (const page of ['topup', 'dashboard', 'ticket-chat', 'public-check', 'register']) {
      for (const width of [360, 390, 1366]) {
        await loadFrame(page, width);
        const r = await overflow();
        ok(r.iw === width && r.sw <= r.iw + 1,
          `fixture ${page} lebar ${width}: tanpa overflow halaman (scrollWidth ${r.sw})`);
      }
    }

    /* Topup: tabel scroll di dalam kartu di HP. */
    await loadFrame('topup', 360);
    const topupBox = await exec(`const w=document.getElementById('f').contentWindow,d=w.document;
      const wrap=d.querySelector('.history-card .table-responsive'),card=d.querySelector('.history-card');
      const wr=wrap.getBoundingClientRect(),cr=card.getBoundingClientRect();
      return {scrolls:wrap.scrollWidth>wrap.clientWidth,inside:wr.right<=cr.right+1&&cr.right<=w.innerWidth+1}`);
    ok(topupBox.scrolls && topupBox.inside,
      'fixture topup 360 tabel riwayat scroll di dalam kartu');

    /* Dashboard HP: kartu tiket, klik nav Nama WiFi, Poll ONU gagal,
       target sentuh Isi saldo/PDF yang terlihat. */
    await loadFrame('dashboard', 360);
    const dashBox = await exec(`const w=document.getElementById('f').contentWindow,d=w.document;
      const wrap=d.querySelector('.ticket-table-wrap');
      const visible=(el)=>{const b=el.getBoundingClientRect();return b.width>0&&b.height>0&&getComputedStyle(el).display!=='none'};
      const topupLinks=[...d.querySelectorAll('.topup-touch-link')].filter(visible);
      const pdfLinks=[...d.querySelectorAll('.invoice-pdf-link')].filter(visible);
      return {ticketWrapScroll:wrap.scrollWidth-wrap.clientWidth,
        topupHeights:topupLinks.map(el=>Math.round(el.getBoundingClientRect().height)),
        pdfCount:pdfLinks.length,
        pdfHeights:pdfLinks.map(el=>Math.round(el.getBoundingClientRect().height)),
        pdfLabels:pdfLinks.map(el=>el.textContent.trim())}`);
    ok(dashBox.ticketWrapScroll <= 1,
      'fixture dashboard 360 tabel tiket tanpa scroll mendatar (kartu)');
    ok(dashBox.topupHeights.length >= 1 && dashBox.topupHeights.every((h) => h >= 44),
      'fixture dashboard 360 Isi saldo terlihat setinggi >=44px: ' + dashBox.topupHeights.join(','));
    ok(dashBox.pdfCount >= 3 && dashBox.pdfHeights.every((h) => h >= 44) &&
       dashBox.pdfLabels.every((t) => t.includes('PDF')),
      'fixture dashboard 360 PDF terlihat konsisten >=44px: ' + dashBox.pdfCount + ' tautan');

    const modal = await exec(`const w=document.getElementById('f').contentWindow,d=w.document;
      const btn=[...d.querySelectorAll('.customer-bottom-nav .nav-item')]
        .find(el=>el.textContent.includes('Nama WiFi'));
      btn.click();
      return {value:d.getElementById('modalSsidInput').value,
        shown:d.getElementById('editSsidModal').classList.contains('show')}`);
    ok(modal.value === 'WiFi-Uji-123' && modal.shown,
      'fixture klik nav Nama WiFi: modal terisi SSID dari DOM dan terbuka');

    await exec(`const w=document.getElementById('f').contentWindow;
      w.__pollMarker='tetap';
      w.fetch=async()=>({ok:true,json:async()=>({ok:false,message:'Perangkat tidak ditemukan atau sedang offline.'})});
      w.document.getElementById('btnDeviceRefresh').click();return 1`);
    await sleep(500);
    const poll = await exec(`const w=document.getElementById('f').contentWindow,d=w.document;
      return {marker:w.__pollMarker,notice:d.getElementById('deviceSyncNotice').textContent,
        enabled:!d.getElementById('btnDeviceRefresh').disabled}`);
    ok(poll.marker === 'tetap' && /offline/.test(poll.notice) && poll.enabled,
      'fixture Poll ONU gagal: pesan jujur tampil, halaman tidak reload, tombol aktif lagi');

    /* Hash dari halaman publik: akordeon tiket + modal tiket. */
    await loadFrame('dashboard', 390, '#ticket-section');
    const acc = await exec(`const d=document.getElementById('f').contentWindow.document;
      return {open:d.getElementById('collapseTicket').classList.contains('show')}`);
    ok(acc.open, 'fixture tiba dashboard #ticket-section: akordeon tiket terbuka');
    await loadFrame('dashboard', 390, '#ticket-create');
    const tModal = await exec(`const d=document.getElementById('f').contentWindow.document;
      return {shown:d.getElementById('ticketModal').classList.contains('show')}`);
    ok(tModal.shown, 'fixture tiba dashboard #ticket-create: modal tiket terbuka');
    await loadFrame('dashboard', 390, '#edit-ssid');
    const ssidHash = await exec(`const d=document.getElementById('f').contentWindow.document;
      return {value:d.getElementById('modalSsidInput').value,
        shown:d.getElementById('editSsidModal').classList.contains('show')}`);
    ok(ssidHash.value === 'WiFi-Uji-123' && ssidHash.shown,
      'fixture tiba dashboard #edit-ssid: modal Nama WiFi terisi SSID');

    /* Register: koordinat kantor kosong, klik peta tetap jalan.
       Leaflet CDN dilepas fixture, jadi L diganti stub pencatat klik. */
    await loadFrame('register', 390);
    await exec(`const w=document.getElementById('f').contentWindow;
      w.__mapClick=null;
      w.L={map:()=>({setView:function(){return this},on:function(ev,cb){w.__mapClick=cb},
          invalidateSize:function(){}}),
        tileLayer:()=>({addTo:function(){}}),
        marker:(latlng)=>({addTo:function(){return this},on:function(){},
          getLatLng:()=>latlng,setLatLng:function(){}})};
      w.openPicker();return 1`);
    await sleep(500);
    const reg = await exec(`const w=document.getElementById('f').contentWindow,d=w.document;
      const hadClick=typeof w.__mapClick==='function';
      if(hadClick)w.__mapClick({latlng:{lat:-7.12345678,lng:108.12345678}});
      return {hadClick,lat:d.getElementById('reg_lat').value,
        coord:d.getElementById('coordText').textContent}`);
    ok(reg.hadClick && reg.lat === '-7.12345678' && /Lat:/.test(reg.coord),
      'fixture register kantor kosong: Pilih di Peta + klik titik mengisi koordinat');

    /* Chat tiket HP: header tidak terjepit, bubble pendek ramping. */
    await loadFrame('ticket-chat', 360);
    const chatBox = await exec(`const w=document.getElementById('f').contentWindow,d=w.document;
      const head=d.querySelector('.head-text').getBoundingClientRect();
      const theme=d.querySelector('header .gobes-role-theme-btn');
      const themeRect=theme?theme.getBoundingClientRect():null;
      const short=d.querySelector('.msg.customer').getBoundingClientRect();
      const msgs=d.querySelector('.msgs').getBoundingClientRect();
      const overlap=themeRect?!(themeRect.bottom<=head.top||themeRect.top>=head.bottom||
        themeRect.right<=head.left||themeRect.left>=head.right):false;
      return {headWidth:Math.round(head.width),overlap,
        shortWidth:Math.round(short.width),msgsWidth:Math.round(msgs.width)}`);
    ok(!chatBox.overlap && chatBox.headWidth >= 300,
      'fixture chat 360 header judul lebar penuh, tidak tertimpa tombol tema');
    ok(chatBox.shortWidth < chatBox.msgsWidth * 0.6,
      'fixture chat 360 bubble pesan pendek tidak meregang (' +
        chatBox.shortWidth + '/' + chatBox.msgsWidth + 'px)');

    await send('WebDriver:DeleteSession', {});
  } finally {
    try { proc.kill(); } catch (_) { /* sudah mati */ }
    server.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

(async () => {
  const ejs = loadEjs();
  const firefox = findFirefox();
  if (!ejs) {
    console.log('lewati fixture render/browser: modul ejs tidak ditemukan (npm install dulu)');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-audit-ui-'));
    try {
      await renderFixtures(ejs, dir);
      if (!firefox) {
        console.log('lewati fixture browser: Firefox tidak ditemukan');
      } else {
        await browserChecks(firefox, dir);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log(n + ' pemeriksaan lulus');
})().catch((e) => { console.error(e); process.exit(1); });
