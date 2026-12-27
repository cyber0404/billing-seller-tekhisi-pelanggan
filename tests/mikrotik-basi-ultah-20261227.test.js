'use strict';
/* (6) Data MikroTik basi berlabel umur + berbatas, secret terhapus
   tidak diumumkan offline dari roster basi.
   (11) Ucapan ulang tahun WA 07.00 WIB hidup: sopan, anti-dobel,
   tanpa promo. Fixture fiktif lokal saja: tanpa WA/MikroTik asli,
   tanpa pembayaran/BC/isolir.
   Jalankan: node --test tests/mikrotik-basi-ultah-20261227.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-basi-'));
process.env.NOC_PRESENCE_FILE = path.join(tmp, 'presence.json');
process.env.NOC_TOP_PANELS_FILE = path.join(tmp, 'top.json');
process.env.NOC_TRAFFIC_STATS_FILE = path.join(tmp, 'traffic.json');
process.env.NOC_ONT_OFFLINE_FILE = path.join(tmp, 'ont.json');

const db = new DatabaseSync(':memory:');
db.exec(`
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
  birth_date TEXT, status TEXT, pppoe_username TEXT);
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
INSERT INTO customers VALUES
 (1,'Budi','081200000001','1990-12-27','active','budi'),
 (2,'Promo','081200000002','1992-12-27','aktif','promo'),
 (3,'Susp','081200000003','1990-12-27','suspended','susp'),
 (4,'Tanpa HP','  ','1990-12-27','active','tanpahp'),
 (5,'Held','081200000005','1991-12-28','active','held'),
 (6,'Uncertain','081200000006','1991-12-29','active','uncertain'),
 (7,'Kabisat','081200000007','2000-02-29','active','kabisat');
`);

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'axios' || request === 'node-cron') return {};
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (k, d) => d, getSettings: () => ({}),
      getCurrentDateInTimezone: () => new Date(),
      getWibDateString: () => '2026-12-27', getWibNow: () => new Date(),
      getBroadcastDelaySeconds: () => 15 };
  }
  if (request.endsWith('services/mikrotikService') ||
      request === './mikrotikService') return {};
  if (request.endsWith('services/apVoucherService')) {
    return { publicSummary: (s) => s ? { available: Boolean(s.available),
      stale: Boolean(s.stale), ageMs: s.ageMs ?? null } : null,
      profiles: () => [] };
  }
  if (request.endsWith('services/dashboardSnapshotService')) {
    return { acsAlertsFromStats: () => [] };
  }
  if (request === './billingService' || request === './customerService' ||
      request === './usageService' ||
      request.endsWith('utils/qrisUtil')) return {};
  if (request === './whatsappService') {
    return { formatUnpaidInvoicesSummary: () => '',
      normalizeBroadcastPaidTemplate: (x) => x,
      renderBroadcastPaidTemplate: () => '',
      normalizeReminderTemplate: (x) => x,
      normalizeQrisManualTemplate: (x) => x,
      ensureBroadcast28Facts: (x) => x };
  }
  return origLoad.apply(this, arguments);
};
const noc = require('../services/nocService');
const cron = require('../services/cronService');
const I = noc._internals;

test('(6) cache menu basi berbatas umur per jenis menu', () => {
  const now = 1_800_000_000_000;
  const hit = (ageMs) => ({ at: now - ageMs, data: [{ name: 'budi' }] });
  const segarBasi = I.staleMenuResult('pppSecrets', hit(60000), now);
  assert.equal(segarBasi.ok, true);
  assert.equal(segarBasi.stale, true);
  assert.equal(segarBasi.ageMs, 60000);
  const kedaluwarsa = I.staleMenuResult('pppSecrets', hit(180000), now);
  assert.equal(kedaluwarsa.ok, false, 'secret >2 menit bukan ok basi');
  assert.equal(kedaluwarsa.expired, true);
  assert.match(kedaluwarsa.error, /sudah basi \(3 menit lalu\)/);
  assert.equal(I.staleMenuResult('routes', hit(9 * 60000), now).ok, true);
  assert.equal(I.staleMenuResult('routes', hit(11 * 60000), now).ok, false);
  assert.equal(I.isStaleMenuResult(
    { ok: true, stale: true, fetchedAt: now }, now), true);
  assert.equal(I.isStaleMenuResult(
    { ok: true, fetchedAt: now - 30000 }, now), false);
});

test('(6) secret terhapus tidak diumumkan offline dari roster basi', () => {
  const t0 = 1_800_000_000_000;
  const bundle = (secretsRes, active) => ({ connected: true, results: {
    pppSecrets: secretsRes,
    pppActive: { ok: true, fetchedAt: t0, data: active } } });
  const fresh = { ok: true, fetchedAt: t0,
    data: [{ name: 'budi', service: 'pppoe', disabled: false }] };
  I.feedPresenceTracker(bundle(fresh, [{ name: 'budi', service: 'pppoe' }]), t0);
  // Secret dihapus di MikroTik, query secret gagal: roster lama
  // basi + sesi kosong berulang melewati konfirmasi 5 menit.
  const stale = { ok: true, stale: true, fetchedAt: t0, data: fresh.data };
  I.feedPresenceTracker(bundle(stale, []), t0 + 60000);
  const events = I.feedPresenceTracker(bundle(stale, []), t0 + 7 * 60000);
  assert.deepEqual(events, [], 'tidak ada pengumuman offline dari data basi');
  // Bacaan segar tanpa secret itu: dibuang dari pelacak, tetap diam.
  const gone = { ok: true, fetchedAt: t0 + 8 * 60000, data: [] };
  assert.deepEqual(
    I.feedPresenceTracker(bundle(gone, []), t0 + 8 * 60000), []);
});

test('(6) ringkasan + payload cache berlabel stale dan umur', () => {
  const now = 1_800_000_000_000;
  const sum = I.summarizePppoe(
    { ok: true, fetchedAt: now, data: [] },
    { ok: true, stale: true, fetchedAt: now - 90000,
      data: [{ name: 'budi', service: 'pppoe' }] },
    { now, configured: true, connected: true });
  assert.equal(sum.stale, true);
  assert.equal(sum.staleAgeMs, 90000);
  assert.match(sum.staleLabel, /data terakhir 1 menit lalu \(basi\)/);

  const aged = I.withPayloadAge({
    timestamp: now - 10 * 60000,
    clients: {
      customerPresence: { available: true, at: now - 10 * 60000,
        onlineUsernames: ['budi'] },
      pppoe: { available: true, fetchedAt: now - 10 * 60000,
        presenceEvents: [{ id: 1, type: 'offline', at: now - 20 * 60000 }] },
      apVoucher: { available: true, fetchedAt: now - 10 * 60000, items: [] }
    }
  }, now);
  assert.equal(aged.stale, true);
  assert.equal(aged.ageMs, 600000);
  assert.match(aged.staleLabel, /10 menit lalu \(basi\)/);
  assert.equal(aged.clients.customerPresence.available, false,
    'presence >2 menit jadi belum terbaca, bukan beku');
  assert.deepEqual(aged.clients.customerPresence.onlineUsernames, []);
  assert.match(aged.clients.customerPresence.label, /belum terbaca.*basi/);
  assert.equal(aged.clients.apVoucher.stale, true);
  assert.match(aged.clients.apVoucher.staleLabel, /data AP terakhir 10 menit/);
  assert.deepEqual(aged.clients.pppoe.presenceEvents, [],
    'event presence >10 menit dibuang');

  const freshPresence = I.customerPresenceShape(true, now - 5000,
    new Set(['budi']), now);
  assert.equal(freshPresence.available, true);
  assert.equal(freshPresence.stale, false);
  assert.equal(freshPresence.ageMs, 5000);
});

test('(6) permukaan NOC/peta menampilkan DATA BASI + umur', () => {
  assert.match(read('views/admin/mikrotik_display.ejs'),
    /DATA BASI ' \+ umurBasi/);
  assert.match(read('views/admin/map.ejs'), /DATA BASI — status terakhir per/);
  assert.match(read('views/admin/map_mobile.ejs'),
    /DATA BASI — status terakhir per/);
  assert.match(read('services/nocService.js'),
    /apVerified = toBool\(pppoeBundle && pppoeBundle\.connected &&\s*!isStaleMenuResult/);
  assert.match(read('services/mikrotikService.js'),
    /ageMs > 120000[\s\S]{0,200}empty\.expired = true/);
});

test('(11) ulang tahun 07.00: aktif saja, anti-dobel, tanpa promo', async () => {
  const sent = [];
  const send = async (phone, msg, opts) => {
    sent.push({ phone, msg, opts });
    return { sent: true };
  };
  const render = ({ nama, rincian }) => nama === 'Promo'
    ? 'Assalamualaikum Kak Promo, selamat ulang tahun' + rincian +
      '. Ada PROMO diskon voucher gratis untuk Kakak!'
    : 'Assalamualaikum, selamat pagi Kak ' + nama +
      '. Selamat ulang tahun' + rincian + '. Terima kasih.';
  const now = new Date('2026-12-27T07:00:00+07:00');
  const r1 = await cron.runBirthdayGreetings({ db, now, send, render });
  assert.equal(r1.today, '2026-12-27');
  assert.equal(r1.candidates, 2, 'suspended + tanpa HP tidak ikut');
  assert.equal(r1.sent, 2);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((x) => x.opts.category === 'notification' &&
    x.opts.customerContext === 'birthday' &&
    /^birthday:\d+:2026$/.test(x.opts.dedupeKey)));
  assert.ok(!/ada promo|diskon|voucher gratis/i.test(sent[1].msg),
    'promo dari templat tidak dikirim');
  assert.match(sent[1].msg, /Selamat Ulang Tahun, Kak Promo/);
  const r2 = await cron.runBirthdayGreetings({ db, now, send, render });
  assert.equal(r2.sent, 0);
  assert.equal(r2.skippedDuplicate, 2);
  assert.equal(sent.length, 2, 'jalan kedua tidak dobel');
});

test('(11) ditahan tidak ditandai; tidak pasti ditandai anti-dobel', async () => {
  const render = ({ nama }) => 'Selamat ulang tahun Kak ' + nama;
  const held = await cron.runBirthdayGreetings({
    db, now: new Date('2026-12-28T07:00:00+07:00'), render,
    send: async () => {
      const e = new Error('WA_GUARD_HELD: pause');
      e.code = 'WA_GUARD_HELD'; throw e;
    } });
  assert.equal(held.held, 1);
  assert.equal(db.prepare(
    "SELECT value FROM app_settings WHERE key='birthday_5_2026'").get(),
    undefined);
  let calls = 0;
  const uncertainSend = async () => {
    calls++;
    const e = new Error('WA_SEND_UNCERTAIN: timeout');
    e.code = 'WA_SEND_UNCERTAIN'; e.uncertain = true; throw e;
  };
  const unc = await cron.runBirthdayGreetings({
    db, now: new Date('2026-12-29T07:00:00+07:00'), render,
    send: uncertainSend });
  assert.equal(unc.uncertain, 1);
  const again = await cron.runBirthdayGreetings({
    db, now: new Date('2026-12-29T07:00:00+07:00'), render,
    send: uncertainSend });
  assert.equal(again.skippedDuplicate, 1);
  assert.equal(calls, 1, 'hasil tidak pasti tidak dikirim ulang');
});

test('(11) lahir 29 Feb diucapkan 28 Feb tahun non-kabisat', async () => {
  const sent = [];
  const r = await cron.runBirthdayGreetings({
    db, now: new Date('2027-02-28T07:00:00+07:00'),
    render: ({ nama, rincian }) =>
      'Selamat ulang tahun Kak ' + nama + rincian,
    send: async (phone, msg) => { sent.push(msg); return { sent: true }; } });
  assert.equal(r.sent, 1);
  assert.match(sent[0], /Kabisat yang ke-27/);
});

test('(11) jadwal + label templat aktif 07.00 WIB', () => {
  const cronSrc = read('services/cronService.js');
  assert.match(cronSrc, /scheduleJob\('0 7 \* \* \*', async \(\) => \{\s*try \{\s*const r = await runBirthdayGreetings\(\)/);
  assert.ok(!cronSrc.includes('DIMATIKAN'));
  assert.match(read('views/admin/whatsapp_templates.ejs'),
    /Aktif — dikirim 07\.00 WIB/);
  assert.match(read('locales/id.json'), /"birthday_on": "Aktif/);
});
