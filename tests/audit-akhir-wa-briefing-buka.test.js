'use strict';
/* Audit akhir v162 bidang WA/Telegram/briefing/report/BUKA.
   Fixture fiktif lokal saja: TANPA WA/Telegram/MikroTik/
   pembayaran live. BUKAN bukti WA asli/HP fisik.
   Jalankan: node --test tests/audit-akhir-wa-briefing-buka.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PAGI = new Date('2026-12-25T08:00:00+07:00');
const MALAM = new Date('2026-12-25T20:00:00+07:00');

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
  CREATE TABLE agents (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    balance REAL, is_active TEXT DEFAULT '1');
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY,
    agent_id INTEGER, type TEXT, amount_sell REAL, created_at TEXT);
  INSERT INTO agents VALUES
    (5,'Seller A','081200000005',75000,'1'),
    (6,'Seller B','081200000006',999000,'1');
  INSERT INTO agent_transactions VALUES
    (1,5,'voucher_sale',10000,'2026-12-25 08:00:00'),
    (2,6,'voucher_sale',500000,'2026-12-25 08:00:00'),
    (3,5,'voucher_sale',20000,'2026-12-24 08:00:00');`);
const appSettings = {};
const settingsMap = { timezone: 'Asia/Jakarta',
  whatsapp_admin_numbers: ['081200000099'] };
const dbStub = {
  prepare: (sql) => sqlite.prepare(sql),
  exec: (sql) => sqlite.exec(sql),
  getAppSetting: (k, fb) => (k in appSettings ? appSettings[k] : fb),
  saveAppSetting: (k, v) => { appSettings[k] = v; return true; },
};
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/database$/.test(request)) return dbStub;
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, fb) => (k in settingsMap ? settingsMap[k] : fb),
      getSettings: () => ({ ...settingsMap }),
      getCurrentDateInTimezone: () => new Date(PAGI),
      formatDateLocal: () => '25 Desember 2026',
      getBroadcastDelaySeconds: () => 15,
    };
  }
  return origLoad.call(this, request, ...args);
};

const greeting = require('../utils/ticketGreeting');
const matrix = require('../utils/notificationMatrix');
const waGuard = require('../utils/waGuard');
const telegramGuard = require('../utils/telegramGuard');
const brute = require('../services/bruteUnblockService');
const hourly = require('../services/hourlyReportService');
const briefing = require('../services/morningBriefingService');

const SAPAAN = /^Assalamualaikum, selamat (pagi|siang|sore|malam) Kak( [^.]+)?\./;

test('sapaan semua konteks pelanggan persis + unsur sopan', () => {
  for (const [ctx, text] of [
    ['billing', 'Tagihan Rp 150.000 jatuh tempo tanggal 2.'],
    ['gangguan', 'Info gangguan area Utara.'],
    ['isolir', 'Layanan terisolir, tagihan Rp 150.000.'],
    ['broadcast', 'Info layanan Gobes Net.'],
    ['manual', 'Halo, ini info dari admin.'],
  ]) {
    const out = greeting.ensureCustomerMessage(text,
      { name: 'Ani', context: ctx, date: PAGI });
    assert.match(out, /^Assalamualaikum, selamat pagi Kak Ani\./, ctx);
  }
  const gangguan = greeting.ensureCustomerMessage(
    'Info gangguan area Utara.',
    { name: 'Ani', context: 'gangguan', date: PAGI });
  assert.match(gangguan, /Mohon maaf atas ketidaknyamanannya/);
  const tiket = greeting.ensureApology(greeting.renderTicketTemplate(
    greeting.DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_new_message,
    { nama: 'Ani', tiket: 9, subjek: 'Internet mati',
      status: 'Sedang menunggu penanganan tim teknisi',
      teknisi: 'menunggu penugasan admin' }, PAGI));
  assert.match(tiket, SAPAAN);
  assert.match(tiket, /laporan Kakak sudah kami terima/);
  assert.match(tiket, /Mohon maaf atas ketidaknyamanannya/);
  assert.match(tiket, /Tim terkait akan segera mengeceknya/);
  assert.match(tiket, /mengabari perkembangannya/);
});

test('sapaan tidak lengkap/salah waktu dinaikkan, fakta utuh', () => {
  assert.equal(greeting.ensureGreeting(
    'Assalamualaikum warahmatullahi wabarakatuh, info tiket.',
    'Ani', PAGI),
    'Assalamualaikum, selamat pagi Kak Ani.\n\nInfo tiket.');
  assert.equal(greeting.ensureGreeting(
    'Assalamualaikum Kak Ani. Tagihan Rp 150.000.', '', PAGI),
    'Assalamualaikum, selamat pagi Kak Ani.\n\nTagihan Rp 150.000.');
  assert.match(greeting.ensureGreeting(
    'Assalamualaikum, selamat pagi Kak Ani. Info.', 'Ani', MALAM),
    /^Assalamualaikum, selamat malam Kak Ani\./);
  assert.match(greeting.ensureCustomerTemplate(
    'Assalamualaikum, selamat pagi Kak {{nama}}.\n\nInfo gangguan.',
    'gangguan'), /^\{\{sapaan\}\}/);
  // Jawaban salam bukan sapaan pembuka: tidak ditimpa.
  assert.equal(greeting.ensureGreeting(
    'Waalaikumussalam, info.', 'Ani', PAGI),
    'Waalaikumussalam, info.');
});

const metrics = {
  network: { activePppoe: 100, acsConfigured: true,
    acsAvailable: true, onlineAcs: 90, totalAcs: 95,
    offlineAcs: 5, offlineOnt: [], offlineOntTotal: 0,
    criticalCount: 0, criticalOptical: [], weakCount: 0,
    losFresh: 0, staleCritical: 0, rxUnknown: 0, nocAlerts: [],
    categories: { voucherUsersOnline: 40,
      pppoeSecrets: { online: 100, enabled: 120, offline: 20,
        disabled: 0, total: 120 },
      apVoucher: { available: true, online: 10, enabled: 12,
        offline: 2, disabled: 0, total: 12 } } },
  customers: { total: 130, active: 120, suspended: 5 },
  tickets: { openCount: 3, closedYesterday: 7, sampleTickets: [] },
  invoices: { yesterday: { total: 1000000, count: 10 },
    thisMonth: { total: 5000000, count: 50 },
    unpaid: { total: 500000, count: 4 } },
  vouchers: { today: { total: 200000, count: 20 },
    yesterday: { total: 100000, count: 10 },
    thisMonth: { total: 900000, count: 90 },
    stock: { available: true, availableStock: 50, used: 10,
      total: 60 } },
  security: { autoBlock: true, attacksLast24h: 0,
    blockedIps: 0, blockedMacs: 0 },
  system: { cpuLoad: '0.10', ramUsed: '50%', diskUsed: '40%' },
  attendanceToday: { total: 2, done: 0 },
  newYesterday: 1, birthdays: [], olt: null,
};

test('briefing pagi+sore per peran: bahasa beda, teknisi nol nominal', () => {
  const admin = briefing.formatBriefingMessage(metrics,
    { role: 'admin', name: 'Imam', slotName: 'pagi',
      dateWib: '2026-12-25' });
  const tech = briefing.formatBriefingMessage(metrics,
    { role: 'teknisi', name: 'Budi', slotName: 'pagi',
      dateWib: '2026-12-25' });
  const techSore = briefing.formatBriefingMessage(metrics,
    { role: 'teknisi', name: 'Budi', slotName: 'sore',
      dateWib: '2026-12-25' });
  assert.match(admin, /^Assalamualaikum, selamat pagi Kak Imam\./);
  assert.match(admin, /Rp/);
  assert.match(tech, /^Assalamualaikum, selamat pagi Kak Budi\./);
  assert.match(tech, /Semangat bekerja/);
  assert.doesNotMatch(tech, /Rp\s?[0-9]|omzet/i);
  assert.match(techSore, /selamat sore Kak Budi/);
  assert.match(techSore, /Istirahat/);
  assert.doesNotMatch(techSore, /Rp\s?[0-9]|omzet/i);
  // Popup hanya pemilik peran.
  assert.equal(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: 7 }, 7), true);
  assert.equal(matrix.roleCanSee('tech', 'briefing_tech_pagi',
    { technicianId: 8 }, 7), false);
  assert.equal(matrix.roleCanSee('seller', 'briefing_seller_sore',
    { agentId: 5 }, 5), true);
  assert.equal(matrix.roleCanSee('seller', 'briefing_admin_pagi',
    { agentId: 5 }, 5), false);
});

test('briefing seller hanya data sendiri, gagal terbaca bukan Rp0', () => {
  const d = briefing._internals.querySellerBriefingData(
    dbStub, 5, '2026-12-25');
  assert.equal(d.todaySell, 10000);
  assert.equal(d.balance, 75000);
  const text = briefing.formatSellerBriefing(
    { id: 5, name: 'Seller A' }, 'sore', '2026-12-25');
  assert.match(text, /selamat malam Kak Seller A/); // seller 20.00 = malam
  assert.match(text, /Semangat|beristirahat/);
  assert.doesNotMatch(text, /500\.000|999\.000/);
  const missing = briefing._internals.querySellerBriefingData(
    dbStub, 999, '2026-12-25');
  assert.equal(missing.balance, null);
});

test('report 1 jam bunyi 07-20, senyap 21-06, darurat tetap kritis', () => {
  assert.equal(hourly.jakartaSlot(
    new Date('2026-12-25T07:00:00+07:00')).sound, true);
  assert.equal(hourly.jakartaSlot(
    new Date('2026-12-25T20:00:00+07:00')).sound, true);
  assert.equal(hourly.jakartaSlot(
    new Date('2026-12-25T21:00:00+07:00')).sound, false);
  assert.equal(hourly.jakartaSlot(
    new Date('2026-12-25T06:00:00+07:00')).sound, false);
  const slot = { date: '2026-12-25', hour: 7, label: '07.00' };
  assert.doesNotMatch(
    hourly.buildHourlyReport(metrics, 'teknisi', slot), /Rp/);
  assert.match(hourly.buildHourlyReport(metrics, 'admin', slot,
    { total: 150000, count: 1 }), /Rp/);
  const fresh = matrix.presentForRole('tech',
    { type: 'hourly_report_tech', title: 'Report', body: 'x',
      payload: { technicianId: 7, slotHour: 7,
        date: '2026-12-25' },
      dedupeKey: 'h7', createdTs: Date.parse(
        '2026-12-25T07:05:00+07:00') },
    7, Date.parse('2026-12-25T07:10:00+07:00'));
  assert.equal(fresh.popup.show, true);
  assert.equal(fresh.popup.sound, true);
  const night = matrix.presentForRole('tech',
    { type: 'hourly_report_tech', title: 'Report', body: 'x',
      payload: { technicianId: 7, slotHour: 21,
        date: '2026-12-25' },
      dedupeKey: 'h21', createdTs: Date.parse(
        '2026-12-25T21:05:00+07:00') },
    7, Date.parse('2026-12-25T21:10:00+07:00'));
  assert.equal(night.popup.show, false);
  assert.equal(night.popup.sound, false);
  const darurat = matrix.presentForRole('tech',
    { type: 'emergency_mass', title: 'Darurat', body: 'x',
      severity: 'critical', payload: {}, dedupeKey: 'e1' },
    7, Date.parse('2026-12-25T03:00:00+07:00'));
  assert.equal(darurat.popup.critical, true);
  assert.equal(darurat.popup.sound, true);
});

test('BUKA khusus admin, quote/daftar, webhook+pause ditahan', async () => {
  const db = new DatabaseSync(':memory:');
  let unblocked = [];
  const opts = {
    listBlocks: async () => [
      { ip: '203.0.113.9', mac: 'AA:BB:CC:DD:EE:FF', routerId: 1 }],
    unblock: async (t) => { unblocked.push(t); return { success: true }; },
  };
  const denied = await brute.handleBukaBlokir(db,
    { text: 'BUKA', phone: '6281200000001', isAdmin: false,
      quotedText: 'Peringatan keamanan brute force IP: 203.0.113.9',
      ...opts });
  assert.equal(denied.denied, true);
  assert.equal(unblocked.length, 0);
  const webhook = await brute.handleBukaBlokir(db,
    { text: 'BUKA', phone: '6281200000099', isAdmin: false,
      fromWebhook: true, ...opts });
  assert.match(webhook.reply, /panel admin/);
  const paused = await brute.handleBukaBlokir(db,
    { text: 'BUKA', phone: '6281200000099', isAdmin: true,
      waPaused: true, ...opts });
  assert.equal(paused.held, true);
  assert.equal(unblocked.length, 0);
  const list = await brute.handleBukaBlokir(db,
    { text: 'BUKA', phone: '6281200000099', isAdmin: true,
      messageId: 'm-list', ...opts });
  assert.match(list.reply, /BUKA 1/);
  const opened = await brute.handleBukaBlokir(db,
    { text: 'BUKA 1', phone: '6281200000099', isAdmin: true,
      messageId: 'm-open', ...opts });
  assert.equal(opened.executed, true);
  assert.ok(unblocked.some((t) => t.ip === '203.0.113.9'));
  // Hint hanya admin terbukti.
  const alert = 'Peringatan keamanan brute force. IP: 203.0.113.9 ' +
    'diblokir otomatis.';
  assert.match(brute.bruteAlertHintText(alert, 'baileys',
    { isAdmin: true }), /ketik BUKA/);
  assert.doesNotMatch(brute.bruteAlertHintText(alert, 'baileys',
    { isAdmin: false }), /ketik BUKA/);
  // Wiring: pause satu definisi waGuard + sapaan sebelum BUKA.
  const bot = read('services/whatsappBot.mjs');
  assert.match(bot, /waPaused: Boolean\(waGuard\.manualPauseReason\(\)\)/);
  assert.ok(bot.indexOf('Sapaan sopan semua balasan bot') <
    bot.indexOf('BUKA blokir brute-force'),
    'wrap sapaan sebelum handler BUKA');
});

test('WA satu pintu + voucher seller ke admin bukan WA', async () => {
  assert.equal(waGuard.isSellerVoucherSaleToAdmin({
    text: 'VOUCHER TERJUAL SELLER', recipientRole: 'admin' }), true);
  assert.equal(waGuard.isSellerVoucherSaleToAdmin({
    text: 'VOUCHER TERJUAL SELLER', recipientRole: 'customer' }), false);
  let called = false;
  const held = await waGuard.run(
    { to: '081200000099', text: 'VOUCHER TERJUAL SELLER',
      category: 'payment', recipientRole: 'admin' },
    async () => { called = true; return true; });
  assert.equal(held, false);
  assert.equal(called, false);
  assert.equal(matrix.waAllowed('seller_voucher_sale',
    { recipient: 'admin' }).allowed, false);
  assert.equal(matrix.waAllowed('seller_voucher_sale',
    { recipient: 'customer' }).allowed, true);
  assert.equal(matrix.waAllowed('briefing_sore').allowed, true);
  assert.equal(matrix.waAllowed('hourly_report_admin').allowed, false);
  assert.equal(telegramGuard.routeFor('briefing_sore'),
    'wa+telegram+aplikasi');
  assert.equal(telegramGuard.routeFor('hourly_report_tech'),
    'aplikasi');
  assert.equal(waGuard.normalizeCategory('briefing.sore'), 'briefing');
  assert.equal(waGuard.isScheduledBriefing('briefing',
    'briefing:tech:7:2026-12-25:sore:whatsapp'), true);
  // Broadcast preset gangguan memakai konteks gangguan.
  assert.match(read('routes/adminPortal.js'),
    /looksGangguanPreset \? 'gangguan'/);
  // Cermin APK cleanName Kak.
  assert.match(read(
    'android-app/app/src/main/java/net/gobes/billing/util/' +
    'SapaanPelanggan.kt'), /\(kak\|kakak\)/);
});
