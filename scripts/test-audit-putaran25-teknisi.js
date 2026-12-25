'use strict';
/* Audit putaran 25 TEKNISI (5 temuan).
   Fungsional: ODP langsung wilayah (kosong/lain/ODC induk
   dibuang), Cindy modem ambigu + gangguan tersaring wilayah
   (admin global), WA failed revive reset umur lalu lolos
   purge (payment/selesai tetap tanpa batas).
   Statis terarah: semua permukaan ODP memakai penyaringnya,
   channel/prioritas quiet jam tenang, pruning outbox suara.
   Tanpa build/upload/live/WA. BUKAN HP asli. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
const KT = 'android-app/app/src/main/java/net/gobes/billing/service/';

// ── #1 helper ODP wilayah ────────────────────────────────────
const privacy = require('../utils/techMapPrivacy');
const customers = [
  { id: 1, area: 'Pegagan', odp_id: 1 },
  { id: 2, area: 'Lain', odp_id: 2 },
  { id: 3, area: 'pegagan', odp_id: 3 },
  { id: 4, area: 'Lain', odp_id: 3 },
  { id: 5, area: '', odp_id: 4 }
];
const odps = [
  { id: 1, name: 'ODP PEGAGAN', parent_type: 'odc', parent_id: 10 },
  { id: 2, name: 'ODP LAIN', parent_type: 'odc', parent_id: 11 },
  { id: 3, name: 'ODP CAMPURAN' },
  { id: 4, name: 'ODP TANPA AREA' },
  { id: 5, name: 'ODP KOSONG' },
  { id: 10, name: 'ODC INDUK', node_kind: 'odc' },
  { id: 11, name: 'ODC LAIN', node_kind: 'odc' }
];
const restricted = { isRestricted: true, areas: ['pegagan'] };
ok(JSON.stringify(privacy.directTechOdps(odps, customers, restricted)
    .map(o => o.id)) === JSON.stringify([1, 3]),
  '#1 ODP langsung hanya wilayah tugas + campuran; kosong/lain/tanpa-area/ODC induk dibuang');
ok(JSON.stringify(privacy.filterTechOdps(odps, customers, restricted)
    .map(o => o.id)) === JSON.stringify([1, 3, 10]),
  '#1 daftar peta ODP wilayah + rantai induk ODC, tanpa kosong/lain');
ok(privacy.isTechOdpInArea(1, odps, customers, restricted) &&
   privacy.isTechOdpInArea(3, odps, customers, restricted) &&
   !privacy.isTechOdpInArea(2, odps, customers, restricted) &&
   !privacy.isTechOdpInArea(5, odps, customers, restricted) &&
   !privacy.isTechOdpInArea(10, odps, customers, restricted) &&
   !privacy.isTechOdpInArea(0, odps, customers, restricted),
  '#1 validasi odp_id: wilayah/campuran lolos, lain/kosong/ODC induk/rusak ditolak');
ok(privacy.directTechOdps(odps, customers,
    { isRestricted: false, areas: [] }).length === 7 &&
   privacy.isTechOdpInArea(2, odps, customers,
    { isRestricted: false, areas: [] }),
  '#1 teknisi tanpa batas wilayah tetap semua ODP');
ok(privacy.directTechOdps(odps, customers,
    { isRestricted: true, areas: [] }).length === 0,
  '#1 terbatas tanpa wilayah gagal tertutup (kosong)');

// Permukaan ODP memakai penyaring (sapu kelas sama).
const portal = read('routes/techPortal.js');
const mapSeg = portal.slice(portal.indexOf("router.get('/map'"),
  portal.indexOf("router.post('/stock-usage'"));
ok(mapSeg.includes('filterTechMapArea(') && mapSeg.includes('techOdpScope(req)'),
  '#1 peta web teknisi tersaring wilayah helper audit 24');
const formSeg = portal.slice(portal.indexOf("router.get('/customers/new'"),
  portal.indexOf("router.post('/customers'"));
ok(formSeg.includes('directTechOdps('),
  '#1 form pelanggan web pilihan ODP tersaring wilayah');
const postSeg = portal.slice(portal.indexOf("router.post('/customers'"),
  portal.indexOf("router.get('/api/mikrotik/pppoe-users'"));
ok(postSeg.includes('isTechOdpInArea(') &&
   postSeg.indexOf('isTechOdpInArea(') <
     postSeg.indexOf('customerSvc.createCustomer') &&
   postSeg.includes("String(req.body.update_odp || '') === '1'"),
  '#1 POST web odp_id+update_odp divalidasi wilayah sebelum pelanggan dibuat/ODP diubah');
const portsWebSeg = portal.slice(portal.indexOf("router.get('/api/odps/:id/ports'"),
  portal.indexOf('function checkTechTagAccess'));
ok(portsWebSeg.includes('isTechOdpInArea(') &&
   portsWebSeg.includes("status(404)"),
  '#1 ports web ODP wilayah lain = 404');
ok(!portal.includes("odps.filter(o => !o.area"),
  '#1 filter lama "!o.area" yang meloloskan semua ODP sudah hilang');

const api = read('routes/customerAPI.js');
const odpsSeg = api.slice(api.indexOf("router.get('/app/tech/odps'"),
  api.indexOf("router.get('/app/tech/mikrotik/routers'"));
ok(odpsSeg.includes('filterTechOdps(') && odpsSeg.includes('resolveTechActor(req)'),
  '#1 /app/tech/odps tersaring wilayah');
const optSeg = api.slice(api.indexOf("router.get('/app/tech/customers/options'"),
  api.indexOf("router.post('/app/tech/customers/create'"));
ok(optSeg.includes('techDirectOdps(actor, odps)') &&
   !optSeg.includes('odps = odps'),
  '#1 options pasang baru ODP tersaring wilayah (bukan odps=odps)');
const createSeg = api.slice(api.indexOf("router.post('/app/tech/customers/create'"),
  api.indexOf("router.get('/app/tech/attendance/today'"));
ok(createSeg.includes('techOdpDirectAllowed(actor, odpId') &&
   createSeg.indexOf('techOdpDirectAllowed(actor, odpId') <
     createSeg.indexOf('customerSvc.createCustomer'),
  '#1 POST APK odp_id wilayah lain ditolak sebelum pelanggan dibuat');
const nearestSeg = api.slice(api.indexOf("router.get('/app/tech/odps/nearest'"),
  api.indexOf("router.get('/app/tech/odps/:id/ports'"));
ok(nearestSeg.includes('techDirectOdps(actor,') &&
   nearestSeg.includes('odpPortInfo(entry.id, techAreaFilter(actor))'),
  '#1 nearest hanya ODP wilayah + assigned tersaring');
const portsSeg = api.slice(api.indexOf("router.get('/app/tech/odps/:id/ports'"),
  api.indexOf("router.get('/app/tech/history'"));
ok(portsSeg.includes('techOdpDirectAllowed(actor, odpId') &&
   portsSeg.includes('odpPortInfo(odpId, techAreaFilter(actor))'),
  '#1 ports APK ODP wilayah lain 404 + assigned tersaring');
const infoSeg = api.slice(api.indexOf('function odpPortInfo('),
  api.indexOf("router.get('/app/tech/odps/nearest'"));
ok(infoSeg.includes('assignedVisible') &&
   infoSeg.includes('assigned_customers: assigned') &&
   infoSeg.includes('assignedAll.length'),
  '#1 assigned_customers hanya wilayah tugas; port kosong tetap hitungan global tanpa identitas');
ok(api.includes('odpPortInfo(customer.odp_id, techAreaFilter(actor))'),
  '#1 network pelanggan ODP campuran assigned wilayah lain tidak bocor');

// ── DB sementara + stub sebelum service dimuat ────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit25-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => {
  const d = new Date(Date.now() + 7 * 3600000);
  const pad = x => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
});
db.getAppSetting = (k, d) => d;
db.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    address TEXT, area TEXT, odp_id INTEGER, pppoe_username TEXT,
    genieacs_tag TEXT, mac_address TEXT, status TEXT DEFAULT 'active',
    router_id INTEGER DEFAULT 1);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT,
    area TEXT, is_active INTEGER DEFAULT 1, phone TEXT DEFAULT '');
  CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, description TEXT,
    lat TEXT, lng TEXT, parent_type TEXT, parent_id INTEGER,
    node_kind TEXT DEFAULT 'odp', port_capacity INTEGER DEFAULT 16);
`);
const insCust = db.prepare(`INSERT INTO customers
  (id, name, phone, address, area, odp_id, pppoe_username, genieacs_tag)
  VALUES (?, ?, ?, 'Alamat', ?, ?, ?, ?)`);
const custRows = [
  [1, 'Budi', '081200000001', 'Pegagan', 1, 'budi-pegagan', 'TAG-PEGAGAN'],
  [2, 'Ani', '081200000002', 'Pegagan', 1, 'ani-pegagan', ''],
  [3, 'Citra', '081200000003', 'Pegagan', 1, 'citra-pegagan', ''],
  [4, 'Dedi', '081200000004', 'Pegagan', 1, 'dedi-pegagan', ''],
  [5, 'Budi', '081200000005', 'Lain', 2, 'budi-lain', 'TAG-LAIN'],
  [6, 'Eka', '081200000006', 'Lain', 2, 'eka-lain', ''],
  [7, 'Fajar', '081200000007', 'Lain', 2, 'fajar-lain', ''],
  [8, 'Gita', '081200000008', 'Lain', 2, 'gita-lain', ''],
  [9, 'Siti', '081200000009', 'Lain', 2, 'siti-lain', ''],
  [10, 'Hadi', '081200000010', 'Pegagan', 3, 'hadi-pegagan', ''],
  [11, 'Intan', '081200000011', 'Pegagan', 3, 'intan-pegagan', ''],
  [12, 'Joko', '081200000012', 'Lain', 3, 'joko-lain', ''],
  [13, 'Kiki', '081200000013', 'Lain', 3, 'kiki-lain', '']
];
for (const r of custRows) insCust.run(...r);
db.prepare(`INSERT INTO technicians (id, name, area, is_active)
  VALUES (7, 'Teknisi Tujuh', 'Pegagan', 1),
         (8, 'Teknisi Bebas', '', 1),
         (9, 'Teknisi Nonaktif', 'Pegagan', 0)`).run();
db.prepare(`INSERT INTO odps (id, name) VALUES
  (1, 'ODP-PEGAGAN'), (2, 'ODP-LAIN'), (3, 'ODP-CAMPURAN')`).run();

function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj
  };
}
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (k, d) => {
    if (k === 'whatsapp_admin_numbers') return ['081234567890'];
    if (k === 'whatsapp_enabled') return false;
    if (k === 'timezone') return 'Asia/Jakarta';
    return d;
  },
  getCurrentDateInTimezone: () => new Date(),
  parseDateInTimezone: (raw) => new Date(raw)
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
stub('services/customerService.js', {
  getCustomerById: id => db.prepare('SELECT * FROM customers WHERE id = ?').get(id) || null
});
stub('services/billingService.js', {});
const acsCalls = [];
stub('services/mikrotikService.js', {
  getActivePppoeUsers: async () => [],
  getVerifiedPppoeSessionsSnapshot: async () => ({
    sessions: new Map(), verifiedRouterIds: [1], complete: true,
    failedRouterIds: []
  })
});
stub('services/customerDeviceService.js', {
  getCustomerDeviceData: async (tag) => { acsCalls.push(String(tag)); return null; }
});
stub('services/agentService.js', { getAllAgents: () => [] });

(async () => {
  try {
    // ── #2 Cindy teknisi wilayah ─────────────────────────────
    const ai = require('../services/adminAiTools');
    const techCtx = { role: 'tech', accountId: 'tech:7' };
    const adminCtx = { role: 'admin' };
    const filter = ai._internals.technicianAreaFilter(techCtx);
    ok(filter.isRestricted && filter.areas.join() === 'pegagan',
      '#2 filter wilayah teknisi dari accountId token terbukti');
    ok(ai._internals.technicianAreaFilter(adminCtx) === null,
      '#2 admin tetap global (tanpa saring wilayah)');
    ok(ai._internals.technicianAreaFilter(
        { role: 'tech', accountId: 'tech:999' }).areas.length === 0 &&
       ai._internals.technicianAreaFilter(
        { role: 'tech', accountId: 'tech:9' }).areas.length === 0 &&
       ai._internals.technicianAreaFilter(
        { role: 'tech' }).areas.length === 0,
      '#2 teknisi tidak terbaca/nonaktif/tanpa identitas gagal tertutup');
    ok(ai._internals.technicianAreaFilter(
        { role: 'tech', accountId: 'tech:8' }).isRestricted === false,
      '#2 teknisi tanpa batas wilayah tetap global');
    const scopedBudi = ai._internals.resolveCustomerTarget('Budi', filter);
    ok(!scopedBudi.ambiguous && scopedBudi.customer.id === 1 &&
       scopedBudi.candidates.length === 1,
      '#2 kandidat ambigu Budi hanya pelanggan wilayah teknisi');
    const modemBudi = await ai.executeAdminTool(
      'check_modem_status', { target: 'Budi' }, techCtx);
    ok(modemBudi.includes('Budi') && !modemBudi.includes('tidak spesifik') &&
       !modemBudi.includes('budi-lain'),
      '#2 cek modem Budi teknisi langsung pelanggan wilayahnya, bukan ambigu global');
    acsCalls.length = 0;
    const modemSiti = await ai.executeAdminTool(
      'check_modem_status', { target: 'Siti' }, techCtx);
    ok(modemSiti.includes('tidak ditemukan di wilayah tugas Anda') &&
       acsCalls.length === 0,
      '#2 modem pelanggan wilayah lain ditolak tanpa query ACS');
    const modemTag = await ai.executeAdminTool(
      'check_modem_status', { target: 'TAG-LAIN' }, techCtx);
    ok(modemTag.includes('tidak ditemukan di wilayah tugas Anda') &&
       acsCalls.length === 0,
      '#2 tag modem wilayah lain tidak diteruskan ke ACS');
    const modemAdminAmbiguous = await ai.executeAdminTool(
      'check_modem_status', { target: 'Budi' }, adminCtx);
    ok(modemAdminAmbiguous.includes('tidak spesifik') &&
       modemAdminAmbiguous.includes('budi-pegagan') &&
       modemAdminAmbiguous.includes('budi-lain'),
      '#2 admin ambigu tetap global semua wilayah');
    const modemAdminSiti = await ai.executeAdminTool(
      'check_modem_status', { target: 'Siti' }, adminCtx);
    ok(modemAdminSiti.includes('Siti') &&
       !modemAdminSiti.includes('wilayah tugas'),
      '#2 admin cek modem wilayah mana pun tetap bisa');
    const outageTech = await ai.executeAdminTool(
      'check_network_outages', {}, techCtx);
    ok(outageTech.includes('wilayah tugas Anda (pegagan)') &&
       outageTech.includes('ODP-PEGAGAN') &&
       !outageTech.includes('ODP-LAIN') &&
       !outageTech.includes('Joko') && !outageTech.includes('Kiki') &&
       outageTech.includes('*2 ODP*'),
      '#2 gangguan teknisi hanya ODP/pelanggan wilayahnya (ODP campuran dihitung pelanggan wilayah saja)');
    const outageAdmin = await ai.executeAdminTool(
      'check_network_outages', {}, adminCtx);
    ok(outageAdmin.includes('ODP-PEGAGAN') &&
       outageAdmin.includes('ODP-LAIN') &&
       outageAdmin.includes('*3 ODP*') &&
       !outageAdmin.includes('wilayah tugas Anda'),
      '#2 gangguan admin tetap global semua ODP');

    // ── #3 WA failed revive reset umur ───────────────────────
    const wa = require('../services/techWaNotifyService');
    wa.ensureTable();
    const insWa = db.prepare(`INSERT INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message,
       status, created_at)
      VALUES (?, ?, ?, ?, 'uji', ?, datetime(NOW_LOCAL(), '-72 hours'))`);
    insWa.run('a25-admin:wa:6281234567890', '6281234567890',
      'admin_notify', 'attendance_checkin', 'failed');
    insWa.run('a25-cust:customer:wa:6281200000001', '6281200000001',
      'customer', 'ticket_new_customer', 'failed');
    insWa.run('payment-admin:a25-pay:wa:6281234567890', '6281234567890',
      'admin_payment', 'payment', 'failed');
    insWa.run('ticket-completed-admin:99:20261220100000:wa:6281234567890',
      '6281234567890', 'admin_ticket', 'ticket_completed_admin', 'failed');
    insWa.run('ticket-completed-customer:99:20261220100000:wa:6281200000001',
      '6281200000001', 'customer', 'ticket_completed_customer', 'failed');
    insWa.run('a25-pay-pending', '6281234567890',
      'admin_payment', 'payment', 'pending');
    insWa.run('a25-done-pending', '6281200000001',
      'customer', 'ticket_completed_customer', 'pending');

    const revivedAdmin = wa.enqueueWhatsAppAdmins({
      dedupeBase: 'a25-admin', type: 'attendance_checkin',
      message: 'Absen masuk uji' });
    const revivedCust = wa.enqueueWhatsAppCustomer({
      dedupeBase: 'a25-cust', phone: '081200000001',
      type: 'ticket_new_customer', message: 'Tiket baru uji' });
    const revivedPay = wa.enqueuePaymentAdmins({
      dedupeBase: 'a25-pay', type: 'payment', message: 'Pembayaran uji' });
    const revivedDone = wa.enqueueTicketCompletedWhatsApp({
      ticket: { id: 99, completed_at: '2026-12-20 10:00:00',
        customer_phone: '081200000001' },
      adminMessage: 'Selesai admin uji', customerMessage: 'Selesai pelanggan uji' });
    ok(revivedAdmin.whatsappQueued === 1 && revivedCust.whatsappQueued === 1 &&
       revivedPay.whatsappQueued === 1 && revivedDone.whatsappQueued === 2,
      '#3 semua jalur revive baris failed (scanner/langsung/payment/selesai)');
    const fresh = db.prepare(`SELECT dedupe_key, status,
      created_at >= datetime(NOW_LOCAL(), '-5 minutes') AS fresh
      FROM tech_wa_notifications WHERE dedupe_key LIKE 'a25-%'
        OR dedupe_key LIKE 'payment-admin:a25-%'
        OR dedupe_key LIKE 'ticket-completed-%:99:%'`).all();
    ok(fresh.filter(r => r.dedupe_key !== 'a25-pay-pending' &&
        r.dedupe_key !== 'a25-done-pending')
        .every(r => r.status === 'pending' && r.fresh === 1),
      '#3 created_at revive di-reset segar semua jalur');
    wa.purgeStaleQueue();
    const after = db.prepare(`SELECT dedupe_key, status
      FROM tech_wa_notifications`).all();
    ok(after.every(r => r.status === 'pending'),
      '#3 sesudah revive purge umur tidak membuangnya lagi; payment/selesai pending lama tetap tanpa batas');

    // ── #4 popup admin jam tenang ────────────────────────────
    const policy = read(KT + 'NotificationPolicy.kt');
    const channelSeg = policy.slice(
      policy.indexOf('fun channelFor(context: Context, type: String, severity: String, silentSound: Boolean)'),
      policy.indexOf('fun criticalSilentChannelId'));
    ok(channelSeg.indexOf('if (isQuiet(type, severity)) CHANNEL_QUIET') >= 0 &&
       channelSeg.indexOf('if (isQuiet(type, severity)) CHANNEL_QUIET') <
         channelSeg.indexOf('else CHANNEL_ALERT_SILENT') &&
       channelSeg.includes('CHANNEL_QUIET'),
      '#4 channel senyap non-kritis jam tenang = CHANNEL_QUIET sebelum ALERT_SILENT heads-up');
    ok(channelSeg.includes('isCritical(type, severity)) criticalSilentChannelId'),
      '#4 kritis tetap channel kritis senyap');
    ok(policy.includes('CHANNEL_QUIET, "Notifikasi GobesNet (Jam Tenang)", NotificationManager.IMPORTANCE_LOW'),
      '#4 channel quiet IMPORTANCE_LOW (tanpa heads-up)');
    const adminPoller = read(KT + 'AdminNotifyPoller.kt');
    ok(adminPoller.includes('if (quietHours) NotificationCompat.PRIORITY_LOW'),
      '#4 popup admin non-kritis jam tenang prioritas LOW');
    const techPoller = read(KT + 'TechMonitorPoller.kt');
    ok(techPoller.includes('if (quiet) NotificationCompat.PRIORITY_LOW'),
      '#4 sapu TechMonitor prioritas LOW jam tenang');

    // ── #5 pruning outbox suara ──────────────────────────────
    ok(policy.includes('private fun pruneOutboxStates(') &&
       policy.includes('now - at > 24 * 60 * 60 * 1000L') &&
       policy.includes('remaining.size >= 300') &&
       policy.includes('it.key != "state:" + keepKey'),
      '#5 pruning outbox >24 jam + batas 300, kunci aktif dikecualikan');
    for (const fn of ['claimOutbox', 'markOutboxQueued', 'markOutboxSpoken']) {
      const seg = policy.slice(policy.indexOf('fun ' + fn + '('),
        policy.indexOf('fun ' + fn + '(') + 1800);
      ok(seg.includes('pruneOutboxStates(editor, prefs, now, key)'),
        '#5 ' + fn + ' pruning dalam editor transisi yang sama');
    }

    console.log(`\nLULUS ${n} pemeriksaan audit putaran 25 teknisi.`);
  } finally {
    try { db.close(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
