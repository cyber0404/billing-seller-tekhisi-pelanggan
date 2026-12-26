'use strict';
/* Audit33 TEKNISI/NOTIFIKASI/WA SOPAN (temuan 1-6,T1,9,11-15).
   Perilaku nyata util/server + kontrak statis APK terikat sumber.
   BUKAN bukti HP fisik/live. Tanpa WA/MikroTik/ACS live.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit33-teknisi.test.js */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// Stub config agar waGuard tidak menyentuh DB/settings asli.
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, fb) =>
        k === 'wa_guard_quiet_disabled' ? true : fb,
      getBroadcastDelaySeconds: () => 15
    };
  }
  if (/config\/database$/.test(request)) {
    return { getAppSetting: (k, fb) => fb };
  }
  return origLoad.call(this, request, ...args);
};

const matrix = require('../utils/notificationMatrix');
const greeting = require('../utils/ticketGreeting');
const hourly = require('../services/hourlyReportService');
const nocVoice = require('../services/nocVoiceService');
const techChat = require('../utils/techChatTemplates');
const waGuard = require('../utils/waGuard');

// 2026-12-24 07:10 WIB / 20:10 WIB / 21:30 WIB
const T_0710 = Date.UTC(2026, 11, 24, 0, 10);
const T_2010 = Date.UTC(2026, 11, 24, 13, 10);
const T_2130 = Date.UTC(2026, 11, 24, 14, 30);

// ── #1 kategori+peran+pemilik server ─────────────────────────
test('#1 server: briefing teknisi/seller + report teknisi milik sendiri saja', () => {
  assert.strictEqual(matrix.categoryOf('hourly_report_tech'), 'hourly_report');
  assert.strictEqual(matrix.categoryOf('hourly_report_admin'), 'hourly_report');
  assert.strictEqual(matrix.categoryOf('briefing_tech_pagi'), 'briefing');
  assert.strictEqual(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: 7 }, 7), true);
  assert.strictEqual(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: 8 }, 7), false);
  assert.strictEqual(matrix.roleCanSee('tech', 'briefing_admin_pagi',
    { technicianId: 7 }, 7), false, 'briefing admin tidak bocor teknisi');
  assert.strictEqual(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    {}, 7), false, 'tanpa pemilik gagal tertutup');
  assert.strictEqual(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: '7x', employeeId: 7 }, 7), false,
    'pemilik rusak gagal tertutup');
  assert.strictEqual(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: 7, employeeId: 8 }, 7), false, 'pemilik konflik tertutup');
  assert.strictEqual(matrix.roleCanSee('seller', 'briefing_seller_sore',
    { agentId: 3 }, 3), true);
  assert.strictEqual(matrix.roleCanSee('seller', 'briefing_seller_sore',
    { agentId: 4 }, 3), false);
  assert.strictEqual(matrix.roleCanSee('seller', 'briefing_tech_pagi',
    { agentId: 3 }, 3), false);
  assert.strictEqual(matrix.roleCanSee('tech', 'hourly_report_tech',
    { technicianId: 7, slotHour: 7, date: '2026-12-24' }, 7), true);
  assert.strictEqual(matrix.roleCanSee('tech', 'hourly_report_admin',
    { technicianId: 7 }, 7), false);
  assert.strictEqual(matrix.roleCanSee('seller', 'hourly_report_tech',
    { agentId: 3 }, 3), false);
  assert.strictEqual(matrix.roleCanSee('admin', 'briefing_seller_pagi',
    { agentId: 3 }, null), true);
});

test('#1 APK kontrak: kategori hourly, peran, pemilik fail-closed', () => {
  const policy = read(
    'android-app/app/src/main/java/net/gobes/billing/service/NotificationPolicy.kt');
  const poller = read(
    'android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
  assert.match(policy, /hourly_report.*-> "hourly_report"/s);
  assert.match(policy, /briefing_\(tech\|teknisi\)/);
  assert.match(policy, /hourly_report_tech/);
  assert.match(policy, /briefing_seller/);
  assert.match(policy, /fun ownedBriefingOrHourlyVisible/);
  assert.match(policy, /strictIdLong\(payload, k\) \?: return false/);
  assert.match(poller, /ownedBriefingOrHourlyVisible\(/);
  assert.match(poller, /if \(ownedBriefingHourly == false\) return true/);
  // Held ringkas mempertahankan slot/pemilik report.
  assert.match(poller, /"slotHour", "date"/);
});

// ── #2+#3 suara admin segar, basi senyap ─────────────────────
function hourlyNotif(type, slotHour, date, createdTs, extra = {}) {
  return {
    id: 1, type, severity: 'info', title: 'Report', body: 'isi',
    speech: 'Report jam.', createdTs,
    payload: { slotHour, date, technicianId: 7, ...extra }
  };
}
test('#2 server: report+briefing admin segar show+sound high', () => {
  const rep = matrix.presentForRole('admin',
    hourlyNotif('hourly_report_admin', 7, '2026-12-24', T_0710 - 5 * 60000),
    null, T_0710);
  assert.strictEqual(rep.popup.show, true);
  assert.strictEqual(rep.popup.sound, true);
  assert.strictEqual(rep.popup.priority, 'high');
  assert.strictEqual(rep.popup.badgeOnly, false);
  const brief = matrix.presentForRole('admin', {
    id: 2, type: 'briefing_admin_pagi', severity: 'info',
    title: 'Briefing', body: 'isi', createdTs: T_0710 - 60000,
    payload: { date: '2026-12-24', slotName: 'pagi' }
  }, null, T_0710);
  assert.strictEqual(brief.popup.show, true);
  assert.strictEqual(brief.popup.sound, true);
  assert.strictEqual(brief.popup.priority, 'high');
  // Briefing teknisi/seller popup tampil senyap.
  const bt = matrix.presentForRole('tech', {
    id: 3, type: 'briefing_tech_pagi', severity: 'info', title: 'B',
    body: 'Tiket aktif 2', createdTs: T_0710, payload: { technicianId: 7 }
  }, 7, T_0710);
  assert.strictEqual(bt.popup.show, true);
  assert.strictEqual(bt.popup.sound, false);
  const rt = matrix.presentForRole('tech',
    hourlyNotif('hourly_report_tech', 7, '2026-12-24', T_0710 - 60000),
    7, T_0710);
  assert.strictEqual(rt.popup.show, true);
  assert.strictEqual(rt.popup.sound, true);
});

test('#3 server: slot 20 terlambat 21.30 + basi berhari-hari riwayat saja', () => {
  const late = matrix.presentForRole('admin',
    hourlyNotif('hourly_report_admin', 20, '2026-12-24',
      Date.UTC(2026, 11, 24, 13, 0)), null, T_2130);
  assert.strictEqual(late.popup.show, false);
  assert.strictEqual(late.popup.sound, false);
  assert.strictEqual(late.popup.badgeOnly, true);
  assert.strictEqual(late.popup.deferred, false);
  assert.strictEqual(late.popup.quietHours, true);
  const stale = matrix.presentForRole('tech',
    hourlyNotif('hourly_report_tech', 7, '2026-12-21',
      Date.UTC(2026, 11, 21, 0, 0)), 7, T_0710);
  assert.strictEqual(stale.popup.show, false);
  assert.strictEqual(stale.popup.sound, false);
  assert.strictEqual(stale.popup.badgeOnly, true);
  // Slot malam segar tetap senyap riwayat.
  const night = matrix.presentForRole('admin',
    hourlyNotif('hourly_report_admin', 21, '2026-12-24', T_2130 - 60000),
    null, T_2130);
  assert.strictEqual(night.popup.show, false);
  assert.strictEqual(night.popup.sound, false);
  // Umur 45 menit slot sama: tidak bunyi susulan.
  const old45 = matrix.presentForRole('admin',
    hourlyNotif('hourly_report_admin', 20, '2026-12-24',
      T_2010 - 45 * 60000), null, T_2010 + 35 * 60000);
  assert.strictEqual(old45.popup.sound, false);
});

test('#2/#3 APK kontrak: adminHeadsUp, hourlyStale riwayat, saklar/DND', () => {
  const poller = read(
    'android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
  const policy = read(
    'android-app/app/src/main/java/net/gobes/billing/service/NotificationPolicy.kt');
  assert.match(poller, /val adminHeadsUp =/);
  assert.match(poller, /hourly_report_admin/);
  assert.match(poller, /!adminHeadsUp/);
  assert.match(poller, /val hourlyStale =/);
  assert.match(poller, /historyOnly \|\| hourlyStale/);
  assert.match(poller, /!hourlyStale && holdUntil/);
  assert.match(poller, /briefingOrHourly && serverSound == true/);
  assert.match(poller, /isSoundEnabled\(context, accountScope\)/);
  assert.match(policy, /fun hourlyReportFresh/);
  assert.match(policy, /age < 30 \* 60 \* 1000L/);
});

// ── #4 waGuard briefing terjadwal ────────────────────────────
function resetGuard() {
  const s = waGuard._state;
  s.queue.length = 0; s.dedupe.clear(); s.perPhone.clear();
  s.globalAuto.length = 0; s.burstAuto.length = 0;
  s.replyPerPhone.clear(); s.inFlight.clear();
  s.uncertainDedupe.clear(); s.pausedUntil = 0;
  s.lastSentAt = 0; s.pending = 0;
}
test('#4 briefing terjadwal lolos burst+global+circuit, tetap dedupe', async () => {
  resetGuard();
  const s = waGuard._state;
  const now = Date.now();
  for (let i = 0; i < 35; i++) s.burstAuto.push(now);
  for (let i = 0; i < 160; i++) s.globalAuto.push(now);
  s.pausedUntil = now + 30 * 60000;
  let sent = 0;
  const opts = {
    to: '6281200000001', text: 'Briefing pagi', category: 'briefing',
    dedupeKey: 'briefing:tech:7:2026-12-24:pagi:whatsapp'
  };
  const r = await waGuard.run(opts, async () => { sent++; return true; });
  assert.strictEqual(r, true);
  assert.strictEqual(sent, 1);
  assert.strictEqual(s.burstAuto.length, 35,
    'briefing terjadwal tidak menambah burst');
  // Dedupe peran+slot: kiriman kedua identik ditahan.
  s.lastSentAt = 0;
  const r2 = await waGuard.run(opts, async () => { sent++; return true; });
  assert.strictEqual(r2, false);
  assert.strictEqual(sent, 1);
  // Briefing tanpa dedupe slot tetap kena circuit.
  s.lastSentAt = 0;
  const r3 = await waGuard.run(
    { to: '6281200000002', text: 'Briefing bebas', category: 'briefing' },
    async () => { sent++; return true; });
  assert.strictEqual(r3, false);
  assert.strictEqual(sent, 1);
  resetGuard();
});
test('#4 batas per nomor + jeda tetap berlaku briefing terjadwal', async () => {
  resetGuard();
  const s = waGuard._state;
  const phone = '6281200000003';
  s.perPhone.set(phone, Array(6).fill(Date.now()));
  let sent = 0;
  const r = await waGuard.run({
    to: phone, text: 'Briefing', category: 'briefing',
    dedupeKey: 'briefing:seller:3:2026-12-24:sore:whatsapp'
  }, async () => { sent++; return true; });
  assert.strictEqual(r, false);
  assert.strictEqual(sent, 0);
  assert.ok(waGuard.gapMsFor('briefing') >= 4000, 'jeda antar pesan tetap');
  assert.strictEqual(waGuard.isScheduledBriefing('briefing',
    'briefing:admin:6281:2026-12-24:pagi:whatsapp'), true);
  assert.strictEqual(waGuard.isScheduledBriefing('briefing', ''), false);
  resetGuard();
});

// ── #5 ringkasan popup per peran ─────────────────────────────
const METRICS = {
  invoices: {
    today: { count: 2, total: 300000 },
    yesterday: { count: 5, total: 750000 },
    thisMonth: { count: 40, total: 6000000 },
    unpaid: { count: 9, total: 1350000 }
  },
  vouchers: {
    today: { count: 20, total: 200000 },
    thisMonth: { count: 300, total: 3000000 }
  },
  network: {
    activePppoe: 120, acsAvailable: true, onlineAcs: 200,
    totalAcs: 230, criticalCount: 3,
    categories: { pppoeSecrets: { online: 121 } }
  },
  tickets: { openCount: 4, closedYesterday: 6 },
  attendanceToday: { total: 5, done: 1 }
};
test('#5 popup admin tunggakan saja tanpa pemasukan/omzet, teknisi tanpa nominal, seller sendiri', () => {
  const admin = matrix.briefingPopupSummary('admin', METRICS, null, 'pagi');
  assert.match(admin.split('\n')[0], /Tunggakan jatuh tempo: Rp 1\.350\.000/);
  assert.doesNotMatch(admin, /Pemasukan|Omzet/i);
  assert.match(admin, /Tunggakan jatuh tempo: Rp 1\.350\.000/);
  const tech = matrix.briefingPopupSummary('teknisi', METRICS, null, 'pagi');
  assert.match(tech.split('\n')[0], /Tiket aktif: 4/);
  assert.match(tech, /Absensi teknisi hari ini: 5 masuk/);
  assert.doesNotMatch(tech, /Rp\s?\d/);
  const seller = matrix.briefingPopupSummary('seller', METRICS, {
    todayCount: 3, todaySell: 30000, yesterdayCount: 8,
    yesterdaySell: 80000, monthCount: 50, monthSell: 500000,
    balance: 125000
  }, 'sore');
  assert.match(seller, /Total hari ini: belum terbaca voucher/);
  assert.match(seller, /Saldo aplikasi Kakak: Rp 125\.000/);
  assert.doesNotMatch(seller, /30\.000|500\.000/);
  const src = read('services/morningBriefingService.js');
  assert.doesNotMatch(src, /slice\(0, 6\)/);
  assert.match(src, /briefingPopupSummary\('teknisi'/);
  assert.match(src, /briefingPopupSummary\('seller'/);
});

// ── #6 label + query dinding Jakarta ─────────────────────────
test('#6 report admin label hari/bulan pisah, teknisi tanpa nominal', () => {
  const slot = hourly.jakartaSlot(new Date(T_2010));
  assert.strictEqual(slot.hour, 20);
  const admin = hourly.buildHourlyReport(
    { ...METRICS, customers: { active: 150, suspended: 7 },
      network: { ...METRICS.network,
        categories: { pppoeSecrets: { online: 121 },
          voucherUsersOnline: 70 } } },
    'admin', slot, { count: 2, total: 300000 });
  assert.match(admin, /Pemasukan hari ini: Rp 300\.000 \| Bulan ini: Rp 6\.000\.000/);
  assert.doesNotMatch(admin, /hari ini\/bulan ini/);
  const tech = hourly.buildHourlyReport(
    { ...METRICS, customers: { active: 150, suspended: 7 },
      network: { ...METRICS.network,
        categories: { pppoeSecrets: { online: 121 },
          voucherUsersOnline: 70 } } },
    'teknisi', slot);
  assert.doesNotMatch(tech, /Rp\s?\d/);
});
test('#6 query 1 jam dinding Asia/Jakarta, bukan localtime OS', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE invoices (id INTEGER PRIMARY KEY,
    status TEXT, amount INTEGER, paid_at TEXT);
    INSERT INTO invoices VALUES
      (1,'paid',100000,'2026-12-24 19:45:00'),
      (2,'lunas',50000,'2026-12-24 20:30:00'),
      (3,'paid',999000,'2026-12-24 19:15:00'),
      (4,'paid',888000,'2026-12-24 20:45:00'),
      (5,'unpaid',777000,'2026-12-24 20:00:00');`);
  // 13:30Z = 20:30 WIB; jendela dinding 19:30-20:30.
  const r = hourly.queryPaymentsLastHour(
    { prepare: (sql) => db.prepare(sql) },
    new Date(Date.UTC(2026, 11, 24, 13, 30)));
  assert.strictEqual(r.count, 2);
  assert.strictEqual(r.total, 150000);
  assert.strictEqual(hourly.jakartaWallString(
    new Date(Date.UTC(2026, 11, 24, 13, 30))),
    '2026-12-24 20:30:00');
  assert.doesNotMatch(read('services/hourlyReportService.js'),
    /datetime\('now'[^)]*localtime/);
});

// ── T1 sapaan lama pertahankan fakta ─────────────────────────
test('T1 baris pertama Halo/Yth/Selamat/spintax: fakta utuh semua konteks', () => {
  const fakta = 'tagihan Rp150.123 kode unik 123 periode Januari 2027 ' +
    'https://contoh.id/bayar {{rincian}}';
  const heads = [
    `Halo {{nama}}, ${fakta}`,
    `Yth. {{nama}}, ${fakta}`,
    `Yth. Bapak/Ibu, ${fakta}`,
    `Selamat pagi Kak {{nama}}, ${fakta}`,
    `{Halo|Hai} {{nama}}, ${fakta}`,
    `Halo pelanggan setia Gobes Net, ${fakta}`
  ];
  for (const ctx of ['billing', 'voucher', 'topup', 'registration',
    'general', 'bot', 'promo', 'wifi', 'broadcast', 'isolir',
    'payment_success', 'gangguan']) {
    for (const h of heads) {
      const out = greeting.ensureCustomerTemplate(h, ctx);
      assert.ok(out.includes('Rp150.123'), `${ctx}: ${h} -> ${out}`);
      assert.ok(out.includes('kode unik 123'), ctx);
      assert.ok(out.includes('periode Januari 2027'), ctx);
      assert.ok(out.includes('https://contoh.id/bayar'), ctx);
      assert.ok(out.includes('{{rincian}}'), ctx);
    }
  }
  const rendered = greeting.renderCustomerTemplate(heads[0],
    { nama: 'Budi', rincian: 'RINCIAN-UTUH' }, 'billing',
    new Date(T_0710));
  assert.match(rendered, /^Assalamualaikum, selamat pagi Kak Budi\./);
  assert.ok(rendered.includes('Rp150.123'));
  assert.ok(rendered.includes('RINCIAN-UTUH'));
  const msg = greeting.ensureCustomerMessage(
    'Halo Kak Budi, tagihan Rp150.123 kode unik 123',
    { name: 'Budi', context: 'billing', date: new Date(T_0710) });
  assert.ok(msg.includes('Rp150.123'));
  assert.doesNotMatch(msg, /^Halo/m);
});

// ── #9 variabel typo ─────────────────────────────────────────
test('#9 variabel typo dibuang, spintax sah + fakta tetap', () => {
  const out = greeting.renderCustomerTemplate(
    '{{sapaan}} Tagihan {{tagihn}} sebesar Rp150.123 {Halo|Hai} ' +
    'periode {{periode}} {{tidak_ada}}',
    { nama: 'Budi', periode: 'Januari' }, 'billing', new Date(T_0710));
  assert.doesNotMatch(out, /\{\{tagihn\}\}|\{\{tidak_ada\}\}/);
  assert.ok(out.includes('{Halo|Hai}'), 'spintax sah dipertahankan render');
  assert.ok(out.includes('Rp150.123'));
  assert.ok(out.includes('periode Januari'));
  assert.strictEqual(
    greeting.parseSpintax(out, () => 0).includes('{Halo|Hai}'), false);
});

// ── #11 sore + nama admin ────────────────────────────────────
test('#11 briefing sore istirahat/terima kasih, pagi semangat', () => {
  const sore = new Date(Date.UTC(2026, 11, 24, 10, 0)); // 17.00 WIB
  const pagi = new Date(T_0710);
  for (const ctx of ['briefing_teknisi', 'briefing_seller',
    'briefing_admin']) {
    const out = greeting.ensureCustomerMessage(
      'Semangat bekerja hari ini, jaga keselamatan. Tiket aktif 2.',
      { name: 'Budi', context: ctx, date: sore });
    assert.doesNotMatch(out, /Semangat bekerja hari ini/, ctx);
    assert.match(out, /[Ii]stirahat/, ctx);
    assert.match(out, /[Tt]erima kasih/, ctx);
  }
  const pagiOut = greeting.ensureCustomerMessage('Tiket aktif 2.',
    { name: 'Budi', context: 'briefing_teknisi', date: pagi });
  assert.match(pagiOut, /Semangat bekerja hari ini/);
  const src = read('services/morningBriefingService.js');
  assert.doesNotMatch(src, /name: 'Admin'/);
  assert.match(src, /admin_name/);
  assert.match(src, /company_manager/);
});

// ── #12 TV NOC slot sama, HP senyap hanya bukti TV ───────────
test('#12 ringkasan TV slot sama, menit>=30 tidak bunyi, tvActive senyapkan HP', () => {
  const nocData = {
    ok: true, timestamp: T_0710,
    clients: {
      pppoe: { active: 100, offline: 20, enabled: 130, total: 140,
        available: true },
      hotspot: { activeUsers: 50, activeSessions: 50, total: 80,
        available: true }
    },
    traffic: { combined: { rxMbps: 10, txMbps: 5, rateKnown: true,
      complete: true, sampledAt: T_0710 } },
    operations: { openTickets: 2, staleTickets24h: 0 }
  };
  const fresh = nocVoice.buildNocVoicePayload({
    nocData, paymentRows: [],
    paymentsLastHour: { count: 1, totalAmount: 100000 },
    now: T_0710
  });
  assert.strictEqual(fresh.summary.slotHour, 7);
  assert.strictEqual(fresh.summary.slotDate, '2026-12-24');
  assert.match(fresh.summary.speechText, /^Report jam 07\.00 WIB\./);
  assert.strictEqual(fresh.summary.speak, true);
  const late = nocVoice.buildNocVoicePayload({
    nocData: { ...nocData, timestamp: T_0710 + 35 * 60000 },
    paymentRows: [],
    paymentsLastHour: { count: 1, totalAmount: 100000 },
    now: T_0710 + 35 * 60000
  });
  assert.strictEqual(late.summary.speak, false);
  // Bukti TV aktif: popup admin tampil, suara senyap.
  const withTv = matrix.presentForRole('admin',
    hourlyNotif('hourly_report_admin', 7, '2026-12-24',
      T_0710 - 60000, { tvActive: true }), null, T_0710);
  assert.strictEqual(withTv.popup.show, true);
  assert.strictEqual(withTv.popup.sound, false);
  nocVoice._internals.resetTvPoll();
  assert.strictEqual(nocVoice.tvActiveRecently(T_0710), false,
    'tanpa bukti TV, report HP tidak disenyapkan');
  nocVoice.markTvPoll(T_0710);
  assert.strictEqual(nocVoice.tvActiveRecently(T_0710 + 60000), true);
  assert.strictEqual(
    nocVoice.tvActiveRecently(T_0710 + 10 * 60000), false);
  nocVoice._internals.resetTvPoll();
});

// ── #13 spintax satu pintu ───────────────────────────────────
test('#13 spintax diurai sebelum gateway Fonnte/Meta/Baileys', () => {
  assert.strictEqual(
    greeting.parseSpintax('{Halo|Hai} Kak {{nama}}', () => 0.9),
    'Hai Kak {{nama}}');
  assert.strictEqual(
    greeting.parseSpintax('{{nama}} {nama} tanpa pipa'),
    '{{nama}} {nama} tanpa pipa');
  const src = read('services/whatsappService.js');
  const parseIdx = src.indexOf('ticketGreeting.parseSpintax(messageText)');
  assert.ok(parseIdx > 0);
  assert.ok(parseIdx < src.indexOf("gatewayType === 'fonnte'"));
  assert.ok(parseIdx < src.indexOf("gatewayType === 'meta'"));
});

// ── #14 chat pasang baru ─────────────────────────────────────
test('#14 chat teknisi pasang baru tanpa mohon maaf gangguan', () => {
  const install = techChat.listTemplates({
    customerName: 'Budi', technicianName: 'Andi',
    ticketType: 'pasang_baru', now: new Date(T_0710)
  });
  assert.strictEqual(install[0].id, 'pasang_sapa_kunjungan');
  assert.match(install[0].text,
    /^Assalamualaikum, selamat pagi Kak Budi\./);
  assert.match(install[0].text, /berkunjung untuk pemasangan/);
  assert.ok(!install.some((t) => t.id === 'mohon_maaf_gangguan'));
  assert.ok(!install.some((t) => /mohon maaf atas gangguan/i.test(t.text)));
  const gangguan = techChat.listTemplates({
    customerName: 'Budi', technicianName: 'Andi',
    subject: 'internet mati', now: new Date(T_0710)
  });
  assert.ok(gangguan.some((t) => t.id === 'mohon_maaf_gangguan'));
  const apk = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
  assert.match(apk, /pasangBaru/);
  assert.match(apk, /Sapa & info kunjungan pasang/);
  assert.match(apk, /Assalamualaikum, \$waktu Kak \$nama\./);
});

// ── #15 penutup balasan pendek ───────────────────────────────
test('#15 balasan pendek util berpenutup Salam Tim Gobes Net', () => {
  const bot = greeting.ensureCustomerMessage(
    'Baik Kak, sudah kami cek.',
    { name: 'Budi', context: 'bot', date: new Date(T_0710) });
  assert.match(bot, /Salam,\nTim Gobes Net$/);
  const tiket = greeting.renderTicketTemplate(
    '{sapaan} Baik Kak, sudah kami cek.',
    { nama: 'Budi' }, new Date(T_0710));
  assert.match(tiket, /Salam,\nTim Gobes Net$/);
  // Tepat sekali, tidak dobel.
  const again = greeting.ensureCustomerMessage(bot,
    { name: 'Budi', context: 'bot', date: new Date(T_0710) });
  assert.strictEqual((again.match(/Tim Gobes Net/g) || []).length, 1);
});
