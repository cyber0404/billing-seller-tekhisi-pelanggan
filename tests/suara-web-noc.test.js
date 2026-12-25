'use strict';
/* Suara notifikasi web + NOC (laporan Imam 25 Des 2026):
 * pembayaran lunas web/NOC tidak bunyi, APK bunyi.
 * Fixture lokal saja: TANPA pembayaran live, tanpa server asli.
 * Jalankan: node --test tests/suara-web-noc.test.js */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const matrix = require('../utils/notificationMatrix');
const pure = require('../public/js/gobes-audio.js');

/* ── Jam tenang 21.00-06.00 WIB ─────────────────────────────── */
test('jam tenang WIB: 20.59 bunyi, 21.00-05.59 tenang, 06.00 bunyi', () => {
  const at = (hhmm) => Date.parse(`2026-12-25T${hhmm}:00+07:00`);
  assert.strictEqual(pure.isQuietHours(at('20:59')), false);
  assert.strictEqual(pure.isQuietHours(at('21:00')), true);
  assert.strictEqual(pure.isQuietHours(at('23:30')), true);
  assert.strictEqual(pure.isQuietHours(at('00:30')), true);
  assert.strictEqual(pure.isQuietHours(at('05:59')), true);
  assert.strictEqual(pure.isQuietHours(at('06:00')), false);
  assert.strictEqual(pure.isQuietHours(at('12:00')), false);
  // Sama definisi server matriks.
  for (const t of ['20:59', '21:00', '05:59', '06:00']) {
    assert.strictEqual(pure.isQuietHours(at(t)),
      matrix.isQuietHours(at(t)), t);
  }
});

/* ── Klaim tepat-sekali antar tab/jalur ─────────────────────── */
function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    _map: map
  };
}
test('klaim: tab/jalur kedua kalah, alias invoice menyatukan jalur', () => {
  const storage = fakeStorage(); // localStorage bersama antar tab
  const now = Date.parse('2026-12-25T10:00:00+07:00');
  const notifKeys = pure.keysForNotification({
    id: 55, type: 'payment', category: 'pembayaran',
    popup: { dedupeKey: 'payment:invoice:123:1' },
    payload: { invoiceId: 123, amount: 150000 }
  });
  const soundboxKeys = pure.keysForSoundboxEvent({
    id: 9, type: 'invoice', title: 'Tagihan #123'
  });
  assert.ok(notifKeys.includes('alias:payment-invoice:123'));
  assert.ok(soundboxKeys.includes('alias:payment-invoice:123'));
  // Soundbox duluan (poll 3,5 dtk) -> notifikasi web tidak dobel.
  assert.strictEqual(pure.claim(storage, 'sound', soundboxKeys, now), true);
  assert.strictEqual(pure.claim(storage, 'sound', notifKeys, now + 5000), false);
  // Popup namespace terpisah dari bunyi.
  assert.strictEqual(pure.claim(storage, 'popup', soundboxKeys, now), true);
  assert.strictEqual(pure.claim(storage, 'popup', notifKeys, now), false);
  // Kejadian lain tetap boleh bunyi.
  const other = pure.keysForSoundboxEvent(
    { id: 10, type: 'invoice', title: 'Tagihan #124' });
  assert.strictEqual(pure.claim(storage, 'sound', other, now), true);
  // Alias kedaluwarsa 20 menit: pembayaran ulang invoice sama
  // sesudah rollback tetap bisa bunyi; kunci persis tetap terklaim.
  assert.strictEqual(
    pure.isClaimed(storage, 'sound', ['alias:payment-invoice:123'],
      now + 21 * 60 * 1000), false);
  assert.strictEqual(
    pure.isClaimed(storage, 'sound', ['soundbox:9'],
      now + 21 * 60 * 1000), true);
});

/* ── Matriks web: pembayaran admin popup+bunyi, APK tak berubah ── */
test('web admin pembayaran lunas: popup+bunyi siang, ditunda malam', () => {
  const siang = Date.parse('2026-12-25T10:00:00+07:00');
  const malam = Date.parse('2026-12-25T22:30:00+07:00');
  const notif = {
    id: 7, type: 'payment', severity: 'info',
    title: '💰 Pembayaran lunas INV-123',
    body: 'Budi Santoso periode 12/2026 Rp 150.000 via Admin.',
    dedupeKey: 'payment:invoice:123:1',
    payload: { invoiceId: 123, customerId: 4, amount: 150000 },
    createdTs: siang
  };
  // Matriks APK (presentForRole) tetap badge-saja untuk admin.
  const apk = matrix.presentForRole('admin', notif, 0, siang);
  assert.strictEqual(apk.popup.show, false);
  assert.strictEqual(apk.popup.sound, false);
  // Web/NOC: popup + bunyi, nama+nominal ada di body.
  const web = matrix.adjustWebPresented('admin', apk);
  assert.strictEqual(web.popup.show, true);
  assert.strictEqual(web.popup.sound, true);
  assert.strictEqual(web.popup.badgeOnly, false);
  assert.match(web.body, /Budi Santoso/);
  assert.match(web.body, /Rp 150\.000/);
  // Malam: ditunda jam tenang, tidak bunyi, tidak popup sekarang.
  const apkMalam = matrix.presentForRole('admin',
    { ...notif, createdTs: malam }, 0, malam);
  const webMalam = matrix.adjustWebPresented('admin', apkMalam);
  assert.strictEqual(webMalam.popup.show, false);
  assert.strictEqual(webMalam.popup.sound, false);
  assert.ok(webMalam.popup.holdUntil > malam);
  // Keputusan Imam: pendaftaran baru = kejadian penting admin
  // web/NOC popup+bunyi+bicara; info sistem biasa badge-saja.
  const info = matrix.adjustWebPresented('admin',
    matrix.presentForRole('admin', {
      id: 8, type: 'customer_new', title: 'Pelanggan baru',
      body: 'x', dedupeKey: 'cust:1', payload: {}, createdTs: siang
    }, 0, siang));
  assert.strictEqual(info.popup.show, true);
  assert.strictEqual(info.popup.sound, true);
  // Kritis admin bunyi termasuk malam (tembus jam tenang).
  const kritis = matrix.presentForRole('admin', {
    id: 9, type: 'router_down', severity: 'critical',
    title: 'Router mati', body: 'x', dedupeKey: 'rd:1',
    payload: {}, createdTs: malam
  }, 0, malam);
  assert.strictEqual(kritis.popup.critical, true);
  assert.strictEqual(kritis.popup.show, true);
  assert.strictEqual(kritis.popup.sound, true);
  // Teknisi tidak menerima kategori pembayaran sama sekali.
  assert.strictEqual(matrix.roleCanSee('tech', 'payment',
    { amount: 150000 }, 3), false);
  // Kasir/seller/kolektor pembayaran bunyi (matriks lama tetap).
  for (const [role, payload, actor] of [
    ['cashier', {}, 2], ['seller', { agentId: 5 }, 5],
    ['collector', { collectorId: 6, employeeId: 6 }, 6]]) {
    const p = matrix.presentForRole(role,
      { ...notif, payload: { ...notif.payload, ...payload } },
      actor, siang);
    assert.strictEqual(p.popup.show, true, role);
    assert.strictEqual(p.popup.sound, true, role);
  }
});

/* ── Browser fixture: autoplay diblokir -> tombol + antre ───── */
function browserSandbox(storage) {
  const listeners = {};
  const elements = [];
  function makeEl(tag) {
    const el = {
      tag, children: [], style: {}, textContent: '',
      className: '', id: '',
      setAttribute() {}, appendChild(c) { this.children.push(c); return c; },
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      remove() {}
    };
    elements.push(el);
    return el;
  }
  const document = {
    body: makeEl('body'), head: makeEl('head'), hidden: false,
    createElement: makeEl,
    addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); }
  };
  let ctxCreated = 0;
  let oscillators = 0;
  class FakeAudioContext {
    constructor() {
      ctxCreated++;
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = {};
    }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createOscillator() {
      oscillators++;
      return {
        type: '', frequency: { value: 0 },
        connect() {}, start() {}, stop() {}
      };
    }
    createGain() {
      return {
        gain: {
          value: 0, setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {}
        },
        connect() {}
      };
    }
  }
  const speechUrls = [];
  class FakeAudio {
    constructor(url) { speechUrls.push(url); }
    play() { if (this.onended) setTimeout(() => this.onended(), 1);
      return Promise.resolve(); }
  }
  const window = {
    document, localStorage: storage,
    AudioContext: FakeAudioContext,
    addEventListener() {}
  };
  const sandbox = {
    window, document, localStorage: storage,
    Audio: FakeAudio, console, setTimeout, clearTimeout,
    Promise, Date, JSON, Math, Intl, encodeURIComponent
  };
  sandbox.globalThis = sandbox;
  return {
    sandbox, listeners, elements, speechUrls,
    stats: () => ({ ctxCreated, oscillators })
  };
}

test('autoplay: konteks tidak dibuat saat polling, tombol jelas, ' +
     'bunyi menunggu dibunyikan tepat sekali sesudah gestur', async () => {
  const storage = fakeStorage();
  const env = browserSandbox(storage);
  vm.createContext(env.sandbox);
  vm.runInContext(read('public/js/gobes-audio.js'), env.sandbox);
  const ga = env.sandbox.window.GobesAudio;
  assert.ok(ga, 'GobesAudio terpasang');
  // Tombol Aktifkan Suara tampil sejak awal (sebelum ada kejadian).
  const btn = env.elements.find((e) => e.id === 'gobesEnableSound');
  assert.ok(btn, 'tombol Aktifkan Suara ada');
  assert.match(btn.children[0].textContent, /Aktifkan Suara/);
  // Pembayaran datang sebelum gestur: TIDAK membuat AudioContext,
  // bunyi diantre, bukan hilang diam-diam.
  const keys = ga.keysForSoundboxEvent(
    { id: 21, type: 'invoice', title: 'Tagihan #321' });
  const r1 = ga.announce({
    kind: 'payment', keys,
    speech: 'Pembayaran tagihan Budi sebesar seratus lima puluh ribu rupiah lunas.'
  });
  assert.strictEqual(r1, 'queued');
  assert.strictEqual(env.stats().ctxCreated, 0,
    'AudioContext tidak boleh lahir dari polling');
  assert.strictEqual(ga.pendingCount(), 1);
  assert.match(btn.children[1].textContent, /1 bunyi menunggu/);
  // Jalur kedua kejadian sama saat masih terkunci: tidak antre dobel
  // (kunci alias sama persis dari notifikasi web).
  const keys2 = ga.keysForNotification({
    id: 99, type: 'payment', category: 'pembayaran',
    popup: { dedupeKey: 'payment:invoice:321:1' },
    payload: { invoiceId: 321, soundboxId: 21 }
  });
  ga.announce({ kind: 'payment', keys: keys2 });
  // Gestur pengguna membuka suara -> antrean bunyi tepat sekali.
  await ga.unlock();
  assert.strictEqual(env.stats().ctxCreated, 1);
  assert.strictEqual(ga.isUnlocked(), true);
  assert.strictEqual(btn.style.display, 'none');
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(env.stats().oscillators >= 2, 'bel kasir bunyi');
  assert.strictEqual(env.speechUrls.length, 1, 'ucapan tepat sekali');
  assert.match(decodeURIComponent(env.speechUrls[0]), /Budi/);
  // Kejadian sama datang lagi (tab/jalur lain): duplicate, diam.
  const before = env.stats().oscillators;
  assert.strictEqual(ga.announce({ kind: 'payment', keys }), 'duplicate');
  assert.strictEqual(env.stats().oscillators, before);
});

/* ── Kontrak sumber: patokan AliJaya + tambahan Imam ────────── */
test('kontrak: urutan muat, NOC bersesi saja, tanpa konteks polling', () => {
  const sidebar = read('views/admin/partials/sidebar.ejs');
  const iAudio = sidebar.indexOf('/js/gobes-audio.js');
  const iSound = sidebar.indexOf('/js/soundbox.js');
  const iNotif = sidebar.indexOf('/js/web-notifications.js');
  assert.ok(iAudio >= 0 && iAudio < iSound && iSound < iNotif,
    'gobes-audio -> soundbox -> web-notifications');
  for (const f of ['views/agent/dashboard.ejs',
                   'views/collector/dashboard.ejs',
                   'views/tech/partials/header.ejs']) {
    const s = read(f);
    assert.ok(s.indexOf('gobes-audio.js') >= 0 &&
      s.indexOf('gobes-audio.js') < s.indexOf('web-notifications.js'), f);
  }
  const noc = read('views/admin/mikrotik_display.ejs');
  assert.match(noc, /nocNotifyEnabled/);
  assert.ok(noc.indexOf('nocNotifyEnabled') <
    noc.indexOf('/js/gobes-audio.js'), 'skrip NOC di dalam gerbang sesi');
  const app = read('app-customer.js');
  assert.match(app, /nocNotifyEnabled: Boolean\(req\.session\?\.\isAdmin/);
  assert.match(app, /adjustWebPresented\(actor\.role/);
  // Tidak ada AudioContext di jalur polling web/soundbox.
  for (const f of ['public/js/soundbox.js',
                   'public/js/web-notifications.js']) {
    const s = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/new\s+\(?window\.AudioContext|new AudioContext/.test(s), f);
  }
  // Fitur patokan AliJaya tetap ada: toggle, tes, live feed,
  // bel kasir + ucapan, sirine keamanan, briefing soundbox.
  const soundbox = read('public/js/soundbox.js');
  for (const needle of ['toggleAdminSoundbox', 'testSoundboxVoice',
                        'soundbox:event', 'admin_soundbox_enabled',
                        'security_alert', 'morning_briefing']) {
    assert.ok(soundbox.includes(needle), 'soundbox: ' + needle);
  }
  const briefing = read('services/morningBriefingService.js');
  assert.match(briefing, /type: 'morning_briefing'/);
  // Scanner pembayaran: payload amount+soundboxId, body nominal angka.
  const adminNotify = read('services/adminNotifyService.js');
  assert.match(adminNotify, /soundboxId: r\.id/);
  assert.match(adminNotify, /amount: Number\(r\.amount\)/);
});

/* ── Bicara, bukan hanya bunyi (laporan Imam 25 Des 13.32) ──── */
test('speechForNotification: admin nama+nominal, teknisi bersih', () => {
  const admin = pure.speechForNotification({
    title: '💰 Pembayaran lunas INV-123',
    body: 'Budi Santoso Rp 150.000 via DANA.',
    payload: { amount: 150000 }
  }, 'admin');
  assert.match(admin, /Budi Santoso/);
  assert.match(admin, /Rp 150\.000/);
  assert.ok(!/INV|💰/.test(admin), admin);
  const adminSpeech = pure.speechForNotification({
    speech: 'Pembayaran tagihan Budi berhasil lunas.',
    payload: { amount: 150000 }
  }, 'admin');
  assert.match(adminSpeech, /150000/);
  const tech = pure.speechForNotification({
    speech: 'Tiket Budi alamat 10.0.0.1 sebesar Rp 150.000 kode ABCDEFGHIJ12.',
    payload: { amount: 150000 }
  }, 'tech');
  assert.match(tech, /Budi/);
  assert.ok(!/150|10\.0|ABCDEFGHIJ/.test(tech), tech);
});

test('kontrak bicara: web meneruskan speech, fallback browser, ' +
     'sesi teknisi/kolektor boleh TTS, APK cadangan judul+isi', () => {
  const web = read('public/js/web-notifications.js');
  assert.match(web, /speech: ga\.speechForNotification\(n, myRole\)/);
  assert.match(web, /notifikasi tertunda yang sekarang ditampilkan/);
  const audio = read('public/js/gobes-audio.js');
  assert.match(audio, /speechSynthesis/);
  assert.match(audio, /utter\.lang = 'id-ID'/);
  assert.match(audio, /speakWithBrowser\(text\)/);
  const portal = read('routes/adminPortal.js');
  assert.match(portal, /req\.session\?\.isTechnician/);
  assert.match(portal, /req\.session\?\.isCollector/);
  const apk = read('android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
  assert.match(apk, /listOf\(title, body\)/);
});
test('Cindy perempuan natural + simbol tidak dibaca', () => {
  for (const f of ['public/js/gobes-audio.js',
                   'views/admin/mikrotik_display.ejs',
                   'views/admin/voice_assistant.ejs']) {
    const s = read(f);
    assert.match(s, /gadis\|damayanti/, f);
    assert.match(s, /0\.96/, f);
    assert.match(s, /1\.04/, f);
  }
  const apk = read('android-app/app/src/main/java/net/gobes/billing/service/SoundboxSpeakerHelper.kt');
  assert.match(apk, /setSpeechRate\(0\.96f\)/);
  assert.match(apk, /setPitch\(1\.04f\)/);
  assert.match(apk, /damayanti/);
  const tts = read('services/voiceTtsService.js');
  assert.match(tts, /alamat jaringan/);
  assert.match(tts, /terbilang\(cleanNum\) \+ ' rupiah'/);
});
test('admin web/NOC semua kejadian penting bunyi+bicara', () => {
  const siang = Date.parse('2026-12-25T10:00:00+07:00');
  for (const type of ['ticket_new', 'router_down', 'attendance_in',
                      'stock_critical', 'registration_new',
                      'hourly_report_admin', 'isolated']) {
    const web = matrix.adjustWebPresented('admin',
      matrix.presentForRole('admin', {
        id: 1, type, severity: type === 'router_down' ? 'critical' : 'info',
        title: 'Kejadian', body: 'Budi', speech: 'Kejadian Budi.',
        dedupeKey: type + ':1', payload: {}, createdTs: siang
      }, 0, siang));
    assert.strictEqual(web.popup.show, true, type);
    assert.strictEqual(web.popup.sound, true, type);
  }
});
test('NOC gauge kecil unggah PPPoE+Voucher skala otomatis', () => {
  const noc = read('views/admin/mikrotik_display.ejs');
  for (const role of ['pppoe', 'voucher']) {
    assert.ok(noc.includes(`speedo-${role}-upload-needle`), role);
    assert.ok(noc.includes(`speedo-${role}-upload-arc`), role);
    assert.ok(noc.includes(`speedo-${role}-upload-scale`), role);
  }
  assert.match(noc, /stableSpeedoScale\(role \+ '-upload'/);
  assert.match(noc, /\.speedo-upload-gauge svg/);
});
