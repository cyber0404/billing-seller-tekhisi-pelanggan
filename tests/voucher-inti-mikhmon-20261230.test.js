'use strict';
/* Inti voucher Mikhmon 2026-12-30 (keputusan Imam: patokan
   Mikhmon, sisanya mengikuti, jangan terlalu jauh):
   1) fondasi rem/remc/ntc dijaga SERVER, bukan hanya browser;
   2) scheduler monitor yatim dibersihkan di addHotspotUser
      (semua jalur satuan ikut), batch tidak dobel bersih;
   3) piutang legacy settled_amount tanpa ledger tidak ditagih
      dobel;
   4) generate gagal: missing belum terpakai ikut dibuat ulang,
      penanda idempotency API dilepas finally.
   Cari Kode saling cek antar-seller keputusan Imam.
   Fixture fiktif lokal; tanpa live/pembayaran/MikroTik asli.
   Jalankan: node --test tests/voucher-inti-mikhmon-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { guardHotspotProfileFoundation, hasMikhmonFoundation } =
  require('../utils/mikhmonParser');
const worker = require('../utils/voucherBatchWorker');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}

const REMC_ASLI = ':put (",remc,2000,7h,2500,,Disable,");'
  + ' {:local date [/system clock get date];'
  + ' :local month [:pick $date 0 3]; :local year [:pick $date 7 11];'
  + ' :local comment [/ip hotspot user get [find where name="$user"] comment];'
  + ' :local ucode [:pick $comment 0 2];'
  + ' :if ($ucode="vc" or $ucode="up" or $comment="") do={'
  + ' /sys sch add name="$user" disabled=no start-date=$date interval="7h"'
  + ' on-event="/ip hotspot user remove [find where name=\\"$user\\"];'
  + ' /ip hotspot active remove [find where user=\\"$user\\"];'
  + ' /ip hotspot cookie remove [find where user=\\"$user\\"];'
  + ' /system scheduler remove [find where name=\\"$user\\"]";'
  + ' :delay 2s; :local exp [/sys sch get [find where name="$user"] next-run];'
  + ' /ip hotspot user set comment=$exp [find where name="$user"];'
  + ' :local address $"address"; :local mac $"mac-address";'
  + ' :local time [/system clock get time];'
  + ' /system script add name="$date-|-$time-|-$user-|-2500-|-$address-|-$mac-|-7h-|-7-Jam-|-$comment"'
  + ' owner="$month$year" source=$date comment=mikhmon; } }';
const REM_ASLI = REMC_ASLI.replace(',remc,', ',rem,')
  .replace(/ \/system script add[^;]+;/, '');
const NTC_ASLI = ':put (",ntc,0,1d,0,,Disable,");'
  + ' {:local date [/system clock get date];'
  + ' :local time [/system clock get time]; :local uptime (1d);'
  + ' [/system scheduler add disabled=no interval=$uptime name=$user'
  + ' on-event="[/ip hotspot user set limit-uptime=1s [find where name=$user]];'
  + '[/ip hotspot active remove [find where user=$user]];'
  + '[/sys sch re [find where name=$user]]"'
  + ' start-date=$date start-time=$time]; }';
const REMC = REMC_ASLI;
const REM = REM_ASLI;
const NTC = NTC_ASLI;
const CUSTOM = ':log info "halo";';

test('fondasi server: profil baru tanpa fondasi ditolak', () => {
  assert.equal(hasMikhmonFoundation(REMC), true);
  assert.equal(hasMikhmonFoundation(REM), true);
  assert.equal(hasMikhmonFoundation(NTC), true);
  assert.equal(hasMikhmonFoundation(''), false);
  assert.equal(hasMikhmonFoundation(CUSTOM), false);
  assert.equal(guardHotspotProfileFoundation(
    { isNew: true, script: '' }).ok, false);
  assert.equal(guardHotspotProfileFoundation(
    { isNew: true, script: CUSTOM }).ok, false);
  assert.equal(guardHotspotProfileFoundation(
    { isNew: true, script: REMC }).ok, true);
});

test('fondasi server: hapus fondasi ditolak, timpa asli wajib konfirmasi', () => {
  // Menghapus fondasi yang sudah ada: ditolak walau konfirmasi.
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: CUSTOM, originalScript: REMC,
    overwriteConfirmed: true }).ok, false);
  // Menimpa on-login asli non-template dengan template: wajib
  // konfirmasi eksplisit (centang cadangan di form).
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: REMC, originalScript: REM }).status, 409);
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: REMC, originalScript: REM,
    overwriteConfirmed: true }).ok, true);
  // Edit tanpa menyentuh on-login / script sama: aman.
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: '', originalScript: REM }).ok, true);
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: REM, originalScript: REM }).ok, true);
  // Profil lama tanpa fondasi diberi fondasi: boleh.
  assert.equal(guardHotspotProfileFoundation({ isNew: false,
    script: REMC, originalScript: '' }).ok, true);
});

test('endpoint profil memakai penjaga server + audit aktor', () => {
  const src = read('routes/adminPortal.js');
  assert.match(src, /guardHotspotProfileFoundation\(\{ isNew: true/);
  assert.match(src, /getHotspotUserProfileById\(req\.params\.id, routerId\)/);
  assert.match(src, /MIKROTIK_HOTSPOT_PROFILE_CREATE/);
  assert.match(src, /MIKROTIK_HOTSPOT_PROFILE_UPDATE/);
  assert.match(read('views/admin/mikrotik.ejs'),
    /data\.overwriteConfirmed = true/);
});

test('scheduler yatim: addHotspotUser membersihkan semua jalur', () => {
  const svc = read('services/mikrotikService.js');
  const start = svc.indexOf('async function addHotspotUser(');
  const body = svc.slice(start, svc.indexOf('\nasync function ', start + 10));
  assert.match(body, /deleteMonitorSchedulersOnConn\(conn, code\)/);
  assert.match(body, /staleSchedulerCleaned/);
  // User yang masih ada: scheduler-nya tidak disentuh (add gagal
  // duplikat seperti sebelumnya).
  assert.match(body, /if \(!Array\.isArray\(existing\) \|\| !existing\.length\)/);
  // Wrapper batch yang sudah membersihkan sendiri tidak dobel.
  for (const rel of ['routes/adminPortal.js', 'routes/customerAPI.js']) {
    assert.match(read(rel), /staleSchedulerCleaned: true/);
  }
});

test('piutang legacy: settled_amount tanpa ledger tidak dobel',
  { skip: !DatabaseSync }, () => {
    const db = new DatabaseSync(':memory:');
    try { db.function('NOW_LOCAL', () => '2026-12-30 06:00:00'); } catch (_) {}
    db.exec(`
      CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT, username TEXT);
      CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, router_id INT,
        profile_name TEXT, qty_total INT, qty_created INT, qty_failed INT,
        price INT, validity TEXT, status TEXT, created_by_agent_id INT,
        settlement_status TEXT, settled_amount INT, created_at TEXT);
      CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INT,
        code TEXT, status TEXT, used_at TEXT);
      CREATE TABLE batch_settlements (id INTEGER PRIMARY KEY,
        batch_id INT, amount INT);
      INSERT INTO agents VALUES (1, 'Seller Uji', 'selleruji');
      -- Batch legacy: 9 voucher tertagih x Rp2.500 = Rp22.500,
      -- sudah disetor Rp20.000 sebelum ledger ada (settled_amount
      -- saja). Piutang benar Rp2.500, bukan Rp22.500.
      INSERT INTO voucher_batches VALUES (1, 2, '7-Jam', 9, 9, 0, 2500,
        '7h', 'ready', 1, 'physical_unsettled', 20000,
        '2026-12-01 10:00:00');`);
    const ins = db.prepare(
      "INSERT INTO vouchers VALUES (?, 1, ?, 'created', NULL)");
    for (let i = 1; i <= 9; i++) ins.run(i, 'kode' + i);
    const { batchReceivables } =
      require('../services/moneyAudit33Service');
    const out = batchReceivables(db);
    assert.equal(out.rows.length, 1);
    assert.equal(out.rows[0].settledAmount, 20000);
    assert.equal(out.rows[0].amountDue, 2500);
    assert.equal(out.totalAmount, 2500);
  });

test('generate gagal: missing belum terpakai dibuat ulang',
  { skip: !DatabaseSync }, async () => {
    const db = new DatabaseSync(':memory:');
    try { db.function('NOW_LOCAL', () => '2026-12-30 06:00:00'); } catch (_) {}
    db.exec(`
      CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, router_id INT,
        profile_name TEXT, qty_total INT, qty_created INT, qty_failed INT,
        price INT, validity TEXT, prefix TEXT, code_length INT,
        status TEXT, created_by TEXT, mode TEXT, charset TEXT,
        created_at TEXT, updated_at TEXT);
      CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INT,
        router_id INT, code TEXT, password TEXT, profile_name TEXT,
        comment TEXT, status TEXT, used_at TEXT);
      INSERT INTO voucher_batches VALUES (1, 2, '7-Jam', 3, 1, 2, 2500,
        '7h', '', 8, 'partial', 'admin', 'voucher', 'alphanumeric',
        '2026-12-29 10:00:00', '');
      INSERT INTO vouchers VALUES
        (1, 1, 2, 'sudahjadi', 'sudahjadi', '7-Jam', 'vc-1-x', 'created', NULL),
        (2, 1, 2, 'hilang01', 'hilang01', '7-Jam', 'vc-1-x', 'missing', NULL),
        (3, 1, 2, 'gagal001', 'gagal001', '7-Jam', 'vc-1-x', 'failed', NULL);`);
    const added = [];
    const out = await worker.processVoucherBatch({
      db, batchId: 1, includeFailed: true, retryDelayMs: 1,
      resolveRouterId: (batch) => batch.router_id,
      findHotspotUser: async () => null,
      cleanStaleScheduler: async () => ({ userExists: false, deleted: 0, skippedNonMonitor: [] }),
      addHotspotUser: async (data) => { added.push(data.name); return { routerId: 2 }; }
    });
    assert.equal(out.ok, true);
    assert.deepEqual(added.sort(), ['gagal001', 'hilang01']);
    const rows = db.prepare(
      'SELECT status FROM vouchers ORDER BY id').all();
    assert.deepEqual(rows.map(r => r.status),
      ['created', 'created', 'created']);
  });

test('idempotency API batch: penanda aktif dilepas finally', () => {
  const src = read('routes/customerAPI.js');
  assert.match(src, /let idemOwned = false;/);
  assert.match(src,
    /if \(idemOwned && idemScope\) activeApiVoucherBatchIdemScopes\.delete\(idemScope\);/);
  const admin = read('routes/adminPortal.js');
  assert.match(admin, /IN \('failed','missing'\)/);
});
