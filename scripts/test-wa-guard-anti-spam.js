'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

const guard = require('../utils/waGuard');

(async () => {
  // Dedupe: pesan identik kedua ditahan, fn hanya jalan sekali.
  let calls = 0;
  const fn = async () => { calls++; return true; };
  const a = await guard.run({ to: '081200000001', text: 'halo sama', category: 'notification' }, fn);
  const b = await guard.run({ to: '6281200000001', text: 'halo sama', category: 'notification' }, fn);
  ok(a === true && b === false && calls === 1, 'dedupe pesan identik 10 menit');

  // Balasan bot tidak kena dedupe/jam tenang.
  const c = await guard.run({ to: '081200000001', text: 'halo sama', category: 'reply' }, fn);
  ok(c === true, 'balasan bot lolos dedupe');

  // Jam tenang: 21-06 WIB menahan broadcast, alert lolos.
  ok(guard.holdReason('reply') === null, 'reply tidak ditahan');
  ok(guard.holdReason('payment') === null, 'bukti pembayaran tidak ditahan');
  ok(guard.holdReason('alert') === null || /pause|pemutus/.test(guard.holdReason('alert')), 'alert lolos jam tenang');

  // Semua jalur kirim lewat penjaga.
  const bot = read('services/whatsappBot.mjs');
  ok(bot.includes("require('../utils/waGuard.js')"), 'bot memakai waGuard');
  ok((bot.match(/__waGuarded/g) || []).length >= 6, 'sendWA/Image/Document terjaga');
  ok(bot.includes("category: 'reply'"), 'balasan bot kategori reply');
  ok(bot.includes("category: 'broadcast'"), 'broadcast bot kategori broadcast');
  ok(!/await sock\.sendMessage\(targetJid, \{ text \}\)/.test(bot), 'notifyCustomer tidak bypass');
  const svc = read('services/whatsappService.js');
  ok(svc.includes("require('../utils/waGuard')"), 'gateway Fonnte/Meta terjaga');
  ok(read('services/cronService.js').includes("category: 'broadcast'"), 'broadcast tagihan terjaga');
  ok(read('services/morningBriefingService.js').includes("category: 'briefing'"), 'briefing terjaga');
  ok(read('services/securityWatchdogService.js').includes("category: 'alert'"), 'alert brute-force terjaga');
  const tech = read('services/techWaNotifyService.js');
  ok(tech.includes('attempts >= 5'), 'retry antrean teknisi maks 5x');
  ok(tech.includes('Kedaluwarsa >24 jam'), 'antrean basi dibuang');
  ok(tech.includes('holdReason'), 'antrean menghormati pause/jam tenang');
  ok(read('routes/adminPortal.js').includes('/whatsapp/guard-pause'), 'rute pause darurat ada');
  ok(read('views/admin/whatsapp.ejs').includes('Pause Darurat WA'), 'tombol pause darurat tampil');

  const upd = require('../services/gobesnetUpdateService');
  ok(upd.discoverPermanentFiles(root).includes('utils/waGuard.js'), 'waGuard masuk manifest');
  ok(upd.discoverPermanentFiles(root).includes('scripts/test-wa-guard-anti-spam.js'), 'tes masuk manifest');

  console.log('test-wa-guard-anti-spam:', n, 'pemeriksaan', process.exitCode ? 'GAGAL' : 'lulus');
})().catch(e => { console.error(e); process.exitCode = 1; });
