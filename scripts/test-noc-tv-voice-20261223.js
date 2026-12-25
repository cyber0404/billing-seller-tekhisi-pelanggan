'use strict';
// Suara NOC TV 2026-12-23: pembayaran PPPoE lunas bunyi+popup sekali,
// laporan tiap 1 jam, jam tenang 21-06 laporan diam kritis tetap.
// Nama+nominal hanya staf/LAN langsung, tidak bocor publik internet.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const svc = read('services/nocService.js');
const app = read('app-customer.js');
const pub = svc.slice(svc.indexOf('function toPublicNocData'));
ok(!pub.slice(0, pub.indexOf('module.exports')).includes('tvVoice'),
  'toPublicNocData tidak menyertakan tvVoice (nama+nominal)');
const voice = read('services/nocVoiceService.js');
ok(voice.includes('pppoe-payment-') && voice.includes('speechText'),
  'kontrak payments id stabil + speechText');
ok(voice.includes('paymentsLastHour') && voice.includes('noc-summary-'),
  'summary id per jam + pembayaran 1 jam terakhir');
ok(voice.includes('quietHours') && voice.includes('speechAllowed'),
  'quietHours/speechAllowed di kontrak');
ok(voice.includes('fresh') && voice.includes('speak: fresh && !quiet'),
  'speak hanya segar di luar jam tenang');
ok(app.includes("'/api/noc/voice-data'") &&
   app.includes('isLanTvRequest(req.ip, req.headers)'),
  'route voice-data tergerbang staf/LAN');

// Uji fungsi murni isLanTvRequest langsung dari sumber.
const fnSrc = svc.slice(svc.indexOf('function isLanTvRequest'),
  svc.indexOf('let pendingTrafficPeak'));
const isLanTvRequest = new Function(fnSrc + '; return isLanTvRequest;')();
ok(isLanTvRequest('192.168.4.14', {}), 'TV LAN langsung boleh');
ok(isLanTvRequest('::ffff:192.168.4.14', {}), 'IPv4-mapped LAN boleh');
ok(!isLanTvRequest('10.0.0.5', {}), 'IP privat lain bukan TV (audit20 allowlist)');
ok(!isLanTvRequest('192.168.4.15', {}), 'tetangga LAN TV bukan TV');
ok(isLanTvRequest('127.0.0.1', {}), 'loopback boleh');
ok(!isLanTvRequest('127.0.0.1', { 'cf-connecting-ip': '1.2.3.4' }),
  'publik via Cloudflare tunnel ditolak walau IP lokal');
ok(!isLanTvRequest('192.168.4.14', { 'x-forwarded-for': '1.2.3.4' }),
  'XFF ditolak');
ok(!isLanTvRequest('8.8.8.8', {}), 'IP publik ditolak');
ok(!isLanTvRequest('', {}), 'IP kosong ditolak');

// APK TV: logika suara + popup + jam tenang + anti-dobel.
const kt = read('android-tv-noc/app/src/main/java/net/gobes/nocdisplay/voice/NocVoiceLogic.kt');
ok(kt.includes('fun isQuietHour') && kt.includes('21') && kt.includes('6'),
  'jam tenang 21-06 di APK');
ok(kt.includes('fun paymentSpeech') && kt.includes('terbilang'),
  'nominal dibaca terbilang, bukan simbol');
ok(kt.includes('fun sanitizeSpeech'), 'sanitasi IP/kode/simbol sebelum bicara');
const main = read('android-tv-noc/app/src/main/java/net/gobes/nocdisplay/MainActivity.kt');
ok(main.includes('voice-data') && main.includes('showPaymentPopup'),
  'APK polling voice-data + popup pembayaran');
ok(main.includes('lastVoicePaymentId'), 'id pembayaran persisten anti-dobel');
ok(main.includes('lastSummaryId'), 'id summary persisten anti-dobel');
ok(main.includes('KEYCODE_VOLUME_MUTE'), 'remote mute');

console.log(`test-noc-tv-voice-20261223: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
