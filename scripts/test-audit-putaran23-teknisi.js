'use strict';
/* Audit putaran 23 TEKNISI (5 temuan).
   Fungsional: saring secret PPPoE teknisi, purge WA pelanggan
   24 jam, goods tersimpan -> WA selesai semua jalur.
   Statis terarah: antrean checkout offline metadata selfie,
   channel quiet + dedupe tray GPS, simpan goods legacy/web.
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
function has(file, needle, msg) {
  ok(read(file).includes(needle), msg + ' [' + needle + ']');
}
function lacks(file, needle, msg) {
  ok(!read(file).includes(needle), msg + ' [tanpa ' + needle + ']');
}
const KT = 'android-app/app/src/main/java/net/gobes/billing/';

// DB sementara + stub modul sebelum service dimuat.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit23-'));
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
    address TEXT, area TEXT, odp_id INTEGER, pppoe_username TEXT);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT,
    is_active INTEGER DEFAULT 1, phone TEXT DEFAULT '');
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER,
    technician_id INTEGER, subject TEXT, status TEXT, completed_at TEXT,
    updated_at TEXT, completion_notes TEXT, technician_notes TEXT,
    checklist_json TEXT, warranty_until TEXT, warranty_days INTEGER,
    tools_left TEXT, receiver_name TEXT, signature_name TEXT,
    work_accepted INTEGER, total_minutes INTEGER);
  CREATE TABLE tech_ticket_events (id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER, technician_id INTEGER, event_type TEXT,
    note TEXT DEFAULT '', metadata_json TEXT DEFAULT '{}',
    created_at DATETIME DEFAULT (NOW_LOCAL()));
`);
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
    if (k === 'whatsapp_enabled') return true;
    if (k === 'timezone') return 'Asia/Jakarta';
    return d;
  },
  getCurrentDateInTimezone: () => new Date(),
  parseDateInTimezone: (raw) => new Date(raw)
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

try {
  // ── #1 antrean checkout offline metadata selfie ─────────────
  const att = read(KT + 'ui/tech/TechAttendanceFragment.kt');
  const queueSeg = att.slice(att.indexOf('val queuePayload = JSONObject()'),
    att.indexOf('fillGps(queuePayload)'));
  ok(queueSeg.indexOf('.put("photoCapturedAt", selfieAtSnapshot)') >= 0 &&
     queueSeg.indexOf('.put("photoCapturedAt", selfieAtSnapshot)') <
       queueSeg.indexOf('if (sessionDateSnapshot != null)'),
    '#1 metadata selfie masuk antrean sebelum/selepas if sessionDate');
  for (const field of ['photoAccountId', 'photoField',
    'clientRequestId', 'attendanceClientVersion']) {
    ok(queueSeg.indexOf(`.put("${field}"`) <
         queueSeg.indexOf('if (sessionDateSnapshot != null)'),
      `#1 ${field} tidak tertelan if sessionDate null`);
  }
  ok(queueSeg.includes(
    'if (sessionDateSnapshot != null)\n                        queuePayload.put("sessionDate", sessionDateSnapshot)'),
    '#1 sessionDate hanya dimasukkan bila ada');
  // Sapu kelas sama Kotlin: if tanpa kurung yang badannya rantai
  // .put(...) lalu baris .put lanjutan ikut tertelan if.
  const ktFiles = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.kt')) ktFiles.push(p);
    }
  })(path.join(root, 'android-app/app/src/main/java'));
  const chained = [];
  for (const file of ktFiles) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/^\s*if\s*\(.*\)\s*$/.test(line)) return;
      if (!/\.put\(/.test(lines[i + 1] || '')) return;
      if (/^\s*\.\w+\(/.test(lines[i + 2] || '')) {
        chained.push(path.relative(root, file) + ':' + (i + 1));
      }
    });
  }
  ok(chained.length === 0,
    '#1 sapu Kotlin: tidak ada rantai .put tertelan if' +
    (chained.length ? ' [' + chained.join(', ') + ']' : ''));

  // ── #2 secret MikroTik teknisi tersaring ────────────────────
  const privacy = require('../utils/techMapPrivacy');
  const secretRows = [
    { id: '*1', name: 'Budi-PPPoE', profile: '10M', hasPassword: true,
      disabled: false, comment: 'catatan', callerId: 'AA:BB',
      active: true, activeIp: '10.0.0.2', activeCallerId: 'AA:BB',
      activeUptime: '1h' },
    { id: '*2', name: 'Siti', profile: '10M', active: false,
      callerId: 'CC:DD', activeIp: '10.0.0.3', activeCallerId: 'CC:DD',
      activeUptime: '2h' },
    { id: '*3', name: 'ap-voucher-1', profile: 'AP', active: true,
      activeIp: '10.0.0.4', callerId: 'EE:FF', activeCallerId: 'EE:FF' },
    { id: '*4', name: 'LuarWilayah', profile: '10M', active: true,
      activeIp: '10.0.0.5' },
    { id: '*5', name: 'Campuran', profile: '10M', active: true,
      activeIp: '10.0.0.6' },
    { id: '*6', name: 'SamaAP', profile: '10M', active: true,
      activeIp: '10.0.0.7' },
    { id: '*7', name: 'Duplikat', profile: '10M', active: true },
    { id: '*8', name: 'duplikat', profile: '10M', active: true },
    { id: '*9', name: 'BelumTerbaca', profile: '10M', active: null,
      activeIp: '10.0.0.9', activeUptime: '3h' }
  ];
  const registered = [
    { pppoe_username: 'budi-pppoe', area: 'Pegagan' },
    { pppoe_username: 'siti', area: 'pegagan' },
    { pppoe_username: 'luarwilayah', area: 'Lain' },
    { pppoe_username: 'campuran', area: 'Pegagan' },
    { pppoe_username: 'campuran', area: 'Lain' },
    { pppoe_username: 'samaap', area: 'Pegagan' },
    { pppoe_username: 'duplikat', area: 'Pegagan' },
    { pppoe_username: 'belumterbaca', area: 'Pegagan' }
  ];
  const filtered = privacy.filterTechPppoeSecrets(secretRows, registered,
    [{ secret_name: 'SAMAAP' }],
    { isRestricted: true, areas: ['pegagan'] });
  ok(JSON.stringify(filtered.map(r => r.name)) ===
     JSON.stringify(['Budi-PPPoE', 'Siti', 'BelumTerbaca']),
    '#2 hanya pelanggan terdaftar wilayah teknisi; AP/luar/campuran/ambigu/duplikat dibuang');
  ok(filtered[0].activeIp === '10.0.0.2' &&
     filtered[0].callerId === '' && filtered[0].activeCallerId === '' &&
     filtered[0].comment === '' && filtered[0].id === '',
    '#2 IP sesi aktif dipertahankan, MAC/comment/id MikroTik dikosongkan');
  ok(filtered[1].activeIp === '' && filtered[1].activeUptime === '-' &&
     filtered[2].activeIp === '' && filtered[2].activeUptime === '-',
    '#2 IP statis pelanggan terputus/belum terbaca tidak dikirim');
  const unrestricted = privacy.filterTechPppoeSecrets(secretRows, registered,
    [], { isRestricted: false, areas: [] });
  ok(unrestricted.some(r => r.name === 'LuarWilayah') &&
     !unrestricted.some(r => r.name === 'ap-voucher-1'),
    '#2 teknisi semua wilayah tetap tanpa secret AP tak terdaftar');
  const api = read('routes/customerAPI.js');
  const secretSeg = api.slice(
    api.indexOf("router.get('/app/tech/mikrotik/secrets'"),
    api.indexOf("router.get('/app/tech/mikrotik/profiles'"));
  ok(secretSeg.includes('filterTechPppoeSecrets(') &&
     secretSeg.includes('ap_voucher_profiles') &&
     secretSeg.includes('techAreaFilter(techActor)'),
    '#2 endpoint menyaring wilayah + secret AP terkonfigurasi');
  ok(secretSeg.indexOf('resolveTechActor(req, { requireTechId: true })') <
     secretSeg.indexOf('getPppoeUsers'),
    '#2 aktor teknisi divalidasi sebelum MikroTik dihubungi');

  // ── #3 purge WA pelanggan tiket/pendaftaran 24 jam ──────────
  const wa = require('../services/techWaNotifyService');
  wa.ensureTable();
  const ins = db.prepare(`INSERT INTO tech_wa_notifications
    (dedupe_key, recipient_phone, recipient_role, event_type, message,
     status, created_at)
    VALUES (?, '6281234567890', ?, ?, 'uji', 'pending',
      datetime(NOW_LOCAL(), ?))`);
  const cases = [
    ['a23-new-25', 'customer', 'ticket_new_customer', '-25 hours', false, 'tiket baru pelanggan 25 jam dibuang'],
    ['a23-status-25', 'customer', 'ticket_status_customer', '-25 hours', false, 'status tiket pelanggan 25 jam dibuang'],
    ['a23-assigned-25', 'customer', 'ticket_assigned_customer', '-25 hours', false, 'penugasan pelanggan 25 jam dibuang'],
    ['a23-reg-25', 'customer', 'registration_customer', '-25 hours', false, 'pendaftaran pelanggan 25 jam dibuang'],
    ['a23-new-12', 'customer', 'ticket_new_customer', '-12 hours', true, 'tiket baru pelanggan 12 jam (jam tenang semalam) tetap antre'],
    ['a23-reg-12', 'customer', 'registration_customer', '-12 hours', true, 'pendaftaran 12 jam tetap antre'],
    ['a23-done-72', 'customer', 'ticket_completed_customer', '-72 hours', true, 'ticket_completed pelanggan tanpa batas umur'],
    ['a23-pay-72', 'payment_customer', 'payment', '-72 hours', true, 'payment pelanggan tanpa batas umur'],
    ['a23-pay-admin-72', 'admin_payment', 'payment', '-72 hours', true, 'payment admin tanpa batas umur']
  ];
  for (const [key, role, type, age] of cases) ins.run(key, role, type, age);
  const purged = wa.purgeStaleQueue();
  ok(purged.customerStale === 4, '#3 purge menghitung 4 WA pelanggan basi');
  for (const [key, , , , keep, label] of cases) {
    const row = db.prepare(
      'SELECT status FROM tech_wa_notifications WHERE dedupe_key = ?')
      .get(key);
    ok((row.status === 'pending') === keep, '#3 ' + label);
  }
  ok(wa.CUSTOMER_NOTIFY_MAX_AGE_HOURS === 24, '#3 batas pelanggan 24 jam');

  // ── #4 GPS belum hidup quiet + dedupe tray persisten ────────
  const policy = KT + 'service/NotificationPolicy.kt';
  has(policy, 'fun claimTrayOnce(', '#4 klaim tray tepat-sekali ada');
  const claimSeg = read(policy).slice(
    read(policy).indexOf('fun claimTrayOnce('),
    read(policy).indexOf('/** Lepas klaim tray'));
  ok(claimSeg.includes('hasPersistentDedupe(context, key, scope)') &&
     claimSeg.includes('claimPersistentDedupe(context, key, scope)'),
    '#4 dedupe tray persisten per akun (cek+klaim)');
  has(policy, 'fun releaseTrayClaim(', '#4 klaim tray bisa dilepas saat pulih');
  has(policy, 'fun wibDateKey()', '#4 kunci tray per tanggal WIB');
  for (const [file, label, key] of [
    [KT + 'service/NotificationBootReceiver.kt', 'boot', 'tray:gps-boot:'],
    [KT + 'service/TechLocationService.kt', 'location', 'tray:gps-fgs-fail:']
  ]) {
    const src = read(file);
    ok(src.includes('NotificationPolicy.CHANNEL_QUIET') &&
       src.includes('NotificationPolicy.inQuietHours()') &&
       src.includes('setSilent(true)'),
      `#4 ${label} jam tenang channel quiet senyap`);
    ok(src.includes('claimTrayOnce') && src.includes(key) &&
       src.includes('wibDateKey()'),
      `#4 ${label} dedupe tray persisten per hari`);
    ok(src.includes('releaseTrayClaim'),
      `#4 ${label} klaim dilepas saat GPS hidup/gagal tampil`);
  }
  const loc = read(KT + 'service/TechLocationService.kt');
  ok(loc.includes('GPS_CHANNEL_ID + "_quiet_v2"') &&
     loc.includes('else { setSound(null, null); enableVibration(false) }'),
    '#4 channel GPS wajib quiet v2 senyap (sapu kelas sama)');

  // ── #5 goods legacy/scanner semua jalur WA selesai ──────────
  has('routes/customerAPI.js', "'goods_confirmation'",
    '#5 goods legacy disimpan sebagai event tiket');
  ok((api.match(/goodsConfirmation: legacyGoods\?\.goodsConfirmation/g) || [])
       .length === 2,
    '#5 dua jalur legacy meneruskan goodsConfirmation eksplisit');
  has('routes/techPortal.js', "'goods_confirmation'",
    '#5 goods web teknisi disimpan (sapu kelas sama)');
  has('services/techWaNotifyService.js', 'storedGoodsConfirmation(ticket.id)',
    '#5 WA selesai memuat goods tersimpan bila extra kosong');
  has('services/adminNotifyService.js',
    'goodsConfirmation\n            // dimuat techWaNotify dari event tiket tersimpan',
    '#5 scanner WA selesai memakai goods tersimpan');

  db.prepare(`INSERT INTO customers (id, name, phone, address, area)
    VALUES (1, 'Pelanggan Uji', '081200000001', 'Alamat', 'Pegagan')`).run();
  db.prepare(`INSERT INTO technicians (id, name, phone, is_active)
    VALUES (7, 'Teknisi Tujuh', '081200000002', 1)`).run();
  db.prepare(`INSERT INTO tickets (id, customer_id, technician_id, subject,
      status, completed_at, updated_at, completion_notes, checklist_json,
      receiver_name, work_accepted)
    VALUES (99, 1, 7, 'Perbaikan', 'resolved', NOW_LOCAL(), NOW_LOCAL(),
      'Internet normal', '[]', '', 1)`).run();
  // Event legacy: goods + penerima tersimpan, WA jalur scanner/
  // admin extra:{} harus tetap membawa barangnya.
  db.prepare(`INSERT INTO tech_ticket_events
      (ticket_id, technician_id, event_type, note, metadata_json)
    VALUES (99, 7, 'goods_confirmation', 'Konfirmasi barang diterima', ?)`)
    .run(JSON.stringify({
      goodsConfirmation: [
        { name: 'Modem', qty: 1, condition: 'baik', received: true },
        { name: 'Kabel', qty: 2, condition: 'rusak', received: true },
        { name: 'RusakData', qty: 0, condition: 'baik', received: true }
      ],
      receiverName: 'Penerima Uji', noGoods: false,
      source: 'legacy_ticket_update'
    }));
  const stored = wa.storedGoodsConfirmation(99);
  ok(stored.items.length === 2 && stored.receiverName === 'Penerima Uji',
    '#5 goods tersimpan terbaca + baris rusak disanitasi');
  wa.__setSenderForTest(async () => true);
  const doneRes = wa.notifyTicketCompleted({
    ticket: { id: 99 }, techName: 'Teknisi Tujuh', extra: {} });
  ok(doneRes.whatsappQueued >= 2, '#5 WA selesai admin+pelanggan masuk antrean');
  const waRows = db.prepare(
    `SELECT recipient_role, message FROM tech_wa_notifications
      WHERE event_type LIKE 'ticket_completed%'`).all();
  ok(waRows.some(r => r.recipient_role === 'admin_ticket' &&
       r.message.includes('Konfirmasi barang:') &&
       r.message.includes('Modem x1') && r.message.includes('Kabel x2')),
    '#5 WA admin extra kosong tetap berisi goods tersimpan');
  ok(waRows.some(r => r.recipient_role === 'customer' &&
       r.message.includes('Barang diterima:') &&
       r.message.includes('Modem x1') &&
       r.message.includes('Diterima oleh: Penerima Uji')),
    '#5 WA pelanggan extra kosong tetap berisi goods + penerima');
  // Koreksi terbaru noGoods menang: goods lama tidak hidup lagi.
  db.prepare(`INSERT INTO tech_ticket_events
      (ticket_id, technician_id, event_type, note, metadata_json)
    VALUES (99, 7, 'goods_confirmation', 'Tidak ada barang diterima', ?)`)
    .run(JSON.stringify({ goodsConfirmation: [], receiverName: '',
      noGoods: true, source: 'legacy_ticket_update' }));
  ok(wa.storedGoodsConfirmation(99).items.length === 0,
    '#5 event goods terbaru (noGoods) menang atas goods lama');

  console.log('\n' + n + ' pemeriksaan putaran 23 teknisi lulus ' +
    '(lokal/statis, bukan HP asli).');
} finally {
  try { db.close(); } catch (_) {}
  fs.rmSync(dir, { recursive: true, force: true });
}
// Timer guard Telegram/WA fixture tidak menahan proses tes.
process.exit(0);
