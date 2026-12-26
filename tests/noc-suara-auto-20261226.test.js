'use strict';
/* /noc suara Cindy langsung aktif saat dibuka (permintaan Imam
 * 26 Des 2026): tidak harus mencet mic; mic untuk mematikan dan
 * pilihan mati diingat. Autoplay browser bisa diblokir tanpa
 * gestur -> status jujur menunggu sekali klik di mana saja.
 * Fixture lokal saja: TANPA pembayaran/BC/isolir/WA live.
 * Jalankan: node --test tests/noc-suara-auto-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const noc = read('views/admin/mikrotik_display.ejs');

/* ── Logika murni dari blok NOC-VOICE-AUTO ──────────────────── */
function loadPure() {
  const start = noc.indexOf('/* NOC-VOICE-AUTO-START */');
  const end = noc.indexOf('/* NOC-VOICE-AUTO-END */');
  assert.ok(start >= 0 && end > start, 'blok logika murni ada');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    noc.slice(start, end) +
    '\nthis.__pure = { NOC_VOICE_PREF_KEY, nocVoiceDefaultEnabled,' +
    ' nocVoiceUiState, nocVoiceGestureOpensVoice };',
    sandbox);
  return sandbox.__pure;
}

test('default aktif; pilihan mati diingat; nilai rusak = aktif', () => {
  const pure = loadPure();
  assert.strictEqual(pure.NOC_VOICE_PREF_KEY,
    'gobes_noc_voice_enabled_v1');
  assert.strictEqual(pure.nocVoiceDefaultEnabled(null), true,
    'belum pernah memilih -> aktif saat dibuka');
  assert.strictEqual(pure.nocVoiceDefaultEnabled('1'), true);
  assert.strictEqual(pure.nocVoiceDefaultEnabled('0'), false,
    'Imam sudah mematikan -> reload tidak memaksa nyala');
  assert.strictEqual(pure.nocVoiceDefaultEnabled('rusak'), true);
  assert.strictEqual(pure.nocVoiceDefaultEnabled(''), true);
});

test('tiga keadaan jujur: mati / menunggu klik / aktif', () => {
  const pure = loadPure();
  const off = pure.nocVoiceUiState(false, false);
  assert.strictEqual(off.mode, 'off');
  assert.strictEqual(off.pressed, 'false');
  assert.strictEqual(off.label, 'Suara: Mati');
  assert.match(off.title, /Nyalakan/);

  const waiting = pure.nocVoiceUiState(true, false);
  assert.strictEqual(waiting.mode, 'waiting');
  assert.strictEqual(waiting.pressed, 'true',
    'keinginan aktif, browser saja yang belum mengizinkan');
  assert.strictEqual(waiting.label, 'Suara: Klik sekali');
  assert.match(waiting.hudMsg, /klik sekali di mana saja/);
  assert.match(waiting.title, /klik tombol ini untuk mematikan/);

  const on = pure.nocVoiceUiState(true, true);
  assert.strictEqual(on.mode, 'on');
  assert.strictEqual(on.label, 'Suara: Aktif');
  assert.match(on.title, /klik untuk mematikan \(pilihan diingat\)/);
});

test('gestur pertama di mana saja membuka; gestur mematikan tidak', () => {
  const pure = loadPure();
  assert.strictEqual(
    pure.nocVoiceGestureOpensVoice('pointerdown', '', false), true);
  assert.strictEqual(
    pure.nocVoiceGestureOpensVoice('touchend', '', false), true);
  assert.strictEqual(
    pure.nocVoiceGestureOpensVoice('keydown', 'Enter', false), true);
  assert.strictEqual(
    pure.nocVoiceGestureOpensVoice('pointerdown', '', true), false,
    'klik tombol mic saat menunggu = mematikan, bukan sapaan dulu');
  assert.strictEqual(
    pure.nocVoiceGestureOpensVoice('keydown', 'v', false), false,
    'tombol V saat menunggu = mematikan');
  assert.strictEqual(
    pure.nocVoiceGestureOpensVoice('keydown', 'V', false), false);
  assert.strictEqual(
    pure.nocVoiceGestureOpensVoice('keydown', 'Escape', false), false);
});

/* ── Kontrak wiring di halaman NOC ──────────────────────────── */
test('HTML awal aktif, init sebelum poll pertama, pilihan disimpan', () => {
  assert.match(noc, /id="ai-voice-toggle-btn" class="btn-noc active"[^>]*aria-pressed="true"/);
  assert.match(noc, /<span id="ai-voice-btn-text">Suara: Aktif<\/span>/);
  assert.match(noc, /id="noc-chat-voice-state">Suara: Aktif \(jawaban dibacakan\)</);
  const iInit = noc.indexOf('initNocVoiceAuto();');
  const iLoad = noc.indexOf('loadData();', iInit - 400);
  assert.ok(iInit >= 0 && iLoad > iInit,
    'suara diaktifkan sebelum poll pertama');
  assert.match(noc, /localStorage\.setItem\(NOC_VOICE_PREF_KEY,/);
  assert.match(noc, /isNocVoiceEnabled \? '1' : '0'/);
  assert.match(noc, /function toggleNocVoice\(forceState\)/);
  assert.match(noc, /onclick="toggleNocVoice\(\)"/);
  assert.match(noc, /onclick="toggleNocVoice\(false\)"/,
    'X HUD tetap mematikan (dan diingat)');
  // Flag NOC dipasang sebelum gobes-audio.js dimuat.
  assert.ok(noc.indexOf('window.__gobesNocVoiceAuto') >= 0 &&
    noc.indexOf('window.__gobesNocVoiceAuto') <
      noc.indexOf('/js/gobes-audio.js'));
});

test('autoplay diblokir: menunggu klik, antre ditahan, tidak basi', () => {
  for (const ev of ['pointerdown', 'keydown', 'touchend']) {
    assert.ok(noc.includes(
      `document.addEventListener('${ev}', onNocVoiceGesture, true)`), ev);
  }
  assert.match(noc, /closest\('#ai-voice-toggle-btn, #ai-voice-hud-close-btn'\)/);
  // Antrean presence/absen/ONT tidak diproses sebelum terbuka.
  assert.match(noc,
    /if \(!isNocVoiceEnabled \|\| !nocVoiceUnlocked \|\| isListeningVoice\) return;/);
  // Presence kedaluwarsa 10 menit: klik jauh sesudahnya tidak
  // membunyikan pengumuman basi.
  assert.match(noc,
    /queueSpeechItem\(\{ text, expiresAt: Date\.now\(\) \+ 10 \* 60 \* 1000 \}\)/);
  // Announcer interface ditahan utuh sampai terbuka (tepat sekali).
  assert.match(noc,
    /if \(isNocVoiceEnabled && nocVoiceUnlocked && !isAiVoiceSpeaking/);
  // Bicara tidak dipaksa saat menunggu; penolakan autoplay tidak
  // jatuh ke suara browser (bisa bunyi basi sesudah gestur).
  assert.match(noc, /if \(!nocVoiceUnlocked\) return;/);
  const iBlocked = noc.indexOf("err.name === 'NotAllowedError'");
  const iFallback = noc.indexOf('fallbackOnce();', iBlocked);
  assert.ok(iBlocked >= 0 && iFallback > iBlocked);
  assert.match(noc.slice(iBlocked, iFallback), /markNocVoiceBlocked\(opts\)/);
  assert.match(noc, /event\.error === 'not-allowed'/);
  // Sapaan yang terblokir diantre ulang untuk gestur pertama.
  assert.match(noc, /if \(opts && opts\.isGreeting\) nocVoiceGreetingPending = true;/);
  assert.match(noc, /if \(nocVoiceGreetingPending\) speakNocVoiceGreeting\(\);/);
});

test('yang tidak boleh rusak tetap ada: fullscreen, speedo, jam tenang', () => {
  assert.match(noc, /id="btn-fullscreen" onclick="toggleFullscreen\(\)"/);
  assert.match(noc, /speedo-pppoe-upload-needle/);
  assert.match(noc, /speedo-voucher-upload-needle/);
  assert.match(noc, /nocNotifyEnabled/);
  const audio = read('public/js/gobes-audio.js');
  assert.match(audio, /function isQuietHours/);
  assert.match(audio, /h >= 21 \|\| h < 6/);
  const web = read('public/js/web-notifications.js');
  assert.match(web, /isQuietHours\(Date\.now\(\)\)/);
});

/* ── gobes-audio: tombol duplikat hanya disembunyikan di NOC ── */
function audioSandbox(nocAuto) {
  const elements = [];
  function makeEl(tag) {
    const el = {
      tag, children: [], style: {}, textContent: '',
      className: '', id: '',
      setAttribute() {},
      appendChild(c) { this.children.push(c); return c; },
      addEventListener() {},
      remove() {}
    };
    elements.push(el);
    return el;
  }
  const document = {
    body: makeEl('body'), head: makeEl('head'), hidden: false,
    readyState: 'complete',
    createElement: makeEl,
    addEventListener() {}
  };
  class FakeAudioContext {
    constructor() { this.state = 'suspended'; this.currentTime = 0;
      this.destination = {}; }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createOscillator() {
      return { type: '', frequency: { value: 0 },
        connect() {}, start() {}, stop() {} };
    }
    createGain() {
      return { gain: { value: 0, setValueAtTime() {},
        linearRampToValueAtTime() {},
        exponentialRampToValueAtTime() {} }, connect() {} };
    }
  }
  const storage = {
    getItem: () => null, setItem() {}
  };
  const window = {
    document, localStorage: storage,
    AudioContext: FakeAudioContext,
    __gobesNocVoiceAuto: nocAuto,
    addEventListener() {}
  };
  const sandbox = {
    window, document, localStorage: storage,
    Audio: class { play() { return Promise.resolve(); } },
    console, setTimeout, clearTimeout,
    Promise, Date, JSON, Math, Intl, encodeURIComponent
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/gobes-audio.js'), sandbox);
  return { sandbox, elements };
}

test('NOC auto: Aktifkan Suara duplikat sembunyi, antre tetap jalan', async () => {
  const env = audioSandbox(true);
  const btn = env.elements.find((e) => e.id === 'gobesEnableSound');
  assert.ok(btn, 'tombol tetap dibuat (halaman lain utuh)');
  assert.strictEqual(btn.style.display, 'none',
    'di NOC status klik-sekali tampil di mic/HUD, bukan dobel');
  const ga = env.sandbox.window.GobesAudio;
  const r = ga.announce({
    kind: 'payment',
    keys: ga.keysForSoundboxEvent(
      { id: 31, type: 'invoice', title: 'Tagihan #777' })
  });
  assert.strictEqual(r, 'queued', 'bunyi menunggu tidak hilang');
  assert.strictEqual(btn.style.display, 'none');
  await ga.unlock();
  assert.strictEqual(ga.isUnlocked(), true);
  assert.strictEqual(ga.pendingCount(), 0, 'antrean dibunyikan');
});

test('halaman lain / Cindy mati diingat: Aktifkan Suara tetap tampil', () => {
  const env = audioSandbox(false);
  const btn = env.elements.find((e) => e.id === 'gobesEnableSound');
  assert.ok(btn);
  assert.strictEqual(btn.style.display, 'flex');
  assert.match(btn.children[0].textContent, /Aktifkan Suara/);
});
