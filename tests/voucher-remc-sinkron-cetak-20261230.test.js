'use strict';
/* Scope voucher 2026-12-30 (manifest 2026.12.30.085050):
   1) generate batch admin wajib fondasi Remove & Record (remc)
      scheduler+record; rem/ntc/ntfc/meta saja ditolak sebelum
      user dibuat; voucher lama tidak diubah/dimigrasi.
   2) sinkron batch tidak menimpa comment vc- seller/batch lain.
   3) cetak/CSV: status siap yang ada tetap patokan, penanda
      sudah-dicetak mulai sekarang; voucher lama tanpa penanda
      tidak diblokir, cetak ulang berpenanda wajib konfirmasi.
   Fixture fiktif lokal; tanpa live/pembayaran/MikroTik asli.
   Jalankan: node --test tests/voucher-remc-sinkron-cetak-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { guardVoucherBatchProfileFoundation } =
  require('../utils/mikhmonParser');
const { decideBatchCommentRepair, trustedBatchCommentOwner } =
  require('../utils/voucherBatchSync');
const { ensureVoucherPrintMarkColumns, planVoucherPrint,
  claimVoucherPrintMarks, isPrintMarked } =
  require('../utils/voucherPrintMark');
const { filterPrintableVouchers } = require('../utils/moneyRolePolicy');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}

/* ---------- fixture script Mikhmon ---------- */

const SCHEDULER = ' /sys sch add name="$user" disabled=no interval="7h"'
  + ' on-event="/ip hotspot user remove [find where name=\\"$user\\"];'
  + ' /system scheduler remove [find where name=\\"$user\\"]";';
const SCHEDULER_NOTICE = ' /system scheduler add disabled=no interval=1d'
  + ' name=$user on-event="[/ip hotspot user set limit-uptime=1s'
  + ' [find where name=$user]];[/sys sch re [find where name=$user]]";';
const RECORD = ' /system script add'
  + ' name="$date-|-$time-|-$user-|-2500-|-$address-|-$mac-|-7h-|-7-Jam-|-$comment"'
  + ' owner="$month$year" source=$date comment=mikhmon;';
const script = (mode, price, body) =>
  `:put (",${mode},2000,7h,${price},,Disable,"); {${body} }`;

const REMC = script('remc', 2500, SCHEDULER + RECORD);
const REM = script('rem', 2500, SCHEDULER);
const NTC = script('ntc', 2500, SCHEDULER_NOTICE);
const NTFC = script('ntfc', 2500, SCHEDULER_NOTICE + RECORD);

test('generate batch: remc utuh lolos, rem/ntc/ntfc ditolak jelas', () => {
  const ok = guardVoucherBatchProfileFoundation(
    { name: '7-Jam', 'on-login': REMC });
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, 'remc');
  assert.deepEqual(ok.missing, []);

  for (const [name, s, mode] of [
    ['rem', REM, 'rem'], ['ntc', NTC, 'ntc'], ['ntfc', NTFC, 'ntfc']]) {
    const g = guardVoucherBatchProfileFoundation({ name: '7-Jam', onLogin: s });
    assert.equal(g.ok, false, name);
    assert.equal(g.mode, mode, name);
    assert.match(g.error, /Remove & Record \(remc\)/, name);
    assert.match(g.error, /tidak ada user voucher yang dibuat/, name);
    assert.match(g.error, /Voucher lama tidak diubah/, name);
  }
  assert.match(guardVoucherBatchProfileFoundation(REM).error,
    /tanpa record omzet/);
  assert.match(guardVoucherBatchProfileFoundation(NTC).error,
    /mode Notice \(ntc\)/);
});

test('generate batch: meta saja / remc pincang / shorthand ditolak', () => {
  const metaOnly = guardVoucherBatchProfileFoundation(
    script('remc', 2500, ''));
  assert.equal(metaOnly.ok, false);
  assert.ok(metaOnly.missing.some(m => /scheduler/.test(m)));
  assert.ok(metaOnly.missing.some(m => /record/.test(m)));

  const noRecord = guardVoucherBatchProfileFoundation(
    script('remc', 2500, SCHEDULER));
  assert.equal(noRecord.ok, false);
  assert.ok(noRecord.missing.some(m => /record/.test(m)));
  assert.ok(!noRecord.missing.some(m => /scheduler/.test(m)));

  const noScheduler = guardVoucherBatchProfileFoundation(
    script('remc', 2500, RECORD));
  assert.equal(noScheduler.ok, false);
  assert.ok(noScheduler.missing.some(m => /scheduler/.test(m)));

  for (const s of ['$2500^7h', '', '   ', null, undefined]) {
    assert.equal(guardVoucherBatchProfileFoundation(s).ok, false,
      JSON.stringify(s));
  }
  // Badan palsu di :log tidak dihitung fondasi.
  const palsu = guardVoucherBatchProfileFoundation(
    ':put (",remc,2000,7h,2500,,Disable,");'
    + ' :log info "/sys sch add name=$user";');
  assert.equal(palsu.ok, false);

  // Meta remc utuh tetapi harga Rp0: record omzet Rp0, ditolak.
  const gratis = guardVoucherBatchProfileFoundation(
    script('remc', 0, SCHEDULER + RECORD));
  assert.equal(gratis.ok, false);
  assert.match(gratis.error, /Rp0/);
});

/* ---------- sinkron: jangan timpa comment vc- asing ---------- */

const DESIRED = 'vc-9-12.30.26-Adhar 7h';
const decide = (currentComment, extra = {}) => decideBatchCommentRepair({
  batchId: 9, currentComment, desiredComment: DESIRED,
  desiredOwner: 'Adhar', createdBy: 'Cyber', ...extra });

test('sinkron: comment batch/seller lain tidak ditimpa', () => {
  assert.deepEqual(decide('vc-8-12.29.26-Budi 7h'),
    { action: 'skip', reason: 'foreign_batch' });
  // Batch lain walau sellernya sama tetap bukan milik batch ini.
  assert.deepEqual(decide('vc-8-12.29.26-Adhar 7h'),
    { action: 'skip', reason: 'foreign_batch' });
  // Batch ini tetapi seller lain.
  assert.deepEqual(decide('vc-9-12.30.26-Budi 7h'),
    { action: 'skip', reason: 'foreign_seller' });
  // Generate satuan seller lain.
  assert.deepEqual(decide('vc-Budi-12.30.26 7h'),
    { action: 'skip', reason: 'foreign_seller' });
  assert.deepEqual(decide('vc-budi_santoso-12.30.26 7h'),
    { action: 'skip', reason: 'foreign_seller' });
  // Satuan bertanggal atas nama pembuat batch adalah generate
  // satuan nama itu sendiri, bukan cap salah.
  assert.deepEqual(decide('vc-Cyber-12.30.26 7h'),
    { action: 'skip', reason: 'foreign_seller' });
  // Comment non-vc (kedaluwarsa/catatan) dan vc tak terbaca.
  assert.equal(decide('dec/31/2026 10:00:00').action, 'skip');
  assert.equal(decide('VIP Budi').action, 'skip');
  assert.equal(decide('vc-??? ???').action, 'skip');
  // Pemilik tidak terbukti: jangan mengarang atribusi.
  assert.deepEqual(decide('', { desiredOwner: '', desiredComment: '' }),
    { action: 'skip', reason: 'owner_unknown' });
});

test('sinkron: kosong/seller sama/cap pembuat salah boleh diperbaiki', () => {
  assert.deepEqual(decide(''), { action: 'repair', reason: 'empty' });
  assert.deepEqual(decide(DESIRED),
    { action: 'keep', reason: 'already_desired' });
  // Format belum baku, batch+seller sama.
  assert.equal(decide('vc-9-12.30.26-Adhar').action, 'repair');
  assert.equal(decide('vc-9-12.29.26-ADHAR 7-Jam [50]').action, 'repair');
  // Satuan seller yang sama.
  assert.equal(decide('vc-Adhar-12.30.26 7h').action, 'repair');
  // Cap admin pembuat yang salah (kasus batch Adhar vc-Cyber).
  assert.deepEqual(decide('vc-Cyber 7h'),
    { action: 'repair', reason: 'creator_stamp' });
});

test('sinkron: pemilik comment terbukti, comment asing tidak diwarisi', () => {
  const batchSeller = { id: 9, created_by: 'Cyber',
    created_by_agent_id: 3 };
  assert.equal(trustedBatchCommentOwner({ batch: batchSeller,
    storedComment: 'vc-8-12.29.26-Budi 7h', sellerName: 'ADHAR' }),
    'ADHAR');
  // Seller tersimpan tidak terbaca + comment tercatat batch lain:
  // jangan cap admin, jangan warisi Budi.
  assert.equal(trustedBatchCommentOwner({ batch: batchSeller,
    storedComment: 'vc-8-12.29.26-Budi 7h', sellerName: null }), null);
  assert.equal(trustedBatchCommentOwner({ batch: batchSeller,
    storedComment: 'vc-Budi-12.30.26 7h', sellerName: null }), null);
  // Comment tercatat batch ini sendiri mewariskan sellernya.
  assert.equal(trustedBatchCommentOwner({ batch: batchSeller,
    storedComment: DESIRED, sellerName: null }), 'Adhar');
  // Stok admin: created_by, bukan seller satuan yang terlanjur tercatat.
  const batchAdmin = { id: 9, created_by: 'Cyber',
    created_by_agent_id: null };
  assert.equal(trustedBatchCommentOwner({ batch: batchAdmin,
    storedComment: 'vc-Budi-12.30.26 7h', sellerName: null }), 'Cyber');
  assert.equal(trustedBatchCommentOwner({ batch: batchAdmin,
    storedComment: '', sellerName: null }), 'Cyber');
});

/* ---------- cetak/CSV: penanda mulai sekarang ---------- */

function mkdb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE vouchers(id INTEGER PRIMARY KEY, batch_id INT,
    code TEXT, password TEXT, profile_name TEXT, comment TEXT,
    status TEXT, used_at TEXT);
    INSERT INTO vouchers VALUES
      (1, 9, 'AAA11111', 'AAA11111', '7-Jam', '${DESIRED}', 'created', NULL),
      (2, 9, 'BBB22222', 'BBB22222', '7-Jam', '${DESIRED}', 'created', NULL),
      (3, 9, 'CCC33333', 'CCC33333', '7-Jam', '${DESIRED}', 'used', '2026-12-30 10:00:00'),
      (4, 10, 'DDD44444', 'DDD44444', '7-Jam', 'vc-10-12.30.26-Budi 7h', 'created', NULL);`);
  return db;
}
const rows9 = (db) => db.prepare(
  'SELECT * FROM vouchers WHERE batch_id = 9 ORDER BY id').all();

test('cetak/CSV: status siap yang ada tetap patokan saringan', () => {
  const f = filterPrintableVouchers([
    { code: 'A', password: 'A', status: 'created' },
    { code: 'B', password: 'B', status: 'seen' },
    { code: 'C', password: 'C', status: 'blocked' },
    { code: 'D', password: 'D', status: 'used', used_at: 'x' },
    { code: 'E', password: 'E', status: 'failed' },
    { code: 'F', password: '', status: 'created' },
    { code: 'G', password: 'G', status: 'missing' },
  ]);
  assert.deepEqual(f.printable.map(v => v.code), ['A', 'B']);
  assert.equal(f.skipped, 5);
});

test('penanda: voucher lama tanpa penanda tidak diblokir, lalu ditandai', () => {
  const db = mkdb();
  assert.equal(ensureVoucherPrintMarkColumns(db).ok, true);
  assert.equal(ensureVoucherPrintMarkColumns(db).ok, true, 'idempoten');
  // Baris lama tidak diubah selain kolom baru kosong/0.
  for (const r of rows9(db)) {
    assert.equal(r.printed_at, null);
    assert.equal(r.print_count, 0);
    assert.equal(isPrintMarked(r), false);
  }
  const siap = rows9(db).filter(r => r.status === 'created');
  const plan = planVoucherPrint(siap, {});
  assert.equal(plan.blocked, false, 'keluaran pertama tidak diblokir');
  assert.equal(plan.selected.length, 2);

  const claim = claimVoucherPrintMarks(db, 9, [1, 2], {});
  assert.equal(claim.ok, true);
  assert.equal(claim.marked, 2);
  for (const r of rows9(db).filter(r => r.id <= 2)) {
    assert.ok(r.printed_at);
    assert.equal(r.print_count, 1);
  }
  // Batch lain dan voucher terpakai tidak ikut tertandai.
  assert.equal(db.prepare('SELECT print_count FROM vouchers WHERE id = 4')
    .get().print_count, 0);
  assert.equal(db.prepare('SELECT print_count FROM vouchers WHERE id = 3')
    .get().print_count, 0);
});

test('penanda: cetak ulang berpenanda wajib konfirmasi / hanya belum', () => {
  const db = mkdb();
  ensureVoucherPrintMarkColumns(db);
  claimVoucherPrintMarks(db, 9, [1], {});
  const siap = rows9(db).filter(r => r.status === 'created');

  const blocked = planVoucherPrint(siap, {});
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, 'reprint_confirm_required');
  assert.equal(blocked.markedCount, 1);
  assert.equal(blocked.unmarkedCount, 1);
  assert.deepEqual(blocked.selected, []);

  const only = planVoucherPrint(siap, { onlyUnprinted: true });
  assert.equal(only.blocked, false);
  assert.deepEqual(only.selected.map(v => v.id), [2]);
  assert.equal(claimVoucherPrintMarks(db, 9,
    only.selected.map(v => v.id), {}).ok, true);
  assert.equal(db.prepare('SELECT print_count FROM vouchers WHERE id = 1')
    .get().print_count, 1, 'yang berpenanda tidak naik hitungannya');

  const all = planVoucherPrint(rows9(db).filter(r => r.status === 'created'),
    { confirmReprint: true });
  assert.equal(all.blocked, false);
  assert.equal(all.selected.length, 2);
  assert.equal(claimVoucherPrintMarks(db, 9, [1, 2],
    { allowMarked: true }).ok, true);
  assert.equal(db.prepare('SELECT print_count FROM vouchers WHERE id = 1')
    .get().print_count, 2);
});

test('penanda: klaim bersamaan yang kalah dibatalkan, bukan dobel', () => {
  const db = mkdb();
  ensureVoucherPrintMarkColumns(db);
  // Permintaan lain mendahului menandai voucher 1.
  claimVoucherPrintMarks(db, 9, [1], {});
  const kalah = claimVoucherPrintMarks(db, 9, [1, 2], {});
  assert.equal(kalah.ok, false);
  assert.equal(kalah.conflict, true);
  // Klaim sebagian atas voucher 2 dibatalkan kembali.
  const v2 = db.prepare('SELECT * FROM vouchers WHERE id = 2').get();
  assert.equal(v2.printed_at, null);
  assert.equal(v2.print_count, 0);
  assert.equal(db.prepare('SELECT print_count FROM vouchers WHERE id = 1')
    .get().print_count, 1);
});

/* ---------- wiring rute admin ---------- */

test('rute: gerbang remc sebelum batch/user, sinkron anti-timpa, cetak berpenanda', () => {
  const src = read('routes/adminPortal.js');

  const genStart = src.indexOf("router.post('/api/vouchers/batches',");
  const genEnd = src.indexOf("router.post('/api/vouchers/batches/:id/retry-failed'");
  assert.ok(genStart > 0 && genEnd > genStart);
  const gen = src.slice(genStart, genEnd);
  const guardAt = gen.indexOf('guardVoucherBatchProfileFoundation(candidate)');
  assert.ok(guardAt > 0, 'generate menilai fondasi profil');
  assert.ok(guardAt < gen.indexOf('moneyIdemStore.beginEffect'),
    'fondasi dinilai sebelum efek idempotency');
  assert.ok(guardAt < gen.indexOf('INSERT INTO voucher_batches'),
    'fondasi dinilai sebelum batch dibuat');
  // Imam 2026-12-30: profil lama tidak ditolak/ditanya lagi,
  // fondasi remc diperbaiki otomatis sebelum batch dibuat.
  assert.ok(!gen.includes('VOUCHER_PROFILE_FOUNDATION_REQUIRED'));
  assert.match(gen, /ensureFoundationForAdmin/);
  assert.ok(gen.indexOf('ensureFoundationForAdmin')
    < gen.indexOf('INSERT INTO voucher_batches'),
    'auto-fix sebelum batch dibuat');
  assert.match(gen, /releaseProvenNoEffect/);

  const retryEnd = src.indexOf("router.post('/api/vouchers/batches/:id/sync'");
  const retry = src.slice(genEnd, retryEnd);
  assert.ok(retry.indexOf('ensureFoundationForAdmin') > 0
    && retry.indexOf('ensureFoundationForAdmin')
      < retry.indexOf("status='creating'"),
    'buat ulang auto-fix fondasi sebelum status/user disentuh');

  const syncEnd = src.indexOf("router.post('/api/vouchers/batches/:id/delete'");
  const sync = src.slice(retryEnd, syncEnd);
  assert.match(sync, /decideBatchCommentRepair/);
  assert.match(sync, /trustedBatchCommentOwner/);
  assert.match(sync, /commentRepairSkippedForeign/);
  assert.ok(!sync.includes("owner: (stored && stored.name)"),
    'seller comment tercatat asing tidak lagi diwarisi');

  const printStart = src.indexOf('// Guard anti cetak/CSV dobel batch voucher');
  const printEnd = src.indexOf("router.get('/api/vouchers/batches',");
  assert.ok(printStart > 0 && printEnd > printStart);
  const printSection = src.slice(printStart, printEnd);
  assert.match(printSection, /voucherBatchPrintGuard\(req, res, batch, allVouchers, 'Cetak'\)/);
  assert.match(printSection, /voucherBatchPrintGuard\(req, res, batch, allVouchers, 'CSV'\)/);
  assert.match(printSection, /confirm_reprint=1/);
  assert.match(printSection, /only_unprinted=1/);
  assert.match(printSection, /claimVoucherBatchPrint\(\s*req, res, batch, 'Cetak'/);
  assert.match(printSection, /claimVoucherBatchPrint\(\s*req, res, batch, 'CSV'/);
  assert.match(printSection, /voucher lama tanpa penanda/i);
});
