'use strict';
/* Audit 32 TEKNISI/APK (9 temuan).
   Fungsional: util guard, ODP guard, serah stok dengan DB
   in-memory. Statis terikat sumber: gerbang absen, kick,
   darurat, foto/event, Add-WAN, WA selesai.
   BUKAN bukti HP/MikroTik/ACS asli. Tanpa build/upload/live.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit32-teknisi.test.js */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const guard = require('../utils/techAudit32Guard');
const installGuard = require('../utils/techInstallGuard');

function makeDb(schema) {
  const raw = new DatabaseSync(':memory:');
  raw.function('NOW_LOCAL', () => '2026-12-24 20:00:00');
  raw.exec(schema);
  return {
    raw,
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    pragma: () => {},
    transaction: (fn) => () => {
      raw.exec('BEGIN');
      try {
        const out = fn();
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    }
  };
}

// ── #1 pemetaan persis TR-069 ────────────────────────────────
test('#1 prefix MAC 6 karakter tidak mengenai pelanggan mana pun', () => {
  const db = makeDb(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
      area TEXT, pppoe_username TEXT, genieacs_tag TEXT, mac_address TEXT);
    INSERT INTO customers VALUES
      (1,'A','081','utara','user-a','TAG-A','AA:BB:CC:DD:EE:01'),
      (2,'B','082','selatan','user-b','TAG-B','AA:BB:CC:11:22:33'),
      (3,'C','083','utara','TAG-A','TAG-C','11:22:33:44:55:66');
  `);
  // OUI vendor sama untuk A+B: tag deviceId prefix ditolak.
  assert.strictEqual(
    guard.exactCustomerForDeviceTag(db, 'AABBCC-Product-Serial').customer, null);
  assert.strictEqual(
    guard.exactCustomerForDeviceTag(db, 'AABBCC-112233').customer, null,
    'bentuk OUI-serial bukan MAC utuh');
  // MAC utuh berbagai format mengenai pemiliknya persis.
  assert.strictEqual(
    guard.exactCustomerForDeviceTag(db, 'aa:bb:cc:dd:ee:01').customer.id, 1);
  assert.strictEqual(
    guard.exactCustomerForDeviceTag(db, 'AABBCCDDEE01').customer.id, 1);
  assert.strictEqual(
    guard.exactCustomerForDeviceTag(db, 'aabb.ccdd.ee01').customer.id, 1);
  // PPPoE persis tidak peka huruf.
  assert.strictEqual(
    guard.exactCustomerForDeviceTag(db, 'USER-B').customer.id, 2);
  // Tag A = PPPoE C: ambigu, ditolak.
  const amb = guard.exactCustomerForDeviceTag(db, 'TAG-A');
  assert.strictEqual(amb.customer, null);
  assert.strictEqual(amb.ambiguous, true);
  // Telepon/ID numerik bukan identitas perangkat.
  assert.strictEqual(guard.exactCustomerForDeviceTag(db, '081').customer, null);
  assert.strictEqual(guard.exactCustomerForDeviceTag(db, '1').customer, null);
});

// ── #2 gerbang absen ─────────────────────────────────────────
test('#2 variasi huruf/trailing slash tetap kena gerbang absen', () => {
  for (const p of ['/app/tech/tickets', '/APP/TECH/tickets',
    '/App/Tech/Tickets/', '/app//tech//tickets', '/app/./tech/tickets',
    '/app/tech/../tech/tickets', '/%61pp/tech/tickets',
    '/app%2Ftech%2Ftickets']) {
    const g = guard.techPathGate(p, 'GET');
    assert.strictEqual(g.isTechPath, true, p);
    assert.strictEqual(g.exempt, false, p + ' wajib absen');
  }
  for (const p of ['/app/tech/emergency', '/APP/TECH/EMERGENCY/',
    '/app/tech/sync/', '/app/tech/location/stop',
    '/app/tech/daily-report']) {
    assert.strictEqual(guard.techPathGate(p, 'POST').exempt, true, p);
  }
  // v188: chat tidak lagi bebas absen.
  assert.strictEqual(guard.techPathGate('/app/tech/chat', 'POST').exempt, false);
  assert.strictEqual(guard.techPathGate('/app/tech/chat', 'GET').exempt, false);
  assert.strictEqual(
    guard.techPathGate('/APP/TECH/monitoring/events', 'GET').exempt, true);
  assert.strictEqual(
    guard.techPathGate('/app/tech/monitoring/events', 'POST').exempt, false,
    'event monitoring hanya bebas untuk GET');
  assert.strictEqual(
    guard.techPathGate('/app/tech/attendance/checkin', 'POST').authOnly, false);
  assert.strictEqual(guard.techPathGate('/app/customer/profile', 'GET').isTechPath, false);
  assert.strictEqual(guard.techPathGate('/app/tech-summary', 'GET').isTechPath, false,
    'tech-summary bukan prefix tech/ (handler-nya sendiri checked-in)');
});

// ── #3 WiFi Add-WAN ──────────────────────────────────────────
test('#3 sandi kosong tidak membuka WiFi; terbuka hanya eksplisit', () => {
  const wifi = guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'RumahA', wifiPass24: '',
    wifiSsid5: 'RumahA-5G', wifiPass5: '   '
  });
  const { values } = guard.addWanWifiParamValues(
    { 1: {}, 5: {} }, wifi);
  assert.ok(values.every((v) => !/BeaconType|Encryption|Authentication/.test(v[0])),
    'tanpa sandi: tidak ada parameter keamanan yang disentuh');
  // Audit40 #8: slot {1:{},5:{}} Enable-nya tak terbaca, jadi
  // tiap band = SSID + Enable=true (dinyalakan+verifikasi),
  // tetap TANPA parameter keamanan. Bukan SSID saja lagi.
  assert.strictEqual(values.length, 4,
    'SSID+Enable 2,4+5GHz (Enable tak terbaca dinyalakan)');
  assert.deepStrictEqual(
    values.map((v) => v[0].split('.').slice(-2).join('.') + '=' + v[1]).sort(),
    ['1.Enable=true', '1.SSID=RumahA', '5.Enable=true',
     '5.SSID=RumahA-5G']);
  const proven = guard.addWanWifiParamValues(
    { 1: { Enable: { _value: true } },
      5: { Enable: { _value: true } } }, wifi);
  assert.strictEqual(proven.values.length, 2,
    'Enable terbukti menyala: hanya SSID 2,4+5GHz');
  assert.ok(proven.values.every((v) => v[0].endsWith('.SSID')));

  const open = guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'Terbuka', wifiOpen24: true
  });
  const openValues = guard.addWanWifiParamValues({ 1: {} }, open).values;
  assert.ok(openValues.some((v) => v[0].endsWith('BeaconType') && v[1] === 'None'),
    'terbuka eksplisit baru mengirim BeaconType None');

  const secured = guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'Aman', wifiPass24: 'sandi-aman-1'
  });
  assert.ok(guard.addWanWifiParamValues({ 1: {} }, secured).values
    .some((v) => v[0].endsWith('BeaconType') && v[1] === '11i'));

  assert.throws(() => guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'x'.repeat(33) }), /32 byte/);
  assert.throws(() => guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'é'.repeat(17) }), /32 byte/,
    'SSID dihitung byte, bukan karakter');
  assert.throws(() => guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'A', wifiPass24: 'pendek' }), /8-63/);
  assert.throws(() => guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'A', wifiPass24: 'x'.repeat(64) }), /8-63/);
  assert.throws(() => guard.validateAddWanWifi({
    configureWifi: true, wifiSsid24: 'A', wifiPass24: 'sandi-aman',
    wifiOpen24: true }), /bertentangan/);
  assert.throws(() => guard.validateAddWanWifi({
    configureWifi: true, wifiPass24: 'sandi-aman' }), /SSID.*wajib/);
});

// ── #4 Add-WAN tunggu semua + retry idempoten ────────────────
test('#4 task ditunggu semua, gagal dilaporkan, instance dipakai lagi', async () => {
  const order = [];
  const result = await guard.sendAddWanTasksSequential(async (payload) => {
    await new Promise((r) => setTimeout(r, 1));
    order.push(payload.label);
    if (payload.label === 'vendor') throw new Error('tidak didukung');
  }, [
    { label: 'inti', critical: true, payload: { label: 'inti' } },
    { label: 'vendor', payload: { label: 'vendor' } },
    { label: 'wifi', payload: { label: 'wifi' } }
  ]);
  assert.deepStrictEqual(order, ['inti', 'vendor', 'wifi'],
    'semua task benar-benar dikirim berurutan');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.partial, true);
  assert.deepStrictEqual(result.failed.map((f) => f.label), ['vendor']);

  const critical = await guard.sendAddWanTasksSequential(async () => {
    throw new Error('ACS menolak');
  }, [
    { label: 'inti', critical: true, payload: {} },
    { label: 'wifi', payload: {} }
  ]);
  assert.strictEqual(critical.partial, false);
  assert.strictEqual(critical.failed.length, 2,
    'inti gagal: sisanya dinyatakan tidak dikirim, bukan sukses');

  const wan = {
    1: { WANPPPConnection: { 1: { Username: { _value: 'lain' } } } },
    2: { WANPPPConnection: { 1: { Username: { _value: 'user-a' } } } },
    3: {}
  };
  assert.strictEqual(guard.findReusableWanInstance(wan,
    { mode: 'pppoe', pppoeUser: 'USER-A' }).instance, 2);
  assert.strictEqual(guard.findReusableWanInstance({ 1: wan[1], 3: {} },
    { mode: 'pppoe', pppoeUser: 'baru' }).instance, 3,
    'instance kosong setengah jadi dipakai lagi');
  assert.strictEqual(guard.findReusableWanInstance(
    { 2: { WANIPConnection: { 1: {
      ConnectionType: { _value: 'IP_Bridged' },
      VLANID: { _value: 200 } } } } },
    { mode: 'bridge', parsedVlan: 200 }).instance, 2);

  const flat = guard.flattenAddWanWorkflow({
    name: 'addObject',
    followup: [{ name: 'addObject', payload: {
      name: 'addObject',
      followup: [{ name: 'setParameterValues', payload: {
        name: 'setParameterValues',
        parameterValues: [[
          'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.{{wanDeviceInstance}}.WANPPPConnection.{{wanConnectionInstance}}.Enable',
          true, 'xsd:boolean']] } }]
    } }]
  }, 2, 1);
  assert.strictEqual(flat.length, 1);
  assert.ok(flat[0].payload.parameterValues[0][0].includes('WANConnectionDevice.2.'));
  assert.ok(!JSON.stringify(flat).includes('{{'));
});

// ── #6 ODP guard bersama ─────────────────────────────────────
test('#6 ODP penuh/port dobel ditolak, used_ports selaras, field teknisi terkunci', () => {
  const db = makeDb(`
    CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, olt_id INTEGER,
      pon_port TEXT, port_capacity INTEGER, used_ports INTEGER DEFAULT 0,
      lat TEXT, lng TEXT, description TEXT, node_kind TEXT DEFAULT 'odp',
      parent_type TEXT, parent_id INTEGER);
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
      odp_id INTEGER, pon_port TEXT, pppoe_username TEXT);
    CREATE TABLE ap_voucher_profiles (id INTEGER PRIMARY KEY,
      odp_id INTEGER, secret_name TEXT);
    INSERT INTO odps VALUES (1,'ODP-1',NULL,'PON1',2,99,'-7.1','108.1','','odp',NULL,NULL);
    INSERT INTO customers VALUES (1,'A',1,'1','user-a');
    INSERT INTO ap_voucher_profiles VALUES (1,1,'ap-voucher-1');
  `);
  // 1 pelanggan + 1 AP = penuh walau used_ports basi 99.
  assert.throws(() => installGuard.assertOdpSlotAvailable(db, 1, '2'), /penuh \(2\/2/);
  db.raw.exec('DELETE FROM ap_voucher_profiles');
  assert.throws(() => installGuard.assertOdpSlotAvailable(db, 1, '1'),
    /sudah dipakai/);
  const created = installGuard.createCustomerWithOdpGuard(db, 1, '2', () => {
    db.raw.prepare(
      "INSERT INTO customers VALUES (2,'B',1,'2','user-b')").run();
    return { lastInsertRowid: 2 };
  });
  assert.strictEqual(created.odpPortRecorded, true);
  assert.strictEqual(
    db.raw.prepare('SELECT used_ports FROM odps WHERE id=1').get().used_ports, 2,
    'used_ports diselaraskan ke hitungan nyata');
  // Balapan/gagal di tengah: transaksi batal utuh.
  db.raw.exec("UPDATE odps SET port_capacity=3 WHERE id=1");
  assert.throws(() => installGuard.createCustomerWithOdpGuard(db, 1, '3', () => {
    db.raw.prepare(
      "INSERT INTO customers VALUES (3,'C',1,'3','user-c')").run();
    throw new Error('gagal simpan');
  }), /gagal simpan/);
  assert.strictEqual(
    db.raw.prepare('SELECT COUNT(*) c FROM customers WHERE id=3').get().c, 0);

  const existing = { name: 'ODP-1', olt_id: null, pon_port: 'PON1',
    port_capacity: 3, lat: '-7.1', lng: '108.1', description: '' };
  assert.throws(() => installGuard.validateTechOdpUpdate(existing,
    { odp_port_capacity: 64 }), /tidak bisa diubah teknisi/);
  assert.throws(() => installGuard.validateTechOdpUpdate(existing,
    { odp_pon_port: 'PON2' }), /tidak bisa diubah teknisi/);
  const coord = installGuard.validateTechOdpUpdate(existing,
    { odp_lat: '-7.2', odp_lng: '108.2', odp_port_capacity: 3, odp_pon_port: 'PON1' });
  assert.strictEqual(coord.lat, '-7.2');
  assert.strictEqual(coord.port_capacity, 3);
});

// ── #8 serah stok sidik payload ──────────────────────────────
test('#8 clientTransferId sama isi beda = 409', () => {
  const db = makeDb(`
    CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE inventory_items (id INTEGER PRIMARY KEY, name TEXT,
      brand TEXT DEFAULT '', model TEXT DEFAULT '', unit TEXT DEFAULT 'pcs');
    CREATE TABLE inventory_stock (id INTEGER PRIMARY KEY, item_id INTEGER,
      serial_number TEXT, quantity INTEGER DEFAULT 0, condition TEXT DEFAULT 'new',
      location TEXT DEFAULT '', status TEXT DEFAULT 'available',
      holder_technician_id INTEGER, price INTEGER DEFAULT 0,
      supplier TEXT DEFAULT '', note TEXT DEFAULT '',
      updated_at DATETIME, created_at DATETIME DEFAULT (NOW_LOCAL()));
    CREATE TABLE inventory_logs (id INTEGER PRIMARY KEY, item_id INTEGER,
      stock_id INTEGER, type TEXT, quantity INTEGER DEFAULT 0,
      remaining_stock INTEGER DEFAULT 0, actor TEXT DEFAULT '',
      recipient TEXT DEFAULT '', reference_no TEXT DEFAULT '',
      note TEXT DEFAULT '', created_at DATETIME DEFAULT (NOW_LOCAL()));
    INSERT INTO technicians VALUES (1,'A',1),(2,'B',1);
    INSERT INTO inventory_items (id,name) VALUES (1,'Patchcore');
    INSERT INTO inventory_stock (id,item_id,quantity,status,holder_technician_id)
      VALUES (1,1,10,'with_technician',1);
  `);
  const transfers = require('../services/techStockTransferService')._withDb(db);
  transfers.ensureSchema();
  const first = transfers.create({ fromTechnicianId: 1, toTechnicianId: 2,
    note: 'besok', clientTransferId: 'tr-1',
    items: [{ itemId: 1, quantity: 3 }] });
  const retry = transfers.create({ fromTechnicianId: 1, toTechnicianId: 2,
    note: 'besok', clientTransferId: 'tr-1',
    items: [{ itemId: 1, quantity: 3 }] });
  assert.strictEqual(retry.duplicate, true);
  assert.strictEqual(retry.id, first.id);
  assert.throws(() => transfers.create({ fromTechnicianId: 1, toTechnicianId: 2,
    note: 'besok', clientTransferId: 'tr-1',
    items: [{ itemId: 1, quantity: 5 }] }),
  (e) => e.statusCode === 409 && /isi berbeda/.test(e.message));
});

// ── #9 RX/speedtest ──────────────────────────────────────────
test('#9 RX/speedtest terbaca dari field pengirim dan kolom tiket', () => {
  const fromExtra = guard.completionOpticalSpeed(
    { optical: { rxDbm: -21.5 }, speed: { downMbps: 48, upMbps: 19 } }, {});
  assert.strictEqual(fromExtra.rxDbm, -21.5);
  assert.strictEqual(fromExtra.downMbps, 48);
  const fromTicket = guard.completionOpticalSpeed({}, {
    optical_rx_dbm: -19, speedtest_down_mbps: 30, speedtest_up_mbps: 12 });
  assert.strictEqual(fromTicket.rxDbm, -19);
  assert.strictEqual(fromTicket.downMbps, 30);
  const wa = read('services/techWaNotifyService.js');
  assert.ok(wa.includes('completionOpticalSpeed(extra, ticket)'));
  assert.ok(wa.includes('Redaman RX:') && wa.includes('Speed: unduh'));
  assert.ok(!wa.includes('extra.optical.rx_dbm'),
    'pembaca snake_case lama yang tak pernah cocok sudah diganti');
});

// ── Wiring statis terikat sumber ─────────────────────────────
test('wiring: gerbang, TR-069, MikroTik, ODP, darurat, foto/event', () => {
  const api = read('routes/customerAPI.js');
  const tech = read('routes/techPortal.js');
  const acs = read('routes/acsPortal.js');

  assert.ok(api.includes('techAudit32.techPathGate(req.path, req.method)'),
    '#2 gerbang memakai normalisasi path');
  assert.ok(!api.includes('customerSvc.findCustomerByAny(tag)'),
    '#1 API tidak lagi memetakan tag dengan prefix MAC');
  assert.ok(!tech.includes('customerSvc.findCustomerByAny'),
    '#1 web/Add-WAN tidak lagi memetakan dengan prefix MAC');
  assert.ok(api.includes('exactCustomerForDeviceTag(db, tag).customer'),
    '#1 penerima WA API pemetaan persis');
  assert.ok(tech.includes('exactCustomerForDeviceTag(db, tag).customer'),
    '#1 penerima WA web pemetaan persis');

  assert.ok(api.includes('techPppoeRouters()') &&
    api.includes('installPppoeRouters('),
    '#5 daftar router teknisi hanya PPPoE aktif');
  assert.ok(api.includes('getVerifiedPppoeSessionsSnapshot([routerId])'),
    '#5 snapshot sesi per router terpilih');
  assert.ok(api.includes('DIPAKSA router pelanggan'),
    '#5 kick memaksa router pelanggan');
  assert.ok(api.includes('techPppoeRouters().map((r) => ({ id: r.id, name: r.name }))'),
    '#5 cek jaringan tanpa router_id hanya PPPoE aktif');

  assert.ok(api.includes('createCustomerWithOdpGuard') &&
    tech.includes('createCustomerWithOdpGuard'),
    '#6 guard ODP transaksi bersama web+API');
  assert.ok(tech.includes('validateTechOdpUpdate'),
    '#6 update_odp teknisi hanya koordinat');

  assert.ok(api.includes('content:${contentHash}') &&
    api.includes('payloadFingerprint({') &&
    api.includes('recorded: true'),
    '#7 dedupe darurat meng-hash isi dan grup selalu tercatat');
  assert.ok(api.includes("assertSameClientPayload(stored, incoming, 'clientPhotoId')") &&
    api.includes("assertSameClientPayload(stored, incoming, 'clientEventId')") &&
    api.includes("'clientTicketId'"),
    '#8 foto/event/tiket sidik payload 409');

  for (const [name, src] of [['tech', tech], ['acs', acs]]) {
    assert.ok(src.includes('validateAddWanWifi(req.body'),
      `#3 ${name} Add-WAN memvalidasi WiFi server`);
    assert.ok(src.includes('sendAddWanTasksSequential'),
      `#4 ${name} Add-WAN menunggu semua task`);
    assert.ok(src.includes('findReusableWanInstance'),
      `#4 ${name} Add-WAN retry memakai instance sama`);
    assert.ok(!src.includes("parameterValues: [pv]\n            }, config).catch"),
      `#4 ${name} tidak ada lagi kirim vendor tanpa await ditelan`);
  }
});
