'use strict';
/**
 * Regresi insiden spam WA "AP VOUCHER PULIH" beruntun sesudah scan QR.
 * Tanpa kirim WA asli: pengirim antrean diganti fixture, nomor/kunci uji unik.
 * - Baseline awal/restart: AP/PPPoE/router yang sudah pulih/offline
 *   sebelum restart tidak diumumkan massal.
 * - Antrean lama/stale + sisa pending offline/pulih dibuang, bukan
 *   dikirim saat WA reconnect/startup.
 * - Routing: AP/ONT/PPPoE offline-pulih Telegram + aplikasi
 *   Admin/Teknisi; WA internal hanya brute-force + briefing pagi
 *   selain balasan bot/manual/bukti bayar ke pelanggan.
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }
const stamp = Date.now();
const db = require('../config/database');
const guard = require('../utils/waGuard');
const tgGuard = require('../utils/telegramGuard');
tgGuard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-baseline'] });
tgGuard.__setSenderForTest(async () => true);

(async () => {
  // ── waGuard: nested tidak deadlock, antrean sebelum reconnect gugur ──
  guard._state.lastSentAt = 0;
  const nested = await Promise.race([
    guard.run({ to: '081200000101', text: 'luar ' + stamp, category: 'alert' },
      () => guard.run({ to: '081200000101', text: 'dalam ' + stamp, category: 'notification' },
        async () => true)),
    new Promise(r => setTimeout(() => r('timeout'), 5000))
  ]);
  ok(nested === true, 'waGuard berlapis tidak deadlock antrean');

  guard._state.lastSentAt = 0;
  let releaseBlock;
  const blocker = guard.run({ to: '081200000102', text: 'blokir ' + stamp, category: 'alert' },
    () => new Promise(r => { releaseBlock = () => r(true); }));
  await new Promise(r => setTimeout(r, 50));
  let staleSent = false, replySent = false;
  const staleJob = guard.run(
    { to: '081200000103', text: 'AP pulih lama ' + stamp, category: 'notification' },
    async () => { staleSent = true; return true; });
  const replyJob = guard.run(
    { to: '081200000103', text: 'balasan bot ' + stamp, category: 'reply' },
    async () => { replySent = true; return true; });
  guard.invalidatePendingAutomatic('uji reconnect');
  guard._state.lastSentAt = 0;
  releaseBlock();
  const [staleRes, replyRes] = await Promise.all([staleJob, replyJob, blocker]);
  ok(staleRes === false && staleSent === false,
    'antrean notifikasi sebelum WA reconnect dibuang, tidak terkirim');
  ok(replyRes === true && replySent === true,
    'balasan bot tidak ikut digugurkan reconnect');
  ok(read('utils/waGuard.js').includes('MAX_QUEUE_AGE_MS'),
    'antrean otomatis basi >10 menit dibuang waGuard');
  ok(read('utils/waGuard.js').includes('3 kiriman otomatis/10 menit'),
    'ledakan ke satu nomor dibatasi walau pesan berbeda');

  // ── Antrean WA teknisi: routing + purge sisa lama ──
  const techWa = require('../services/techWaNotifyService');
  const phone = '081200000104';
  const rejected = techWa.enqueue({
    dedupeKey: `uji-ap-pulih-${stamp}`, phone, type: 'ap_voucher_online',
    message: '🟢 *AP VOUCHER PULIH*\nLokasi/AP: Uji'
  });
  ok(rejected.whatsappQueued === 0 && rejected.telegramQueued === 1,
    'AP pulih masuk Telegram, ditolak antrean WA');
  const rejected2 = techWa.enqueue({
    dedupeKey: `uji-ap-pulih2-${stamp}`, phone, type: 'info',
    message: '🟢 *AP VOUCHER PULIH* uji'
  });
  ok(rejected2.whatsappQueued === 0, 'pesan AP pulih tidak masuk WA walau type disamarkan');
  ok(techWa.isAppOnlyEvent('ont_offline', '') &&
     techWa.isAppOnlyEvent('mass_online', '') &&
     techWa.isAppOnlyEvent('router_up', '') &&
     !techWa.isAppOnlyEvent('attendance_checkin', 'absen masuk'),
    'klasifikasi offline/pulih tepat, absen internal Telegram bukan WA');

  techWa.purgeStaleQueue(); // pastikan tabel ada
  const ins = db.prepare(`INSERT INTO tech_wa_notifications
    (dedupe_key, recipient_phone, recipient_role, event_type, message, status, created_at)
    VALUES (?, ?, 'admin', ?, ?, 'pending', datetime(NOW_LOCAL(), ?))`);
  ins.run(`uji-sisa-ap-${stamp}`, phone, 'ap_voucher_online',
    '🟢 *AP VOUCHER PULIH* sisa versi lama', '-5 minutes');
  ins.run(`uji-basi-${stamp}`, phone, 'attendance_checkin',
    'absen lama basi', '-2 hours');
  ins.run(`uji-segar-${stamp}`, phone, 'attendance_checkin',
    'absen segar uji', '-1 minutes');
  const purged = techWa.purgeStaleQueue();
  ok(purged.appOnly >= 1 && purged.internal >= 1, 'purge membuang sisa AP + internal WA lama');
  const rowOf = (key) => db.prepare(
    'SELECT status FROM tech_wa_notifications WHERE dedupe_key=?').get(key);
  ok(rowOf(`uji-sisa-ap-${stamp}`).status === 'failed', 'pending AP pulih lama mati, tidak terkirim');
  ok(rowOf(`uji-basi-${stamp}`).status === 'failed', 'pending basi >60 menit mati');
  ok(rowOf(`uji-segar-${stamp}`).status === 'failed',
    'pending absen internal segar pun dibuang dari WA (kini Telegram)');

  const sentTo = [];
  techWa.__setSenderForTest(async (to, message) => { sentTo.push(message); return true; });
  try { await techWa.processQueue(50); } finally { techWa.__setSenderForTest(null); }
  ok(sentTo.length === 0,
    'proses antrean WA tidak mengirim internal/spam lama sama sekali');
  db.prepare('DELETE FROM tech_wa_notifications WHERE dedupe_key LIKE ?')
    .run(`uji-%-${stamp}`);

  // ── Baseline AP sesudah restart: sudah online = diam ──
  const ap = require('../services/apVoucherService');
  const routerKey = 'uji-baseline-' + stamp;
  ap.ensureTables();
  const now = Date.now();
  db.prepare(`INSERT INTO ap_voucher_state
    (router_key,secret_name,state,since_ts,last_seen_ts,offline_since_ts,
     notified_offline_ts,last_alert_ts,updated_ts)
    VALUES (?,?, 'offline', ?, ?, ?, ?, ?, ?)`)
    .run(routerKey, 'AP-UJI-BASELINE', now - 7200000, now - 7200000,
      now - 7200000, now - 3600000, now - 7 * 3600000, now - 3600000);
  const mkAp = (online, t) => ap.classify({
    secrets: [{ name: 'AP-UJI-BASELINE', service: 'pppoe' }],
    active: online ? [{ name: 'AP-UJI-BASELINE', service: 'pppoe' }] : [],
    customers: [], profiles: [], interfaces: [], salesBySeller: new Map(),
    routerKey, now: t, available: true
  });
  ap._internals.resetPresenceBaseline(); // simulasi restart proses
  ok(ap.processPresence(mkAp(true, now), { now }).length === 0,
    'baseline restart: AP sudah pulih tidak diumumkan');
  ok(ap.processPresence(mkAp(false, now + 60000), { now: now + 60000 }).length === 0,
    'sesudah baseline AP baru offline belum bunyi');
  const offEv = ap.processPresence(mkAp(false, now + 16 * 60000), { now: now + 16 * 60000 });
  ok(offEv.length === 1 && offEv[0].type === 'ap_voucher_offline',
    'offline nyata sesudah baseline tetap event aplikasi');
  db.prepare('DELETE FROM ap_voucher_state WHERE router_key=?').run(routerKey);

  // Dispatch AP massal: satu notifikasi aplikasi, nol WA.
  const adminNotify = require('../services/adminNotifyService');
  adminNotify.notify({ dedupeKey: `uji-baseline-tabel-${stamp}`, type: 'uji',
    title: 'uji', body: 'uji', ts: now });
  const beforeApp = db.prepare(
    "SELECT COUNT(*) c FROM admin_notifications WHERE type='ap_voucher_online'").get().c;
  const massEvents = Array.from({ length: 7 }, (_, i) => ({
    type: 'ap_voucher_online', secretName: `AP-UJI-MASSAL-${stamp}-${i}`,
    locationName: `Lokasi ${i}`, offlineSince: now - 3600000, duration: '1 jam',
    dedupeKey: `ap_voucher_online:uji:${stamp}:${i}`
  }));
  const dispatched = ap.dispatchEvents(massEvents);
  const afterApp = db.prepare(
    "SELECT COUNT(*) c FROM admin_notifications WHERE type='ap_voucher_online'").get().c;
  ok(dispatched.whatsappQueued === 0, 'dispatch AP tidak mengantre WhatsApp');
  ok(afterApp - beforeApp === 1, '7 AP pulih diringkas satu notifikasi aplikasi');
  db.prepare("DELETE FROM admin_notifications WHERE dedupe_key LIKE ?")
    .run(`%uji%${stamp}%`);

  // ── Baseline PPPoE + router sesudah restart ──
  const techMon = require('../services/techMonitoringService');
  const custId = 987000000 + (stamp % 100000);
  techMon._internals.ensureTables();
  db.prepare(`INSERT OR REPLACE INTO tech_monitor_presence
    (customer_id,username,state,since_ts,last_seen_ts,offline_since_ts,notified_offline_ts,router_key,updated_ts)
    VALUES (?, 'uji-baseline', 'offline', ?, ?, ?, ?, '', ?)`)
    .run(custId, now - 7200000, now - 7200000, now - 7200000, now - 3600000, now - 3600000);
  techMon._internals.resetBaselines();
  const pppoeEvents = techMon._internals.processPresence(
    [{ id: custId, name: 'Uji Baseline', status: 'active', pppoe_username: 'uji-baseline' }],
    new Set(['uji-baseline']), { now, anyRouterUp: true });
  ok(pppoeEvents.length === 0, 'baseline restart: PPPoE sudah pulih tidak diumumkan massal');
  db.prepare('DELETE FROM tech_monitor_presence WHERE customer_id=?').run(custId);

  const rKey = 'uji-router-' + stamp;
  db.prepare(`INSERT INTO tech_monitor_router_state
    (router_key,name,state,since_ts,last_seen_ts,notified_ts)
    VALUES (?, 'Uji Router', 'down', ?, ?, ?)`)
    .run(rKey, now - 7200000, now - 7200000, now - 3600000);
  techMon._internals.resetBaselines();
  const routerEvents = techMon._internals.processRouterStates(
    [{ key: rKey, name: 'Uji Router', connected: true }], now);
  ok(routerEvents.length === 0, 'baseline restart: router sudah pulih tidak diumumkan');
  db.prepare('DELETE FROM tech_monitor_router_state WHERE router_key=?').run(rKey);

  // ── Sweep routing/bypass di kode ──
  const apSrc = read('services/apVoucherService.js');
  ok(!apSrc.includes('techWaNotifyService') && !apSrc.includes('enqueueAdmins'),
    'AP tidak punya jalur WA sama sekali');
  const genie = read('config/genieacs.js');
  ok(!genie.includes('sendMonitoringAlert') && genie.includes('notifyMonitoringApp'),
    'monitoring ONT GenieACS Telegram+aplikasi + baseline');
  const bot = read('services/whatsappBot.mjs');
  const monFn = bot.slice(bot.indexOf('export async function sendMonitoringAlert'),
    bot.indexOf('export function parseSpintax'));
  ok(monFn.includes('telegramViaAdminNotify: true') && !monFn.includes('sock.sendMessage'),
    'sendMonitoringAlert Telegram+aplikasi, tidak bisa kirim WA lagi');
  ok(bot.includes("invalidatePendingAutomatic('WA reconnect/scan QR')") &&
     bot.includes('purgeStaleQueue()'),
    'WA reconnect/scan QR membuang antrean lama dulu');
  ok(read('services/nocService.js').includes('whatsappQueued: 0'),
    'ONT offline/pulih NOC Telegram+aplikasi, WA 0');
  for (const f of ['config/customerTag.js', 'config/genieacs-commands.js']) {
    ok(read(f).includes("category: 'reply'") && read(f).includes('waGuard.run'),
      f + ' balasan bot lewat waGuard');
  }
  ok(read('services/fonnteWhatsappService.js').includes('__waGuarded'),
    'gateway Fonnte satu pintu waGuard');
  ok(read('services/metaWhatsappService.js').includes('__waGuarded'),
    'gateway Meta satu pintu waGuard');
  ok(read('services/morningBriefingService.js').includes("category: 'briefing'") &&
     read('services/morningBriefingService.js').includes("type: 'briefing_sore'"),
    'briefing pagi WA, sore Telegram');
  ok(read('services/securityWatchdogService.js').includes("category: 'alert'"),
    'alert keamanan tetap jalan kategori alert');
  const upd = require('../services/gobesnetUpdateService');
  ok(upd.discoverPermanentFiles(root).includes('scripts/test-wa-spam-baseline-antrean.js'),
    'tes regresi masuk manifest permanen');

  tgGuard.__setSenderForTest(null);
  tgGuard.__setConfigForTest(null);
  db.prepare("DELETE FROM telegram_notifications WHERE dedupe_key LIKE ?").run(`%${stamp}%`);
  console.log('test-wa-spam-baseline-antrean:', n, 'pemeriksaan',
    process.exitCode ? 'GAGAL' : 'lulus');
})().catch(e => { console.error(e); process.exitCode = 1; });
