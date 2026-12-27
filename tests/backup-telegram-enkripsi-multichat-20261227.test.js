'use strict';
/* Audit 2026-12-27 #4 + #8 (fixture lokal, tanpa Telegram asli):
   4. Arsip backup Telegram terenkripsi AES-256-GCM (database +
      settings + sesi WA tidak plaintext), kunci dari env
      SETTINGS_MASTER_KEY / session_secret yang sudah ada,
      gagal tertutup tanpa kunci kuat, restore .enc bisa.
   8. Telegram multi-chat: chat sukses tidak dikirim ulang saat
      retry, chat permanen gagal tidak menahan chat lain,
      antrean failed bisa hidup lagi.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/backup-telegram-enkripsi-multichat-20261227.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// DB fixture in-memory + stub config sebelum modul dimuat.
const Database = require('better-sqlite3');
const fixtureDb = new Database(':memory:');
const appSettings = {};
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, fb) => fb,
      getCurrentDateInTimezone: () => new Date(),
      getNowLocalISO: () => new Date().toISOString(),
      getNowLocal: () => new Date().toISOString().slice(0, 19).replace('T', ' ')
    };
  }
  if (/config\/database$/.test(request)) {
    return {
      prepare: (...a) => fixtureDb.prepare(...a),
      exec: (...a) => fixtureDb.exec(...a),
      getAppSetting: (k, fb) => (k in appSettings ? appSettings[k] : fb),
      saveAppSetting: (k, v) => { appSettings[k] = v; }
    };
  }
  return origLoad.call(this, request, ...args);
};

const backupSvc = require('../services/backupService');
const guard = require('../utils/telegramGuard');

const STRONG_SESSION = 'a'.repeat(64);
const STRONG_ENV = 'kunci-env-fixture-panjang-sekali-123456';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-backup-enc-'));
}

// ── #4 kunci dari setting/env yang sudah ada ─────────────────────
test('kunci: env bawaan publik + session lemah = tidak siap (gagal tertutup)', () => {
  const status = backupSvc.backupEncryptionStatus({
    env: { SETTINGS_MASTER_KEY: 'default-master-key-change-this-in-production' },
    settings: { session_secret: 'secret' }
  });
  assert.equal(status.ready, false);
  assert.match(status.reason, /tidak terkirim plaintext/);
});

test('kunci: env kuat didahulukan, session_secret kuat jadi cadangan', () => {
  const both = backupSvc.backupKeyCandidates({
    env: { SETTINGS_MASTER_KEY: STRONG_ENV },
    settings: { session_secret: STRONG_SESSION }
  });
  assert.equal(both[0].source, 'env SETTINGS_MASTER_KEY');
  assert.equal(both.length, 2);
  const sessionOnly = backupSvc.backupKeyCandidates({
    env: {}, settings: { session_secret: STRONG_SESSION }
  });
  assert.equal(sessionOnly[0].source, 'session_secret pengaturan server');
  // Nilai kunci tidak bocor ke status panel.
  const status = backupSvc.backupEncryptionStatus({
    env: { SETTINGS_MASTER_KEY: STRONG_ENV }, settings: {}
  });
  assert.equal(status.ready, true);
  assert.ok(!status.reason.includes(STRONG_ENV));
});

// ── #4 enkripsi/dekripsi ─────────────────────────────────────────
test('enkripsi: plaintext tidak terbaca, dekripsi balik persis', async () => {
  const dir = tmpDir();
  const plain = path.join(dir, 'arsip.tar.gz');
  const enc = plain + '.enc';
  const out = path.join(dir, 'hasil.tar.gz');
  const marker = 'RAHASIA-FIXTURE-telegram_bot_token-sesi-wa-creds';
  fs.writeFileSync(plain, Buffer.concat([
    Buffer.from(marker), Buffer.alloc(200000, 7), Buffer.from(marker)
  ]));
  const candidates = [{ keyMaterial: STRONG_SESSION, source: 'session_secret pengaturan server' }];
  await backupSvc.encryptBackupFile(plain, enc, { keyCandidates: candidates });
  const encBytes = fs.readFileSync(enc);
  assert.ok(!encBytes.includes(Buffer.from(marker)), 'marker plaintext tidak ada di .enc');
  assert.equal(backupSvc.isEncryptedBackupData(encBytes), true);
  assert.equal(backupSvc.isEncryptedBackupData(Buffer.from('bukan arsip')), false);
  await backupSvc.decryptBackupFile(enc, out, { keyCandidates: candidates });
  assert.deepEqual(fs.readFileSync(out), fs.readFileSync(plain));
});

test('enkripsi: kunci salah dan berkas diubah ditolak', async () => {
  const dir = tmpDir();
  const plain = path.join(dir, 'a.tar.gz');
  const enc = plain + '.enc';
  fs.writeFileSync(plain, 'isi fixture');
  await backupSvc.encryptBackupFile(plain, enc, {
    keyCandidates: [{ keyMaterial: STRONG_SESSION, source: 'session_secret pengaturan server' }]
  });
  await assert.rejects(
    backupSvc.decryptBackupFile(enc, path.join(dir, 'x'), {
      keyCandidates: [{ keyMaterial: 'b'.repeat(64), source: 'session_secret pengaturan server' }]
    }), /kunci tidak cocok atau berkas rusak/);
  const tampered = Buffer.from(fs.readFileSync(enc));
  tampered[tampered.length - 20] ^= 0xff;
  const enc2 = path.join(dir, 'tamper.enc');
  fs.writeFileSync(enc2, tampered);
  await assert.rejects(
    backupSvc.decryptBackupFile(enc2, path.join(dir, 'y'), {
      keyCandidates: [{ keyMaterial: STRONG_SESSION, source: 'session_secret pengaturan server' }]
    }), /kunci tidak cocok atau berkas rusak/);
  await assert.rejects(
    backupSvc.encryptBackupFile(plain, path.join(dir, 'z.enc'),
      { env: {}, settings: {} }),
    /tidak terkirim plaintext/);
});

// ── #4 restore .enc ──────────────────────────────────────────────
test('restore .enc: db/settings terdaftar, uploads pulih, sesi WA tidak otomatis', async () => {
  const dir = tmpDir();
  const stage = path.join(dir, 'stage');
  const backupDir = path.join(dir, 'backups');
  const uploadsRoot = path.join(dir, 'uploads-live');
  fs.mkdirSync(path.join(stage, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'public', 'uploads', 'payment_proofs'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'auth_info_baileys'), { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(uploadsRoot, { recursive: true });
  fs.writeFileSync(path.join(stage, 'backups', 'billing_db_20261227_000000.db'),
    Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(1024, 1)]));
  fs.writeFileSync(path.join(stage, 'backups', 'settings_20261227_000000.json'),
    JSON.stringify({ company_name: 'Fixture', session_secret: STRONG_SESSION }));
  fs.writeFileSync(path.join(stage, 'public', 'uploads', 'foto.jpg'), 'foto-fixture');
  fs.writeFileSync(path.join(stage, 'public', 'uploads', 'payment_proofs', 'bukti.jpg'), 'bukti-lama');
  fs.writeFileSync(path.join(stage, 'auth_info_baileys', 'creds.json'), '{"fixture":true}');
  const tarPath = path.join(dir, 'gobesnet-backup-fixture.tar.gz');
  execFileSync('tar', ['-czf', tarPath, '-C', stage, 'backups', 'public/uploads', 'auth_info_baileys']);
  const encName = 'gobesnet-backup-fixture.tar.gz.enc';
  await backupSvc.encryptBackupFile(tarPath, path.join(backupDir, encName), {
    keyCandidates: [{ keyMaterial: STRONG_SESSION, source: 'session_secret pengaturan server' }]
  });
  const result = await backupSvc.restoreEncryptedBackup(encName, {
    backupDir, uploadsRoot,
    keyCandidates: [{ keyMaterial: STRONG_SESSION, source: 'session_secret pengaturan server' }]
  });
  assert.equal(result.success, true, result.error || '');
  assert.match(result.databaseFile, /^uploaded_db_\d+_billing_db_/);
  assert.match(result.settingsFile, /^uploaded_settings_\d+_settings_/);
  assert.ok(fs.existsSync(path.join(backupDir, result.databaseFile)));
  assert.ok(fs.existsSync(path.join(backupDir, result.settingsFile)));
  assert.equal(fs.readFileSync(path.join(uploadsRoot, 'foto.jpg'), 'utf8'), 'foto-fixture');
  assert.equal(result.skippedProtected, 1, 'payment_proofs tidak ditimpa');
  assert.equal(result.waSessionSkipped, true);
  assert.match(result.message, /Sesi WhatsApp tidak dipulihkan otomatis/);
  const leftovers = fs.readdirSync(backupDir).filter(f => f.startsWith('.restore-enc'));
  assert.deepEqual(leftovers, [], 'tar plaintext sementara terhapus');
});

// ── #8 retry bagian dokumen per chat ─────────────────────────────
test('sendBackupParts: retry hanya chat yang gagal, sukses tidak dobel', async () => {
  const calls = [];
  let chatBAttempts = 0;
  const sender = async (filePath, caption, opts) => {
    const targets = opts.targets || ['chat-a', 'chat-b'];
    calls.push({ filePath, targets: [...targets] });
    const sentChats = [], failedChats = [], errors = [];
    for (const t of targets) {
      if (t === 'chat-b' && ++chatBAttempts === 1) {
        failedChats.push(t); errors.push('jaringan putus fixture');
      } else sentChats.push(t);
    }
    return { ok: !failedChats.length, sentChats, failedChats, errors };
  };
  const parts = [
    { name: 'a.enc', filePath: '/fixture/a.enc', caption: 'a' },
    { name: 'a.enc.part-001', filePath: '/fixture/a.enc.part-001', caption: 'b' }
  ];
  const result = await backupSvc.sendBackupParts(parts, sender,
    { retryDelaysMs: [0, 0, 0] });
  assert.equal(result.ok, true);
  const toA = calls.filter(c => c.targets.includes('chat-a'));
  assert.equal(toA.length, 2, 'chat-a menerima tiap bagian tepat sekali');
  const retryCalls = calls.slice(2);
  assert.ok(retryCalls.every(c => c.targets.length === 1 && c.targets[0] === 'chat-b'),
    'retry hanya ke chat-b');
});

// ── #8 antrean Telegram multi-chat ───────────────────────────────
function resetGuardRate() {
  guard._state.lastSentByChat.clear();
  guard._state.sentByChat.clear();
  guard._state.sentGlobal.length = 0;
}
let guardNow = Date.now();
async function settleGuard() { await guard.kick(); }

test('guard: gagal satu chat, retry tidak mengulang chat sukses', async () => {
  guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['1', '2', '3'] });
  guard.__setBatchWindowForTest(0);
  guard.__setNowForTest(guardNow);
  const received = { 1: 0, 2: 0, 3: 0 };
  let chat2Fails = true;
  guard.__setSenderForTest(async (chatId) => {
    if (String(chatId) === '2' && chat2Fails) throw new Error('jaringan putus fixture');
    received[chatId]++;
    return true;
  });
  resetGuardRate();
  const enq = guard.enqueueNow({
    type: 'backup_failed', text: 'fixture multi-chat',
    dedupeKey: 'fixture-multichat-' + guardNow
  });
  assert.equal(enq.queued, true);
  await settleGuard();
  assert.deepEqual(received, { 1: 1, 2: 0, 3: 1 }, 'chat lain tetap terkirim putaran pertama');
  let row = fixtureDb.prepare(
    'SELECT * FROM telegram_notifications WHERE id=?').get(enq.id);
  assert.equal(row.status, 'pending');
  assert.deepEqual(JSON.parse(row.sent_chats).sort(), ['1', '3']);
  // Putaran retry sesudah jeda: hanya chat 2.
  chat2Fails = false;
  guardNow += 20 * 60 * 1000;
  guard.__setNowForTest(guardNow);
  resetGuardRate();
  await guard.processQueue();
  assert.deepEqual(received, { 1: 1, 2: 1, 3: 1 }, 'tidak ada yang dobel');
  row = fixtureDb.prepare(
    'SELECT * FROM telegram_notifications WHERE id=?').get(enq.id);
  assert.equal(row.status, 'sent');
});

test('guard: chat permanen gagal tidak menahan chat lain', async () => {
  guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['1', '2', '3'] });
  guard.__setNowForTest(guardNow);
  const received = { 1: 0, 2: 0, 3: 0 };
  guard.__setSenderForTest(async (chatId) => {
    if (String(chatId) === '2') {
      const e = new Error('ETELEGRAM: 403 Forbidden: bot was blocked by the user');
      e.response = { body: { error_code: 403, description: 'Forbidden: bot was blocked by the user' } };
      throw e;
    }
    received[chatId]++;
    return true;
  });
  resetGuardRate();
  const enq = guard.enqueueNow({
    type: 'backup_failed', text: 'fixture permanen',
    dedupeKey: 'fixture-permanen-' + guardNow
  });
  await settleGuard();
  assert.deepEqual(received, { 1: 1, 2: 0, 3: 1 });
  const row = fixtureDb.prepare(
    'SELECT * FROM telegram_notifications WHERE id=?').get(enq.id);
  assert.equal(row.status, 'sent');
  assert.match(row.last_error, /permanen gagal/);
  assert.deepEqual(JSON.parse(row.dead_chats), ['2']);
});

test('guard: failed hidup lagi lewat kejadian sama dan reviveFailed', async () => {
  guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['1', '2'] });
  guard.__setNowForTest(guardNow);
  let failAll = true;
  const received = { 1: 0, 2: 0 };
  guard.__setSenderForTest(async (chatId) => {
    if (failAll) throw new Error('Telegram fixture mati');
    received[chatId]++;
    return true;
  });
  resetGuardRate();
  const key = 'fixture-hidup-lagi-' + guardNow;
  const enq = guard.enqueueNow({ type: 'backup_failed', text: 'fixture', dedupeKey: key });
  await settleGuard();
  fixtureDb.prepare(
    "UPDATE telegram_notifications SET status='failed', attempts=20, next_retry_ts=0 WHERE id=?"
  ).run(enq.id);
  // Kejadian sama masuk lagi: dihidupkan, bukan ditolak dedupe.
  failAll = false;
  resetGuardRate();
  const again = guard.enqueueNow({ type: 'backup_failed', text: 'fixture', dedupeKey: key });
  assert.equal(again.queued, true);
  assert.equal(again.revived, true);
  await settleGuard();
  assert.deepEqual(received, { 1: 1, 2: 1 });
  // reviveFailed untuk baris failed lain (jalan start server).
  const enq2 = guard.enqueueNow({
    type: 'backup_failed', text: 'fixture2', dedupeKey: key + '-2'
  });
  await settleGuard();
  fixtureDb.prepare(
    "UPDATE telegram_notifications SET status='failed', attempts=20 WHERE id=?"
  ).run(enq2.id);
  resetGuardRate();
  assert.equal(guard.reviveFailed(), 1);
  await settleGuard();
  const row2 = fixtureDb.prepare(
    'SELECT status FROM telegram_notifications WHERE id=?').get(enq2.id);
  assert.equal(row2.status, 'sent');
  guard.__setNowForTest(null);
  guard.__setSenderForTest(null);
  guard.__setConfigForTest(null);
});

// ── Jalur kode: plaintext tidak lagi dikirim ─────────────────────
test('jalur kirim backup memakai .enc, panel menerima .enc', () => {
  const svc = read('services/backupService.js');
  assert.ok(svc.includes('encryptBackupFile(tarPath, encPath)'));
  assert.ok(!svc.includes('sendAdminDocument(tarPath'), 'tar plaintext tidak dikirim');
  assert.ok(svc.includes("telegramState: 'retry'") && svc.includes("'partial'"),
    'status retry/sebagian jujur');
  const bot = read('services/telegramBot.js');
  assert.ok(bot.includes('failedChats') && bot.includes('options.targets'));
  const route = read('routes/adminPortal.js');
  assert.ok(route.includes("ext === '.enc'") && route.includes('restoreEncryptedBackup'));
  const view = read('views/admin/backup.ejs');
  assert.ok(view.includes('accept=".enc,') && view.includes('backupEncryption'));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/decrypt-gobesnet-backup.js')));
});
