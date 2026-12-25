// Sisa TEKNISI 2026-12-24: tiket open/pending/dobel, selfie absen
// anti-pakai-ulang, privasi peta/topologi, barang, laporan harian,
// chat template/dobel, monitoring cari/filter/basi/UPS/null/istilah.
// Fixture DB memori + util murni + pemeriksaan statis APK/web.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) pass++;
  else { fail++; console.log('FAIL', name); }
}
function throwsWith(fn, part) {
  try { fn(); return false; } catch (e) { return String(e.message).includes(part); }
}

// ── Fixture DB memori untuk techService + selfie ──
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT, name TEXT,
    phone TEXT, area TEXT, password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    address TEXT, area TEXT);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER,
    technician_id INTEGER, status TEXT, created_at TEXT, updated_at TEXT,
    completed_at TEXT);
  CREATE TABLE attendance (id INTEGER PRIMARY KEY, employee_type TEXT,
    employee_id INTEGER, check_in_photo_sha256 TEXT DEFAULT '',
    check_out_photo_sha256 TEXT DEFAULT '',
    check_in_photo_captured_at TEXT DEFAULT '',
    check_out_photo_captured_at TEXT DEFAULT '');
  INSERT INTO technicians VALUES (1,'tech1','Teknisi Satu','','', 'x',1);
  INSERT INTO customers VALUES (10,'Pelanggan A','0812','Jl A','Area1');
  INSERT INTO tickets VALUES
    (1,10,NULL,'open','2026-12-24 08:00:00','2026-12-24 08:00:00',NULL),
    (2,10,1,'open','2026-12-24 08:01:00','2026-12-24 08:01:00',NULL),
    (3,NULL,1,'in_progress','2026-12-24 08:02:00','2026-12-24 08:02:00',NULL),
    (4,10,1,'pending','2026-12-24 08:03:00','2026-12-24 08:03:00',NULL),
    (5,10,1,'resolved','2026-12-23 08:00:00','2026-12-24 09:00:00','2026-12-24 09:00:00'),
    (6,10,1,'closed','2026-12-22 08:00:00','2026-12-23 09:00:00','2026-12-23 09:00:00'),
    (7,10,2,'open','2026-12-24 08:04:00','2026-12-24 08:04:00',NULL);
`);
const dbPath = require.resolve('../config/database');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
const techSvc = require('../services/techService');
const stats = techSvc.getTechStats(1);
check('stats assigned = open+proses+pending', stats.assigned === 3);
check('stats pending terhitung', stats.pending === 1);
check('stats resolved+closed', stats.resolved === 2);
check('stats pool hanya tanpa pemilik', stats.open === 1);
const assignedIds = techSvc.getAssignedTickets(1).map(t => t.id);
check('assigned berisi open/proses/pending tanpa customer tetap tampil',
  JSON.stringify(assignedIds) === JSON.stringify([3, 4, 2]));
const poolIds = techSvc.getOpenTickets(1).map(t => t.id);
check('pool tidak dobel dengan assigned', JSON.stringify(poolIds) === '[1]');
check('resolved berisi resolved+closed',
  JSON.stringify(techSvc.getResolvedTickets(1).map(t => t.id)) === '[5,6]');

// ── Selfie absen ──
const selfie = require('../utils/attendanceSelfie');
const now = Date.parse('2026-12-24T10:00:00+07:00');
check('selfie segar akun sama lolos',
  selfie.validateSelfieMeta({ capturedAt: now - 60_000, photoAccountId: 1, accountId: 1, nowMs: now })
    .capturedAtText === '2026-12-24 09:59:00');
check('selfie 12 jam ditolak langsung', throwsWith(() =>
  selfie.validateSelfieMeta({ capturedAt: now - 12 * 3600_000, photoAccountId: 1, accountId: 1, nowMs: now }),
  'lebih dari 15 menit'));
check('selfie akun lain ditolak', throwsWith(() =>
  selfie.validateSelfieMeta({ capturedAt: now, photoAccountId: 2, accountId: 1, nowMs: now }),
  'milik akun lain'));
check('selfie tanpa waktu ditolak', throwsWith(() =>
  selfie.validateSelfieMeta({ capturedAt: '', photoAccountId: 1, accountId: 1, nowMs: now }),
  'tidak terbaca'));
check('selfie masa depan ditolak', throwsWith(() =>
  selfie.validateSelfieMeta({ capturedAt: now + 3600_000, photoAccountId: 1, accountId: 1, nowMs: now }),
  'masa depan'));
db.prepare(`INSERT INTO attendance (employee_type, employee_id,
  check_in_photo_sha256, check_in_photo_captured_at)
  VALUES ('technician', 1, 'hash-sama', '2026-12-24 09:59:00')`).run();
check('hash selfie sama ditolak akun lain juga', throwsWith(() =>
  selfie.assertSelfieNotReused(db, { sha256: 'hash-sama', capturedAtText: '2026-12-24 10:00:00',
    employeeType: 'technician', employeeId: 2 }), 'sudah pernah dipakai'));
check('cap waktu sama ditolak walau hash beda', throwsWith(() =>
  selfie.assertSelfieNotReused(db, { sha256: 'hash-lain', capturedAtText: '2026-12-24 09:59:00',
    employeeType: 'technician', employeeId: 1 }), 'waktu ambil yang sama'));

// ── Privasi peta/monitoring ──
const priv = require('../utils/techMapPrivacy');
const cust = priv.safeTechMapCustomer({
  id: 10, name: 'A', phone: '0812', address: 'Jl', area: 'Area1',
  status: 'active', pppoe_username: 'userA', lat: -7, lng: 109,
  package_name: 'Paket 20', package_price: 150000, unpaid_amount: 300000,
  unpaid_count: 2, nik: '1234567890', password: 'rahasia',
  pppoe_password: 'rahasia2', birth_date: '1990-01-01'
});
const custJson = JSON.stringify(cust);
check('peta teknisi tanpa nominal/NIK/password',
  !/150000|300000|1234567890|rahasia|package_price|unpaid|nik|birth/.test(custJson));
check('peta teknisi tetap operasional', cust.name === 'A' && cust.pppoe_username === 'userA');
const ap = priv.safeTechApItem({
  profileId: 7, secretName: 'AP-SECRET-004', displayName: 'AP-SECRET-004',
  locationName: '', status: 'online', sales: { total: 999000 },
  notes: 'catatan', latitude: -7, longitude: 109
}, 0);
check('AP teknisi tanpa secret/nominal',
  !JSON.stringify(ap).includes('AP-SECRET-004') && !JSON.stringify(ap).includes('999000'));
check('AP teknisi nama umum + kunci buram', ap.displayName === 'AP Voucher 1' && ap.secretName === 'ap-7');
const apLoc = priv.safeTechApItem({
  profileId: 8, secretName: 'AP-SECRET-005', displayName: 'AP-SECRET-005',
  locationName: 'Dusun Krajan', status: 'online'
}, 1);
check('AP teknisi nama lokasi dipertahankan', apLoc.displayName === 'Dusun Krajan');
const settings = priv.safeTechMapSettings({
  company_name: 'GOBES NET', office_lat: '-7', telegram_token: 'TOKEN',
  qris_payload: 'QRIS', webhook_secret: 'HOOK'
});
check('settings teknisi minimum', !/TOKEN|QRIS|HOOK/.test(JSON.stringify(settings)));
const mon = priv.scrubTechMonitoring({
  apVoucher: { items: [{ profileId: 7, secretName: 'AP-SECRET-004',
    displayName: 'AP-SECRET-004', locationName: 'Krajan', sales: { total: 1 } }] },
  modem: { weakList: [
    { displayLabel: 'AP Krajan • AP-SECRET-004', secret: 'AP-SECRET-004', apLocation: 'Krajan' },
    { displayLabel: 'Pelanggan A • userA', secret: 'userA' }
  ] },
  counts: { pppoeSecrets: { online: 3, total: 5 } }
});
const monJson = JSON.stringify(mon);
check('monitoring tanpa secret AP', !monJson.includes('AP-SECRET-004'));
check('monitoring label AP bersih', mon.modem.weakList[0].displayLabel === 'AP Krajan');
check('monitoring akun pelanggan + hitungan tetap',
  mon.modem.weakList[1].secret === 'userA' && mon.counts.pppoeSecrets.online === 3);

// ── Statis server ──
const api = read('routes/customerAPI.js');
check('bucket ditugaskan+pending server',
  api.includes("ditugaskan: q(`${mine} AND t.status = 'open'") &&
  api.includes("pending: q(`${mine} AND t.status = 'pending'"));
check('count pending server', api.includes("pending: count(`${mine} AND t.status = 'pending'`"));
check('topologi connect/path admin saja',
  api.includes("'/app/map/topology/connect', express.json(), appTopologyPost(true,") &&
  api.includes("'/app/map/topology/path', express.json(), appTopologyPost(true,"));
check('canEditTopology admin/root saja',
  api.includes("canEditTopology: payload.role === 'admin' || payload.role === 'root'"));
check('peta data allowlist', api.includes('techMapPrivacy.safeTechMapCustomers(customerSvc.getAllCustomers() || [])'));
check('selfie server cek waktu+akun+hash',
  api.includes('attendanceSelfie.validateSelfieMeta') &&
  api.includes('attendanceSelfie.assertSelfieNotReused') &&
  api.includes('photoSha256: selfie.sha256'));
check('barang received tanpa bawaan menyala',
  api.includes('g?.checked ?? false') && !api.includes('g?.checked ?? true'));
check('monitoring scrub secret', api.includes('techMapPrivacy.scrubTechMonitoring(data)'));
const bridge = read('views/admin/partials/app_map_bridge.ejs');
check('bridge sembunyikan edit kabel teknisi',
  bridge.includes("'Mode Edit Kabel'") && bridge.includes('canEdit'));
const portal = read('routes/techPortal.js');
check('peta web teknisi allowlist',
  portal.includes('techMapPrivacy.safeTechMapCustomers(customerSvc.getAllCustomers())'));
check('selfie web dicek server', portal.includes('validateWebSelfie(req, techId)'));

// ── Statis APK ──
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/ui/tech/' + p);
const home = kt('TechHomeFragment.kt');
check('home pending bisa dilanjutkan',
  home.includes('task.status == "open" || task.status == "pending"') &&
  home.includes('MENUNGGU (PENDING)'));
check('home anti-dobel pool', home.includes('allOpenTasks.removeAll { it.id in assignedIds }'));
const ops = kt('TechOpsFragment.kt');
check('ops bucket pending+ditugaskan',
  ops.includes('addAll(data.optJSONArray("pending"), "pending")') &&
  ops.includes('addAll(data.optJSONArray("ditugaskan"), "ditugaskan")'));
check('ops label menunggu', ops.includes('"Menunggu (pending) — bisa dilanjutkan"'));
check('barang reset antar pelanggan/tiket',
  ops.includes('resetGoodsDraftFields()') &&
  (ops.match(/resetGoodsDraftFields\(\)/g) || []).length >= 3);
check('nama penerima tidak terisi sendiri',
  !ops.includes('receiverNameDraft = str(customer, "name"') &&
  !ops.includes('.ifEmpty { str(task, "customer_name", "name") }'));
check('centang barang mulai kosong + reset sesudah tambah',
  ops.includes('private var goodsReceivedDraft = false') &&
  ops.includes('goodsReceivedDraft = false\n                    noGoodsDraft = false'));
check('nama penerima ditanyakan sekali',
  (ops.match(/input\("Nama penerima/g) || []).length === 1);
check('laporan selesai hari ini',
  ops.includes('"Selesai hari ini: $selesaiHariIni') &&
  ops.includes('raw.take(10) == todayKey') &&
  !ops.includes('val selesai = c("selesai"'));
check('draft laporan per akun+tanggal', ops.includes('dailyDraftKey("daily_obstacles")'));
const custChatAt = ops.indexOf('Chat Pelanggan (admin bisa melihat)');
const tplAt = ops.indexOf('Template balasan sopan — ketuk');
const adminChatAt = ops.indexOf('Chat Admin (server)');
check('template hanya di chat pelanggan',
  custChatAt >= 0 && tplAt > custChatAt && adminChatAt > tplAt &&
  (ops.match(/Template balasan sopan — ketuk/g) || []).length === 1);
check('chat guard anti-dobel',
  ops.includes('if (sendingCustomerChat) return@btn') &&
  ops.includes('if (sendingAdminChat) return@btn'));
const att = kt('TechAttendanceFragment.kt');
check('selfie cache per akun 15 menit',
  att.includes('tech_attendance_selfie_${selfieAccountId()}') &&
  att.includes('15 * 60_000L') && !att.includes('12 * 60 * 60_000L'));
check('selfie kirim waktu+akun',
  att.includes('put("photoCapturedAt", capturedSelfieAtMs)') &&
  att.includes('put("photoAccountId", capturedSelfieAccountId)'));
const monKt = kt('TechMonitorFragment.kt');
check('monitoring filter belum diketahui', monKt.includes('"unknown" to "⚪ Belum diketahui"'));
check('monitoring cari AP/voucher/OLT/offline/flapping',
  monKt.includes('matchedAp') && monKt.includes('voucherRoutersShown') &&
  monKt.includes('oltsShown') && monKt.includes('matchedOffline') &&
  monKt.includes('matchedFlap'));
check('monitoring data basi berlabel',
  monKt.includes('Data basi: pembaruan terakhir gagal') &&
  monKt.includes('trafik basi sejak') && monKt.includes('Data OLT basi'));
check('UPS belum terbaca bukan PLN normal',
  monKt.includes('status PLN belum terbaca') &&
  !monKt.includes('ups.optBoolean("online", true)'));
check('monitoring istilah mudah',
  !monKt.includes('🔐 Secret') && !monKt.includes('Uptime ${') &&
  monKt.includes('Akun PPPoE') && monKt.includes('Sudah hidup'));
check('monitoring cari user luas',
  monKt.includes('clean(u, "phone", "")') && monKt.includes('clean(u, "ponPort", "")'));

console.log(`teknisi-sisa-20261224: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
