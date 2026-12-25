'use strict';
/* Audit putaran 29 TEKNISI (7 temuan).
   1) upsertPppoeSecret tidak ada: pasang baru selalu gagal di
      MikroTik; password kosong diam-diam 123456; install_date
      UTC (dini hari WIB = kemarin).
   2) Echo tiket APK/server tidak cocok (take data.ticketId vs
      APK data.id; update tanpa echo) -> sukses tampil gagal.
   3) Update tiket web menimpa foto/catatan lama jadi kosong.
   4) Antrean: 403 per operasi menghentikan batch + retry tanpa
      batas, membekukan seluruh antrean.
   5) AddWAN membuat secret sebelum device dicek; retry
      terkunci duplikat.
   6) Comment secret hilang (create membuang, daftar membuang).
   7) Password WiFi: modem trim, WA mentah ber-spasi, panjang
      dicek sebelum trim.
   Fungsional: plan upsert, techService.updateTicketStatus
   (DB in-memory), normalizeWifiPassword, cermin keputusan
   antrean/echo. Sisanya statis terikat sumber. Kotlin statis,
   BUKAN HP/MikroTik asli. Tanpa build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

// ── DB in-memory + stub sebelum service dimuat ───────────────
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 18:00:00');
rawDb.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, name TEXT, phone TEXT, area TEXT, is_active INTEGER);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER,
    technician_id INTEGER, status TEXT, technician_notes TEXT,
    photos TEXT, photo_metadata TEXT, checklist_json TEXT,
    completed_at TEXT, updated_at TEXT);
  INSERT INTO technicians VALUES (1,'tek','pw','Tek','08','',1);
  INSERT INTO customers VALUES (1,'Pelanggan','utara');
  INSERT INTO tickets VALUES (10,1,1,'in_progress','catatan lama',
    '["/uploads/tickets/lama.jpg"]',
    '[{"filename":"lama.jpg"}]',NULL,NULL,'2026-12-24 10:00:00');
`);
const db = { prepare: sql => rawDb.prepare(sql),
  exec: sql => rawDb.exec(sql), pragma: () => {} };
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/logger.js', { logger: {
  warn() {}, info() {}, error() {}, debug() {} } });
stub('config/settingsManager.js', {
  getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date() });
stub('services/auditTrailService.js', {});
stub('config/genieacs.js', { getAllACSServers: () => [],
  createAxiosInstance: () => ({}), getACSServer: () => null });

// ── #1/#6 fungsional rencana upsert secret ───────────────────
const mikrotik = require('../services/mikrotikService');
ok(typeof mikrotik.upsertPppoeSecret === 'function',
  '#1 upsertPppoeSecret ada dan diekspor');
const plan = mikrotik._internals.planPppoeSecretUpsert;
{
  const create = plan([], { name: 'baru', password: 'rahasia1',
    profile: 'Paket-20Mbps', comment: 'Pelanggan #9: Baru' });
  ok(create.action === 'create' && create.payload.name === 'baru' &&
     create.payload.service === 'pppoe' &&
     create.payload.password === 'rahasia1' &&
     create.payload.comment === 'Pelanggan #9: Baru',
    '#1/#6 secret belum ada -> create lengkap termasuk comment');
  const retry = plan([{ '.id': '*1', name: 'BARU', service: 'pppoe',
      comment: 'comment lama' }],
    { name: 'baru', password: 'rahasia1', profile: 'Paket-20Mbps' });
  ok(retry.action === 'update' && retry.id === '*1' &&
     !('name' in retry.payload) && !('comment' in retry.payload),
    '#5 retry secret sudah ada -> update id sama, comment lama tidak dihapus');
  const keepPass = plan([{ '.id': '*2', name: 'lama', service: 'any' }],
    { name: 'lama', password: '', profile: 'Paket-10Mbps' });
  ok(keepPass.action === 'update' && !('password' in keepPass.payload),
    '#1 update password kosong = password lama tetap, bukan 123456');
  assert.throws(() => plan([], { name: 'x', password: '' }),
    /Password PPPoE wajib/); n++;
  console.log('ok - #1 secret baru tanpa password ditolak jujur');
  const hotspotOnly = plan([{ '.id': '*3', name: 'sama', service: 'hotspot' }],
    { name: 'sama', password: 'rahasia2' });
  ok(hotspotOnly.action === 'create',
    '#1 secret hotspot senama tidak dianggap secret PPPoE');
  const cleared = plan([{ '.id': '*4', name: 'c', service: 'pppoe' }],
    { name: 'c', password: 'rahasia3', comment: '  ' });
  ok(cleared.payload.comment === '',
    '#6 comment eksplisit kosong memang mengosongkan (bukan hilang diam-diam)');
}

// ── #1 statis pasang baru ────────────────────────────────────
{
  const api = read('routes/customerAPI.js');
  const seg = api.slice(api.indexOf("router.post('/app/tech/customers/create'"),
    api.indexOf("router.post('/app/tech/customers/create'") + 7000);
  ok(seg.includes('mikrotikService.upsertPppoeSecret(customerData.router_id'),
    '#1 pasang baru memakai upsertPppoeSecret yang kini ada');
  ok(seg.includes('Password PPPoE wajib diisi bila username PPPoE diisi') &&
     seg.includes("pppoePasswordTech === '123456'") &&
     !seg.includes("|| '123456'"),
    '#1 password kosong/123456 ditolak, tidak diam-diam dibuatkan');
  ok(seg.includes('install_date: techTodayLocal()') &&
     !seg.includes('install_date: new Date().toISOString()'),
    '#1 install_date tanggal lokal WIB, bukan UTC');
  ok(!api.includes("pppoe_password: String(pppoe_password || '123456')") &&
     !api.includes("existing.pppoe_password || '123456'"),
    '#1 sapu kelas: admin create/update tidak lagi fallback 123456');
  const custSvc = read('services/customerService.js');
  ok(custSvc.includes('function todayLocalYmd()') &&
     !custSvc.includes('new Date().toISOString().slice(0, 10)'),
    '#1 sapu kelas: baseDate prepaid customerService tanggal lokal');
}

// ── #2 echo tiket server + APK ───────────────────────────────
{
  const api = read('routes/customerAPI.js');
  const takeSeg = api.slice(api.indexOf("router.post('/app/tech/tickets/take'"),
    api.indexOf("router.post('/app/tech/tickets/update'"));
  ok(takeSeg.includes('ticketId: taken ? Number(taken.id) : ticketId') &&
     takeSeg.includes('data: { id: taken ? Number(taken.id) : ticketId') &&
     takeSeg.includes('status: taken ? taken.status'),
    '#2 take menggemakan ticketId/status level atas + data.id/data.ticketId');
  const updSeg = api.slice(api.indexOf("router.post('/app/tech/tickets/update'"),
    api.indexOf("router.post('/app/tech/tickets/update'") + 4500);
  ok(updSeg.includes('ticketId: updatedTicket ? Number(updatedTicket.id) : ticketId') &&
     updSeg.includes('status: updatedTicket ? updatedTicket.status : status') &&
     updSeg.includes('clientRequestId'),
    '#2 update menggemakan ticketId/status/clientRequestId dari baris tersimpan');
  // Cermin persis pembacaan echo APK (TechHomeFragment).
  const echoId = json => json.ticketId ??
    json.data?.ticketId ?? json.data?.id ?? null;
  ok(echoId({ ticketId: 10, status: 'in_progress',
       data: { id: 10, ticketId: 10, status: 'in_progress' } }) === 10 &&
     echoId({ data: { ticketId: 10 } }) === 10 &&
     echoId({ data: { id: 10 } }) === 10,
    '#2 bentuk echo server baru + lama terbaca APK');
  const home = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
  ok((home.match(/json\.optJSONObject\("data"\), "ticketId"/g) || []).length >= 2,
    '#2 APK take+update membaca data.ticketId sebagai cadangan');
}

// ── #3 fungsional update tiket tidak menghapus foto/catatan ──
{
  const techSvc = require('../services/techService');
  techSvc.updateTicketStatus(10, 1, 'pending', {});
  let row = rawDb.prepare('SELECT * FROM tickets WHERE id=10').get();
  ok(row.status === 'pending' && row.technician_notes === 'catatan lama' &&
     row.photos === '["/uploads/tickets/lama.jpg"]',
    '#3 update status tanpa catatan/foto: lama utuh');
  techSvc.updateTicketStatus(10, 1, 'in_progress',
    { notes: '', photos: '[]', photoMetadata: '[]' });
  row = rawDb.prepare('SELECT * FROM tickets WHERE id=10').get();
  ok(row.technician_notes === 'catatan lama' &&
     JSON.parse(row.photos).length === 1 &&
     JSON.parse(row.photo_metadata).length === 1,
    '#3 kiriman kosong eksplisit (web lama) tidak menghapus lama');
  techSvc.updateTicketStatus(10, 1, 'in_progress', {
    notes: 'catatan baru',
    photos: JSON.stringify(['/uploads/tickets/lama.jpg',
      '/uploads/tickets/baru.jpg']),
    photoMetadata: JSON.stringify([{ filename: 'lama.jpg' },
      { filename: 'baru.jpg' }]) });
  row = rawDb.prepare('SELECT * FROM tickets WHERE id=10').get();
  ok(row.technician_notes === 'catatan baru' &&
     JSON.stringify(JSON.parse(row.photos)) ===
       JSON.stringify(['/uploads/tickets/lama.jpg',
         '/uploads/tickets/baru.jpg']) &&
     JSON.parse(row.photo_metadata).length === 2,
    '#3 catatan baru tersimpan; foto/metadata digabung unik, lama tidak hilang');
  const web = read('routes/techPortal.js');
  ok(!web.includes("notes: notes || '',\n      photos: JSON.stringify(photoPaths)"),
    '#3 web tidak lagi mengirim notes/photos kosong sebagai penimpa');
}

// ── #4 antrean 403 per operasi ───────────────────────────────
{
  // Cermin persis keputusan TechOpsSupport.kt.
  const decide = ({ effectiveCode, opError, resultOk, type }) => {
    const auth403 = effectiveCode === 403 &&
      opError.includes('Hanya Teknisi atau Admin');
    const perOp403 = effectiveCode === 403 && !auth403 &&
      (resultOk || type === 'direct');
    const stopBatch = (effectiveCode === 401 ||
      effectiveCode === 408 || effectiveCode === 429 ||
      (effectiveCode === 403 && !perOp403));
    return { perOp403, stopBatch, blocked: perOp403 };
  };
  ok(JSON.stringify(decide({ effectiveCode: 403,
       opError: 'Tiket ini ditugaskan ke teknisi lain.',
       resultOk: true, type: 'ticket_event' })) ===
     JSON.stringify({ perOp403: true, stopBatch: false, blocked: true }),
    '#4 403 per operasi sync: blocked terbuka, batch tidak berhenti');
  ok(decide({ effectiveCode: 403, opError: 'Di luar wilayah tugas',
       resultOk: false, type: 'direct' }).blocked === true,
    '#4 403 direct per operasi: blocked, antrean lain jalan');
  ok(decide({ effectiveCode: 403,
       opError: 'Akses ditolak: Hanya Teknisi atau Admin',
       resultOk: false, type: 'direct' }).stopBatch === true,
    '#4 403 peran sesi: batch berhenti (login ulang), bukan blocked');
  ok(decide({ effectiveCode: 401, opError: 'Token tidak valid',
       resultOk: false, type: 'ticket_event' }).stopBatch === true,
    '#4 401 sesi tetap menghentikan batch');
  ok(decide({ effectiveCode: 403, opError: 'Offline sync hanya teknisi',
       resultOk: false, type: 'ticket_event' }).stopBatch === true,
    '#4 403 HTTP endpoint sync (bukan per operasi) tetap berhenti');
  const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsSupport.kt');
  ok(kt.includes('val perOp403 = effectiveCode == 403 && !auth403') &&
     kt.includes('(effectiveCode == 403 && !perOp403)') &&
     kt.includes('Antrean ini ditahan agar antrean lain tetap jalan'),
    '#4 Kotlin memakai keputusan perOp403 + penjelasan Coba Lagi/hapus');
}

// ── #5 AddWAN: device dulu, baru secret upsert ───────────────
for (const [file, label] of [['routes/techPortal.js', 'teknisi'],
    ['routes/acsPortal.js', 'admin ACS']]) {
  const src = read(file);
  const start = src.indexOf("router.post('/api/add-wan/:deviceId'");
  const seg = src.slice(start, start + 9000);
  const deviceCheck = seg.indexOf("'CPE/Device tidak ditemukan di GenieACS'");
  const upsertAt = seg.indexOf('upsertPppoeSecret');
  ok(start >= 0 && deviceCheck > 0 && upsertAt > deviceCheck,
    `#5 AddWAN ${label}: secret dibuat SESUDAH device terbukti ada`);
  ok(!seg.slice(0, deviceCheck).includes('createPppoeSecret') &&
     !seg.includes('createPppoeSecret'),
    `#5 AddWAN ${label}: tidak ada create secret sebelum device / duplikat retry`);
}

// ── #6 comment secret utuh ujung ke ujung ────────────────────
{
  const svc = read('services/mikrotikService.js');
  ok(svc.includes("comment: r.comment || ''") &&
     svc.includes('disabled,service,comment,caller-id'),
    '#6 daftar secret membawa comment (getPppoeUsers + proplist)');
  ok(svc.includes('secretData.comment = String(comment).trim()'),
    '#6 createPppoeSecret menulis comment ke MikroTik');
  const api = read('routes/customerAPI.js');
  ok(api.includes("profile: profile || 'default', comment, routerId:"),
    '#6 endpoint create secret meneruskan comment dari APK');
}

// ── #7 password WiFi kanonis ─────────────────────────────────
{
  const device = require('../services/customerDeviceService');
  ok(device.normalizeWifiPassword('  sandi123  ') === 'sandi123' &&
     device.normalizeWifiPassword('\tsandi 123\n') === 'sandi 123' &&
     device.normalizeWifiPassword('  abc12  ').length === 5,
    '#7 kanonis: spasi pinggir dibuang, spasi tengah tetap, panjang sesudah trim');
  for (const file of ['routes/customerAPI.js', 'routes/techPortal.js',
      'routes/adminPortal.js', 'routes/acsPortal.js']) {
    ok(read(file).includes('customerDevice.normalizeWifiPassword(req.body.password)'),
      `#7 ${file} validasi/modem/WA memakai nilai kanonis yang sama`);
  }
  ok(read('services/adminAiTools.js')
       .includes('normalizeWifiPassword(args.newPassword)') &&
     read('services/telegramBot.js')
       .includes('normalizeWifiPassword(match[2])'),
    '#7 sapu kelas: AI admin + bot Telegram kanonis yang sama');
  const api = read('routes/customerAPI.js');
  ok(!api.includes('updatePassword(tag, password.trim())'),
    '#7 tidak ada lagi trim terpisah modem vs WA mentah');
  const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechTr069Fragment.kt');
  ok((kt.match(/etPass\.text\.toString\(\)\.trim\(\)/g) || []).length === 2 &&
     !kt.includes('spasi dihitung'),
    '#7 APK trim dulu baru hitung 8-63 (kedua jalur tombol)');
}

console.log(`\nSEMUA LULUS audit29 teknisi (${n} pemeriksaan). ` +
  'Fungsional lokal + statis; Kotlin/MikroTik/HP asli belum terbukti.');
