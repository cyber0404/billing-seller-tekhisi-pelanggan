'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) { n++; if (!cond) { console.error('FAIL', label); process.exitCode = 1; } }
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

const update = read('views/admin/update.ejs');
ok(update.includes('gobesnetDismissStatus'), 'banner hasil update bisa ditutup');
ok(update.includes('gobesnet-update-status-dismissed'), 'banner sama tidak tampil berulang sesudah ditutup');
ok(!update.includes("gobesnetLast.version || '-'"), 'tidak ada lagi Gagal Versi -');
ok(update.includes('Versi lama tetap dipakai'), 'label versi lama jujur');

const routes = read('routes/adminPortal.js');
ok(routes.includes('_updateFailureLogSeen'), 'log update gagal identik didedupe');
ok(routes.includes('15 * 60 * 1000'), 'dedupe log update 15 menit');

const watchdog = read('services/securityWatchdogService.js');
ok(watchdog.includes('appAlertCooldown'), 'alert brute-force aplikasi ada cooldown');
ok(watchdog.includes('60 * 60 * 1000'), 'cooldown alert 1 jam');
ok(watchdog.includes('Alert boleh ditahan cooldown, blokir tetap jalan'), 'blokir tetap jalan walau alert ditahan');

const soundbox = read('public/js/soundbox.js');
ok(soundbox.includes('claimPopup'), 'toast identik didedupe');
ok(soundbox.includes('container.children.length >= maxToast'), 'toast maksimal 3 sekaligus');

const noc = read('views/admin/mikrotik_display.ejs');
ok(noc.includes('[...new Set(tickerItems)]'), 'running text NOC tanpa item dobel');
ok(noc.includes('__nocTickerSignature'), 'running text tidak restart tiap polling');
// Suara AI NOC satu jalur, tidak dobel.
ok(noc.includes('aiVoiceSpeechSeq'), 'suara AI punya nomor urut anti callback basi');
ok(noc.includes('if (!isCurrent() || started || fallbackUsed) return'), 'fallback browser hanya bila audio server belum bunyi');
ok(noc.includes('if (started) finishNocVoiceSpeech(seq, onComplete)'), 'audio server sudah bunyi lalu error tidak diulang jalur lain');
ok(noc.includes('silenceNocVoiceOutputs()'), 'kedua keluaran suara didiamkan sebelum ucapan baru');
ok(noc.includes('voiceResultHandled'), 'hasil pengenal suara ditangani sekali saja');
ok(!noc.includes('speakWithBrowserSpeech(text, onComplete)'), 'tidak ada fallback lama tanpa penjaga urutan');

const svc = require('../services/gobesnetUpdateService');
ok(svc.PERMANENT_FILES.includes('scripts/test-anti-spam-notif.js'), 'tes anti-spam masuk file permanen');
ok(svc.discoverPermanentFiles(root).includes('scripts/test-anti-spam-notif.js'), 'tes anti-spam terdiscovery manifest');

console.log('test-anti-spam-notif:', n, 'pemeriksaan', process.exitCode ? 'GAGAL' : 'lulus');
