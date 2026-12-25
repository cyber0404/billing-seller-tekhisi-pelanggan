'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

const guard = require('../utils/waGuard');

(async () => {
  // Kategori alert dipakai untuk tes dedupe/retry agar hasil sama di
  // jam berapa pun: notification/broadcast/briefing memang ditahan
  // jam tenang 21.00-06.00 WIB (diuji terpisah di bawah), sedangkan
  // alert lolos jam tenang tetapi tetap kena dedupe 10 menit.
  // Dedupe: pesan identik kedua ditahan, fn hanya jalan sekali.
  let calls = 0;
  const fn = async () => { calls++; return true; };
  const a = await guard.run({ to: '081200000001', text: 'halo sama', category: 'alert' }, fn);
  guard._state.lastSentAt = 0;
  const b = await guard.run({ to: '6281200000001', text: 'halo sama', category: 'alert' }, fn);
  ok(a === true && b === false && calls === 1, 'dedupe pesan identik 10 menit');

  // Balasan bot: dedupe pendek 30 detik (peringatan berulang tidak
  // dibalas tiap pesan), tetapi tidak kena jam tenang/pause.
  guard._state.lastSentAt = 0;
  const c = await guard.run({ to: '081200000001', text: 'peringatan sama', category: 'reply' }, fn);
  guard._state.lastSentAt = 0;
  const c2 = await guard.run({ to: '081200000001', text: 'peringatan sama', category: 'reply' }, fn);
  ok(c === true && c2 === false, 'balasan bot identik didedupe 30 detik');

  // Kegagalan kirim tidak meracuni dedupe: retry boleh jalan.
  guard._state.lastSentAt = 0;
  let failCalls = 0;
  const f1 = await guard.run({ to: '081200000002', text: 'coba lagi', category: 'alert' },
    async () => { failCalls++; return false; });
  guard._state.lastSentAt = 0;
  const f2 = await guard.run({ to: '081200000002', text: 'coba lagi', category: 'alert' },
    async () => { failCalls++; return true; });
  ok(f1 === false && f2 === true && failCalls === 2, 'gagal kirim tidak ditahan dedupe saat retry');

  // onHeld memberi alasan agar pemanggil berhenti retry (WA_GUARD_HELD).
  let heldReason = null;
  const h = await guard.run({ to: '081200000001', text: 'halo sama', category: 'alert',
    onHeld: (r) => { heldReason = r; } }, fn);
  ok(h === false && /dedupe/.test(heldReason || ''), 'onHeld melaporkan alasan ditahan');
  ok(guard.isHeldError(guard.heldError('x')), 'heldError dikenali isHeldError');

  // Jeda broadcast/isolir lantai 15 detik walau setting diturunkan.
  ok(guard.gapMsFor('broadcast') >= 15000, 'jeda broadcast minimal 15 detik');
  ok(guard.gapMsFor('isolir') >= 15000, 'jeda isolir minimal 15 detik');
  ok(guard.gapMsFor('notification') >= 4000, 'jeda notifikasi minimal 4 detik');
  ok(guard.gapMsFor('reply') === 1500, 'jeda balasan 1,5 detik');
  ok(typeof guard.status().pending === 'number', 'status antrean tampil');

  // Jam tenang: 21-06 WIB menahan broadcast/briefing/notifikasi,
  // alert/reply/pembayaran lolos. Diuji dengan jam suntikan agar
  // lulus di jam berapa pun tes dijalankan (dulu tes dedupe memakai
  // notification dan gagal tiap malam jam tenang).
  ok(guard.isQuietHours(new Date('2026-12-21T14:00:00Z')) === true, '21.00 WIB masuk jam tenang');
  ok(guard.isQuietHours(new Date('2026-12-21T15:00:00Z')) === true, '22.00 WIB jam tenang');
  ok(guard.isQuietHours(new Date('2026-12-21T22:59:00Z')) === true, '05.59 WIB masih jam tenang');
  ok(guard.isQuietHours(new Date('2026-12-21T23:00:00Z')) === false, '06.00 WIB jam tenang selesai');
  ok(guard.isQuietHours(new Date('2026-12-21T05:00:00Z')) === false, '12.00 WIB bukan jam tenang');
  ok(guard.holdReason('reply') === null, 'reply tidak ditahan');
  ok(guard.holdReason('payment') === null, 'bukti pembayaran tidak ditahan');
  ok(guard.holdReason('alert') === null || /pause|pemutus/.test(guard.holdReason('alert')), 'alert lolos jam tenang');
  for (const cat of ['broadcast', 'briefing', 'notification', 'isolir']) {
    const reason = guard.holdReason(cat);
    ok(guard.isPaused() ? reason === guard.isPaused()
      : guard.isQuietHours() ? /jam tenang/.test(reason || '') : reason === null,
      cat + (guard.isQuietHours() && !guard.isPaused() ? ' ditahan jam tenang' : ' sesuai jam/pause saat ini'));
  }

  // Semua jalur kirim lewat penjaga.
  const bot = read('services/whatsappBot.mjs');
  ok(bot.includes("require('../utils/waGuard.js')"), 'bot memakai waGuard');
  ok((bot.match(/__waGuarded/g) || []).length >= 6, 'sendWA/Image/Document terjaga');
  ok(bot.includes("category: 'reply'"), 'balasan bot kategori reply');
  ok(bot.includes("category: 'broadcast'"), 'broadcast bot kategori broadcast');
  // notifyCustomer: satu-satunya sendMessage(targetJid) harus di
  // dalam waGuard.run kategori notification (bukan bypass), dan
  // tidak ada sendMessage lain di fungsi itu.
  const notifySeg = bot.slice(bot.indexOf('async function notifyCustomer'),
    bot.indexOf('function getMenuText'));
  ok((notifySeg.match(/sock\.sendMessage/g) || []).length === 1 &&
     /waGuard\.run\(\{ to: targetJid, text: greetedText, category: options\.category \|\| 'notification'/.test(notifySeg),
    'notifyCustomer tidak bypass: sendMessage hanya di dalam waGuard');
  const svc = read('services/whatsappService.js');
  ok(svc.includes("require('../utils/waGuard')"), 'gateway Fonnte/Meta terjaga');
  ok(read('services/cronService.js').includes("category: 'broadcast'"), 'broadcast tagihan terjaga');
  ok(read('services/morningBriefingService.js').includes("category: 'briefing'"), 'briefing terjaga');
  ok(read('services/securityWatchdogService.js').includes("category: 'alert'"), 'alert brute-force terjaga');
  const tech = read('services/techWaNotifyService.js');
  ok(tech.includes('maxAttempts') && tech.includes('? 20 : 5'), 'retry antrean pelanggan 5x, pembayaran wajib 20x');
  ok(tech.includes('purgeStaleQueue') && tech.includes('STALE_QUEUE_MINUTES = 60'), 'antrean basi >60 menit dibuang');
  ok(tech.includes('isAppOnlyEvent'), 'event offline/pulih ditolak antrean WA');
  ok(tech.includes('holdReason'), 'antrean menghormati pause/jam tenang');
  ok(read('routes/adminPortal.js').includes('/whatsapp/guard-pause'), 'rute pause darurat ada');
  ok(read('services/fonnteWhatsappService.js').includes("category: 'reply'"), 'balasan webhook Fonnte terjaga');
  ok(read('services/fonnteWhatsappService.js').includes("category: 'manual'"), 'tes Fonnte terjaga');
  ok(svc.includes('WA_GUARD_HELD') || svc.includes('heldError'), 'gateway melempar error ditahan, bukan false diam-diam');
  ok(read('services/cronService.js').includes('guardHeld'), 'broadcast tagihan berhenti saat ditahan');
  ok(read('services/cronService.js').includes('_bcNotify'), 'konfirmasi broadcast ke Telegram+aplikasi');
  ok(read('services/customerService.js').includes("category: 'isolir'"), 'notif isolir kategori khusus anti pemutus arus');
  const guardSrc = read('utils/waGuard.js');
  ok(guardSrc.includes("cat !== 'broadcast' && cat !== 'isolir'"), 'broadcast/isolir terjadwal tidak kena batas global/pemutus');
  ok(read('routes/adminPortal.js').includes('guardHeld'), 'broadcast admin berhenti saat ditahan');
  ok(bot.includes('shouldWarnRateLimit'), 'peringatan rate-limit bot sekali per menit');
  ok(bot.includes('tidak dicoba jalur kedua'), 'notifyCustomer tidak kirim ganda fallback');
  ok(tech.includes('attempts TIDAK'), 'antrean teknisi tidak membakar attempts saat ditahan');
  ok(read('views/admin/whatsapp.ejs').includes('Pause Darurat WA'), 'tombol pause darurat tampil');

  const upd = require('../services/gobesnetUpdateService');
  ok(upd.discoverPermanentFiles(root).includes('utils/waGuard.js'), 'waGuard masuk manifest');
  ok(upd.discoverPermanentFiles(root).includes('scripts/test-wa-guard-anti-spam.js'), 'tes masuk manifest');

  console.log('test-wa-guard-anti-spam:', n, 'pemeriksaan', process.exitCode ? 'GAGAL' : 'lulus');
  process.exit(process.exitCode || 0);
})().catch(e => { console.error(e); process.exit(1); });
