'use strict';
/* Fixture perbaikan BC catch-up basi 26 Des 2026.
   Murni lokal: tanpa WA/BC/bayar live, tanpa DB asli, nominal
   tagihan tidak disentuh. Seed disimulasikan di store palsu
   memakai primitif yang sama dengan cron (planBroadcastBaseline
   + parse/serializeBroadcastProgress); wiring cron dicek statik.
   Jalankan: node scripts/test-bc28-catchup-20261226.js */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, label) { assert(cond, label); n++; console.log('ok -', label); }
function eq(a, b, label) {
  assert.strictEqual(a, b, `${label}: ${a} !== ${b}`); n++; console.log('ok -', label);
}

const s = require('../utils/isolirSchedule');
const d = (y, m, day) => new Date(y, m - 1, day, 9, 0, 0);
const keyNov = s.broadcastKey(2026, 11);
const keyDes = s.broadcastKey(2026, 12);
const keyJan = s.broadcastKey(2027, 1);
const keyFeb = s.broadcastKey(2027, 2);

eq(s.BROADCAST_CATCHUP_MAX_AGE_DAYS, 14, 'jendela catch-up 14 hari');
eq(s.BROADCAST_BASELINE_KEY, 'gobesnet_bc28_baseline', 'kunci baseline');

/* ---------- 26/27 Des tanpa penanda Nov: tidak due ---------- */
for (const day of [26, 27]) {
  const dec = s.broadcastDecision(d(2026, 12, day),
    { baseline: '2026-12', progressByKey: {} });
  eq(dec.due, false, `${day} Des tanpa penanda Nov due:false`);
  eq(s.broadcastDue(d(2026, 12, day), new Set()).due, false,
    `${day} Des wrapper tanpa baseline/progres due:false`);
}

/* ---------- Simulasi seed di store palsu (primitif cron) ---------- */
function fakeStore(initial) {
  return { data: { ...(initial || {}) },
    get(k) { return k in this.data ? this.data[k] : null; },
    set(k, v) { this.data[k] = v; } };
}
function applySeed(store, now) {
  const keys = [keyNov, keyDes, keyJan, keyFeb,
    s.broadcastKey(now.getFullYear(), now.getMonth() + 1)];
  const prev = now.getMonth() === 0
    ? { y: now.getFullYear() - 1, m: 12 }
    : { y: now.getFullYear(), m: now.getMonth() };
  keys.push(s.broadcastKey(prev.y, prev.m));
  const progressByKey = {};
  for (const k of keys) progressByKey[k] = store.get(k);
  const plan = s.planBroadcastBaseline(now, {
    existingBaseline: store.get(s.BROADCAST_BASELINE_KEY), progressByKey });
  if (plan.seeded) store.set(s.BROADCAST_BASELINE_KEY, plan.baseline);
  for (const key of plan.closeKeys) {
    const prog = s.parseBroadcastProgress(store.get(key));
    if (prog.done || prog.skipped) continue;
    store.set(key, s.serializeBroadcastProgress(prog, true, {
      skipped: true,
      started: prog.exists ? prog.started : false,
      closedReason: 'pre-baseline',
      closedAt: now.toISOString()
    }));
  }
  return plan;
}
function decisionFromStore(store, now) {
  const prev = now.getMonth() === 0
    ? { y: now.getFullYear() - 1, m: 12 }
    : { y: now.getFullYear(), m: now.getMonth() };
  const progressByKey = {};
  for (const k of [s.broadcastKey(now.getFullYear(), now.getMonth() + 1),
      s.broadcastKey(prev.y, prev.m), keyNov, keyDes]) {
    progressByKey[k] = store.get(k);
  }
  return s.broadcastDecision(now, {
    baseline: store.get(s.BROADCAST_BASELINE_KEY), progressByKey });
}

/* ---------- 27 Des Nov sebagian sesudah seed ---------- */
{
  const store = fakeStore({
    [keyNov]: JSON.stringify({ sentIds: [11, 12, 13], done: false })
  });
  const plan = applySeed(store, d(2026, 12, 27));
  eq(plan.baseline, '2026-12', 'seed 27 Des: baseline 2026-12');
  const nov = s.parseBroadcastProgress(store.get(keyNov));
  eq(nov.done, true, 'Nov pra-baseline ditutup done');
  eq(nov.skipped, true, 'Nov pra-baseline ditutup skipped');
  eq(nov.closedReason, 'pre-baseline', 'alasan tutup Nov pra-baseline');
  eq([...nov.sentIds].sort((a, b) => a - b).join(','), '11,12,13',
    'sentIds Nov utuh sesudah ditutup seed');
  eq(decisionFromStore(store, d(2026, 12, 27)).due, false,
    '27 Des Nov sebagian sesudah seed due:false');

  /* Seed idempoten 2x + campaign >= baseline tidak disentuh */
  store.set(keyDes, JSON.stringify({ sentIds: [21], done: false }));
  const plan2 = applySeed(store, d(2026, 12, 27));
  eq(plan2.baseline, '2026-12', 'seed kedua: baseline tetap');
  eq(plan2.seeded, false, 'seed kedua: tidak seed ulang');
  eq(plan2.closeKeys.length, 0, 'seed kedua: tidak ada yang ditutup lagi');
  eq([...s.parseBroadcastProgress(store.get(keyNov)).sentIds].length, 3,
    'seed kedua: sentIds Nov tetap utuh');
  const des = s.parseBroadcastProgress(store.get(keyDes));
  ok(!des.done && !des.skipped && des.sentIds.has(21),
    'seed tidak menyentuh campaign >= baseline (Des)');
}

/* ---------- 28 Des: Nov apa pun, Des yang jalan ---------- */
for (const [label, novRaw] of [
  ['tanpa penanda', null],
  ['sebagian', JSON.stringify({ sentIds: [1], done: false })],
  ['selesai ISO lama', '2026-11-28T02:00:00.000Z'],
  ['rusak', '{bukan json']
]) {
  const dec = s.broadcastDecision(d(2026, 12, 28), {
    baseline: '2026-12', progressByKey: { [keyNov]: novRaw } });
  eq(dec.due, true, `28 Des Nov ${label}: due:true`);
  eq(dec.key, keyDes, `28 Des Nov ${label}: kunci Des`);
  eq(dec.catchUp, false, `28 Des Nov ${label}: bukan catch-up`);
}
{
  const dec = s.broadcastDecision(d(2026, 12, 28), {
    baseline: '2026-12',
    progressByKey: { [keyDes]: JSON.stringify({ sentIds: [1], done: true }) } });
  eq(dec.due, false, '28 Des Des sudah done due:false');
  eq(dec.key, keyDes, '28 Des Des done kunci tetap Des');
}

/* ---------- Server mati: dikejar s.d. 11 Jan, tutup 12 Jan ---------- */
for (const [label, now] of [
  ['30 Des', d(2026, 12, 30)], ['1 Jan', d(2027, 1, 1)],
  ['11 Jan', d(2027, 1, 11)]
]) {
  const dec = s.broadcastDecision(now,
    { baseline: '2026-12', progressByKey: {} });
  eq(dec.due, true, `server mati, ${label} due:true`);
  eq(dec.key, keyDes, `server mati, ${label} kunci Des`);
  eq(dec.catchUp, true, `server mati, ${label} catchUp:true`);
}
for (const [label, now] of [['12 Jan', d(2027, 1, 12)], ['15 Jan', d(2027, 1, 15)]]) {
  const dec = s.broadcastDecision(now,
    { baseline: '2026-12', progressByKey: {} });
  eq(dec.due, false, `${label} due:false (lewat 14 hari)`);
  eq(dec.reason, 'expired', `${label} alasan expired`);
  eq(dec.closeKeys.join(','), keyDes, `${label} closeKeys berisi Des`);
}
{
  // 28 Jan: Jan jalan, Des basi ditutup, tidak memblokir.
  const dec = s.broadcastDecision(d(2027, 1, 28),
    { baseline: '2026-12', progressByKey: {} });
  eq(dec.due, true, '28 Jan due:true');
  eq(dec.key, keyJan, '28 Jan kunci Jan');
  eq(dec.closeKeys.join(','), keyDes, '28 Jan Des basi masuk closeKeys');
}

/* ---------- Instalasi segar 10 Feb 2027 ---------- */
{
  const store = fakeStore({});
  const plan = applySeed(store, d(2027, 2, 10));
  eq(plan.baseline, '2027-02', 'instalasi segar 10 Feb: baseline Feb');
  const dec = decisionFromStore(store, d(2027, 2, 10));
  eq(dec.due, false, 'instalasi segar 10 Feb tidak mengejar Jan');
  const jan = s.parseBroadcastProgress(store.get(keyJan));
  ok(jan.done && jan.skipped, 'Jan pra-baseline ditutup skipped');
  eq(s.broadcastDecision(d(2027, 2, 28), {
    baseline: '2027-02', progressByKey: {} }).key, keyFeb,
    '28 Feb campaign Feb yang jalan');
  // Penanda Jan saja di instalasi segar Feb tetap baseline Feb.
  const plan2 = s.planBroadcastBaseline(d(2027, 2, 10), {
    progressByKey: { [keyJan]: JSON.stringify({ sentIds: [1], done: false }) } });
  eq(plan2.baseline, '2027-02', 'penanda Jan tidak menarik baseline ke belakang');
  // Penanda Nov/Des atau <=11 Jan 2027 -> baseline Des 2026.
  eq(s.planBroadcastBaseline(d(2027, 3, 1), {
    progressByKey: { [keyNov]: '2026-11-28T02:00:00.000Z' } }).baseline,
    '2026-12', 'ada penanda Nov: baseline 2026-12');
  eq(s.planBroadcastBaseline(d(2027, 1, 11), {}).baseline,
    '2026-12', 'seed 11 Jan 2027 tanpa penanda: baseline 2026-12');
}

/* ---------- Parser progres: lama/ISO/rusak/null/baru ---------- */
{
  const kosong = s.parseBroadcastProgress(null);
  eq(kosong.exists, false, 'null: exists:false');
  eq(kosong.started, false, 'null: started:false');
  eq(kosong.done, false, 'null: done:false');
  const iso = s.parseBroadcastProgress('2026-12-28T02:00:00.000Z');
  ok(iso.exists && iso.started && iso.done, 'ISO lama: exists/started/done true');
  const lama = s.parseBroadcastProgress(
    JSON.stringify({ sentIds: [7, 9], done: false }));
  ok(lama.exists && lama.started && !lama.done &&
     lama.sentIds.has(7) && lama.sentIds.has(9),
    'JSON lama: exists/started true, sentIds terbaca');
  const rusak = s.parseBroadcastProgress('{rusak total');
  ok(rusak.exists && rusak.started && rusak.corrupt && !rusak.done,
    'JSON rusak: corrupt:true started:true belum done');
  // Roundtrip format baru: started/skipped/terminal/attempts utuh.
  const prog = s.parseBroadcastProgress(null);
  prog.started = true;
  prog.startedAt = '2026-12-28T02:00:00.000Z';
  prog.lastAttemptAt = '2026-12-28T02:00:00.000Z';
  prog.lastBlockedReason = 'wa-not-connected';
  prog.sentIds.add(5);
  prog.terminalFailedIds.add(6);
  prog.terminalReasons[6] = 'permanent-recipient';
  prog.attempts[8] = 2;
  const balik = s.parseBroadcastProgress(s.serializeBroadcastProgress(prog, false));
  ok(balik.started && balik.sentIds.has(5) &&
     balik.terminalFailedIds.has(6) &&
     balik.terminalReasons[6] === 'permanent-recipient' &&
     balik.attempts[8] === 2 &&
     balik.lastBlockedReason === 'wa-not-connected',
    'roundtrip progres baru: started/terminal/attempts/alasan utuh');
  const tutup = s.parseBroadcastProgress(s.serializeBroadcastProgress(
    s.parseBroadcastProgress(null), true,
    { skipped: true, started: false, closedReason: 'expired-catchup-window' }));
  ok(tutup.done && tutup.skipped && !tutup.started &&
     tutup.closedReason === 'expired-catchup-window',
    'campaign ditutup sebelum jalan: started:false skipped:true');
}

/* ---------- Gagal permanen tidak menahan; sistemik berhenti ---------- */
{
  eq(s.classifyBroadcastFailure('invalid number'), 'permanent',
    'invalid number = permanen penerima');
  eq(s.classifyBroadcastFailure('number not registered on WhatsApp'),
    'permanent', 'tidak terdaftar = permanen penerima');
  for (const msg of ['account banned', 'blocked by server',
      'Request failed 400', 'HTTP 404 not found']) {
    eq(s.classifyBroadcastFailure(msg), 'systemic',
      `"${msg}" = sistemik, bukan terminal penerima`);
  }
  eq(s.classifyBroadcastFailure('WA_GUARD_HELD: jam tenang'), 'guard-held',
    'waGuard held terklasifikasi');
  eq(s.classifyBroadcastFailure('socket timeout uncertain'), 'uncertain',
    'timeout uncertain terklasifikasi');
  eq(s.classifyBroadcastFailure('Gagal kirim pesan'), 'retryable',
    'gagal biasa = retryable');

  // Permanen: terminal persisten, retryableDelta 0 -> done sah.
  const prog = s.parseBroadcastProgress(null);
  prog.started = true;
  let retryableFailed = 0;
  const rec = s.recordBroadcastFailure(prog, [31], 'permanent',
    { sessionTerminalIds: [], sessionTerminalGroups: 0, targetTotal: 100 });
  retryableFailed += rec.retryableDelta;
  eq(rec.action, 'terminal', 'gagal permanen jadi terminal');
  ok(prog.terminalFailedIds.has(31), 'terminalFailedIds persisten di progres');
  eq(!false && retryableFailed === 0, true,
    'done = !guardHeld && retryableFailed===0 walau ada terminal');
  const progBalik = s.parseBroadcastProgress(
    s.serializeBroadcastProgress(prog, true));
  ok(progBalik.terminalFailedIds.has(31) && progBalik.done,
    'terminal tetap terbaca sesudah simpan/muat');

  // Sistemik: penerima tidak terminal, menahan done.
  const prog2 = s.parseBroadcastProgress(null);
  const rec2 = s.recordBroadcastFailure(prog2, [32], 'systemic');
  eq(rec2.action, 'systemic-stop', 'sistemik menghentikan sesi');
  eq(prog2.terminalFailedIds.size, 0, 'sistemik tidak menandai terminal');
  eq(rec2.retryableDelta, 1, 'sistemik menahan done (retryable)');

  // Retryable: attempts persisten, 3 sesi -> gave-up terminal.
  const prog3 = s.parseBroadcastProgress(null);
  eq(s.recordBroadcastFailure(prog3, [33], 'retryable').action,
    'retryable', 'sesi 1 gagal retryable');
  eq(prog3.attempts[33], 1, 'attempts sesi 1 tercatat');
  s.recordBroadcastFailure(prog3, [33], 'retryable');
  const rec3 = s.recordBroadcastFailure(prog3, [33], 'retryable');
  eq(rec3.action, 'gave-up', 'sesi 3 gagal: gave-up');
  ok(prog3.terminalFailedIds.has(33) &&
     prog3.terminalReasons[33] === 'gave-up',
    'gave-up masuk terminalFailedIds');
  eq(rec3.retryableDelta, 0, 'gave-up tidak menahan done');

  // Ambang sistemik >10: terminal sesi dibatalkan semua.
  const prog4 = s.parseBroadcastProgress(null);
  const sesiIds = [];
  let hasil = null;
  for (let i = 1; i <= 11; i++) {
    hasil = s.recordBroadcastFailure(prog4, [100 + i], 'permanent', {
      sessionTerminalIds: sesiIds,
      sessionTerminalGroups: sesiIds.length, targetTotal: 200 });
    if (hasil.action === 'terminal') sesiIds.push(100 + i);
  }
  eq(hasil.action, 'threshold-rollback', 'permanen ke-11 (>10): rollback');
  eq(prog4.terminalFailedIds.size, 0,
    'ambang sistemik membatalkan semua terminal sesi itu');
  eq(hasil.retryableDelta, 11, 'rollback menahan done sebanyak kelompoknya');

  // Ambang >20% target: 9 dari 40 target.
  const prog5 = s.parseBroadcastProgress(null);
  const sesi5 = [];
  let hasil5 = null;
  for (let i = 1; i <= 9; i++) {
    hasil5 = s.recordBroadcastFailure(prog5, [200 + i], 'permanent', {
      sessionTerminalIds: sesi5,
      sessionTerminalGroups: sesi5.length, targetTotal: 40 });
    if (hasil5.action === 'terminal') sesi5.push(200 + i);
  }
  eq(hasil5.action, 'threshold-rollback', 'permanen 9/40 (>20%): rollback');
  eq(prog5.terminalFailedIds.size, 0, 'rollback >20% membersihkan terminal sesi');
  eq(s.broadcastSystemicThresholdExceeded(10, 200), false,
    'tepat 10 belum melewati ambang');
  eq(s.broadcastSystemicThresholdExceeded(8, 40), false,
    'tepat 20% belum melewati ambang');
}

/* ---------- Wiring cron (statik, tanpa menjalankan cron) ---------- */
{
  const cron = read('services/cronService.js');
  ok(cron.includes('function ensureBroadcastBaseline'),
    'cron: ensureBroadcastBaseline ada');
  ok(cron.indexOf('ensureBroadcastBaseline(getCurrentDateInTimezone())') <
     cron.indexOf("getSetting('automation_enabled'"),
    'cron: seed baseline di awal startCronJobs');
  ok(cron.includes('ensureBroadcastBaseline(_nowBc)'),
    'cron: seed baseline di awal handler BC');
  ok(cron.includes('isolirSchedule.broadcastDecision'),
    'cron: wiring broadcastDecision');
  ok(cron.includes('for (const closeKey of _bc.closeKeys)') &&
     cron.includes('notifyBroadcastClosed(closed)'),
    'cron: closeKeys diproses + notif admin dedupe');
  ok(cron.includes('let bcRunning = false') &&
     cron.includes('bcRunning = true') &&
     cron.includes('bcRunning = false'),
    'cron: guard bcRunning anti tumpang tindih');
  const idxStarted = cron.indexOf('_bcProgress.started = true;');
  const idxSettings = cron.indexOf("getSetting('whatsapp_auto_billing_enabled'");
  ok(idxStarted > 0 && idxStarted < idxSettings,
    'cron: penanda started ditulis sebelum cek pengaturan/WA');
  for (const reason of ['settings-disabled', 'gateway-unknown',
      'meta-credentials-missing', 'fonnte-token-missing',
      'wa-bot-load-failed', 'wa-not-connected']) {
    ok(cron.includes(`_bcBlocked('${reason}')`),
      `cron: early-return memperbarui lastBlockedReason (${reason})`);
  }
  ok(cron.includes('_bcProgress.terminalFailedIds.has(Number(gc.id))'),
    'cron: penerima terminal dilewati sesi berikutnya');
  ok(cron.includes('const bcDone = !guardHeld && retryableFailed === 0;'),
    'cron: done = !guardHeld && retryableFailed===0');
  ok(cron.includes('classifyBroadcastFailure') &&
     cron.includes('recordBroadcastFailure'),
    'cron: klasifikasi + pencatatan gagal satu sumber util');
  ok(cron.includes('isQrisAmountAvailable(\n                      amt0, { excludeInvoiceId:'),
    'cron: nominal lama dicek ketersediaannya walau total sama');
  ok(cron.includes('if (!amtAvailable && Number(inv0.id) > 0)'),
    'cron: tabrak nominal -> ensure alokasi ulang');
  ok(!cron.includes('broadcastDue(_nowBc'),
    'cron: handler tidak lagi memakai broadcastDue lama');
}

console.log(`\n${n} pemeriksaan BC28 catch-up/baseline/gagal-permanen lulus.`);
