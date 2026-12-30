/**
 * Service: Penjadwalan Tugas Otomatis (Cron)
 */
const cron = require('node-cron');
const billingSvc = require('./billingService');
const { logger } = require('../config/logger');

const customerSvc = require('./customerService');
const mikrotikService = require('./mikrotikService');
const usageSvc = require('./usageService');
const { getSetting, getCurrentDateInTimezone, getWibDateString, getWibNow, getBroadcastDelaySeconds } = require('../config/settingsManager');
const db = require('../config/database');
const qrisUtil = require('../utils/qrisUtil');
const { formatUnpaidInvoicesSummary, normalizeBroadcastPaidTemplate, renderBroadcastPaidTemplate, normalizeReminderTemplate, normalizeQrisManualTemplate, ensureBroadcast28Facts } = require('./whatsappService');
const isolirSchedule = require('../utils/isolirSchedule');
const moneyPolicy = require('../utils/moneyRolePolicy');
const moneyStatus42 = require('../utils/moneyStatus');
// Audit44 #2: pembaca boolean settings legacy satu definisi
// (ya/aktif/on/1 = aktif; tidak/nonaktif/off/0 = mati;
// kosong/asing = default pemanggil, bukan truthy string).
const boolSetting44 = require('../utils/backupSchedule').parseBooleanSetting;

/**
 * Profil malam/FUP/normal HANYA untuk pelanggan aktif.
 * Pelanggan terisolir/ditangguhkan/nonaktif tidak boleh
 * diganti profilnya oleh cron: mengganti profil isolir ke
 * profil malam/FUP/normal sama saja membuka isolir diam-diam
 * walau status lokal tetap suspended. Status dicek ulang
 * segar di dalam kunci jaringan per pelanggan yang sama
 * dengan isolir/buka isolir (customerService), jadi balapan
 * "cron baca aktif -> admin isolir -> cron timpa profil"
 * tidak bisa terjadi: salah satu selesai duluan, yang lain
 * membaca status terbaru.
 */
const ACTIVE_CUSTOMER_SQL = "LOWER(TRIM(COALESCE(c.status,''))) IN ('active','aktif')";
async function applyCronPppoeProfileIfActive(customer, profileName, label) {
  const run = async () => {
    const fresh = db.prepare(
      'SELECT id, name, status, pppoe_username, router_id FROM customers WHERE id=?'
    ).get(customer.id);
    const status = String((fresh && fresh.status) || '').trim().toLowerCase();
    if (!fresh || !['active', 'aktif'].includes(status) ||
        !String(fresh.pppoe_username || '').trim()) {
      logger.info(`[CRON] ${label}: pelanggan ${customer.id} dilewati ` +
        `(status ${status || '-'} bukan aktif); profil MikroTik tidak diubah.`);
      return false;
    }
    await mikrotikService.setPppoeProfile(
      fresh.pppoe_username, profileName, fresh.router_id);
    return true;
  };
  return typeof customerSvc.withCustomerNetworkLock === 'function'
    ? customerSvc.withCustomerNetworkLock(customer.id, run)
    : run();
}

// Helper: Random delay generator untuk smart rate limiting
function getRandomDelay(baseDelayMs, varianceMs = 3000) {
  const minDelay = Math.max(baseDelayMs - varianceMs, 2000);
  const maxDelay = baseDelayMs + varianceMs;
  return Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
}

// Helper: Exponential backoff untuk error handling
function getBackoffDelay(attemptCount, baseDelayMs = 2000) {
  const maxDelay = 30000;
  const delay = Math.min(baseDelayMs * Math.pow(2, attemptCount), maxDelay);
  return delay + Math.floor(Math.random() * 1000);
}

// Helper: Message variation untuk menghindari spam detection
function addMessageVariation(message, index) {
  const variations = [
    '',
    '\n\n_',
    '\n\n•',
    '\n\n▪',
    '\n\n▫'
  ];
  const suffix = variations[index % variations.length];
  return message + suffix;
}

/**
 * Tutup satu campaign BC28 tanpa menghapus sentIds/terminal/
 * attempts: done:true + skipped:true + closedReason. Campaign
 * yang sudah terminal tidak disentuh. Mengembalikan ringkasan
 * penutupan atau null bila tidak ada yang ditutup.
 */
function closeBroadcastCampaign(key, closedReason, now) {
  const progress = isolirSchedule.parseBroadcastProgress(db.getAppSetting(key));
  if (progress.done === true || progress.skipped === true) return null;
  const at = (now instanceof Date ? now : new Date()).toISOString();
  db.saveAppSetting(key, isolirSchedule.serializeBroadcastProgress(progress, true, {
    skipped: true,
    started: progress.exists ? progress.started : false,
    closedReason,
    closedAt: at
  }));
  logger.info(`[CRON] Campaign broadcast ${key} ditutup (${closedReason}); ` +
    `${progress.sentIds.size} penerima tercatat tetap tersimpan, tidak dikirim basi.`);
  return { key, closedReason, existed: progress.exists,
    started: progress.started, sentCount: progress.sentIds.size };
}

/**
 * Keputusan cek ulang penerima BC28 (satu definisi untuk cek
 * sebelum antre DAN cek di dalam antrean waGuard tepat sebelum
 * kirim asli, pola WA isolir): sudah bayar (sig tunggakan basis
 * berubah), centang Jangan-di-BC, nomor/status berubah, atau
 * setting mati saat pesan antre membatalkan kiriman nagih ini.
 * Aksi: 'send' | 'retry' (campaign tidak done, sesi berikut
 * menilai ulang, mis. pesan lunas sopan) | 'permanent-out'
 * (semua pelanggan grup tercentang/nonaktif/terhapus: pola lama
 * ditandai selesai campaign tanpa dikirim) | 'settings-off'
 * (berhenti sesi, retryable).
 */
function broadcastRecheckDecision({ freshCustomers, groupCustomers,
  phone, settingsOff, freshDue, dueByCustomer, heldFresh } = {}) {
  if (settingsOff) return { action: 'settings-off', reason: 'settings-off' };
  const freshMap = new Map((freshCustomers || [])
    .map((x) => [Number(x.id), x]));
  const group = groupCustomers || [];
  const still = group.filter((gc) => {
    const f = freshMap.get(Number(gc.id));
    return f && isolirSchedule.broadcastTargets([f],
      { includeSuspended: true }).length === 1;
  });
  if (!still.length) {
    const permanentOut = group.every((gc) => {
      const f = freshMap.get(Number(gc.id));
      return !f ||
        require('../utils/moneyStatus')
          .parseMoneyBoolean(f.no_broadcast_tagihan) === true ||
        ['inactive', 'nonaktif'].includes(
          String(f.status || '').trim().toLowerCase());
    });
    return permanentOut
      ? { action: 'permanent-out', reason: 'no-broadcast-atau-nonaktif' }
      : { action: 'retry', reason: 'target-berubah' };
  }
  const freshPhone = (freshMap.get(Number(still[0].id)) || {}).phone;
  if (still.length !== group.length ||
      isolirSchedule.broadcastPhoneKey(freshPhone) !==
        isolirSchedule.broadcastPhoneKey(phone)) {
    return { action: 'retry', reason: 'nomor-atau-grup-berubah' };
  }
  const sig = (list) => (list || []).map((d) => d.customerId + ':' +
    d.total + ':' + d.invoices.map((i) => i.id).join(',')).join('|');
  if (sig(freshDue) !== sig(dueByCustomer)) {
    return { action: 'retry', reason: 'tunggakan-berubah-sudah-bayar' };
  }
  if (heldFresh) {
    return { action: 'retry', reason: 'generate-next-invoice-held' };
  }
  return { action: 'send', reason: 'masih-sah' };
}

/**
 * Kirim BC lewat antrean waGuard yang sama seperti WA isolir:
 * recheck() dijalankan DI DALAM antrean tepat sebelum kirim
 * asli, jadi pembayaran/centang Jangan-di-BC/perubahan nomor/
 * status/setting selama pesan antre (jeda anti-spam 15 detik
 * antar penerima, antrean bisa panjang) membatalkan kiriman
 * ini, bukan hanya perubahan sebelum antre. Batal = sentinel
 * { bcCancelled: decision } (send tidak dipanggil); ditahan
 * waGuard = throw WA_GUARD_HELD seperti jalur lama.
 */
async function runBroadcastSendGuarded({ guardOpts, recheck, send }) {
  const waGuard = require('../utils/waGuard');
  let heldReason = null;
  const result = await waGuard.run({
    ...guardOpts,
    onHeld: (reason) => { heldReason = reason; }
  }, async () => {
    const decision = recheck();
    if (!decision || decision.action !== 'send') {
      return { bcCancelled: decision || { action: 'retry', reason: 'recheck' } };
    }
    return send();
  });
  if (!result && heldReason) throw waGuard.heldError(heldReason);
  return result;
}

function notifyBroadcastClosed(closed) {
  if (!closed) return;
  // Pra-baseline tanpa penanda apa pun = campaign memang tidak
  // pernah ada di instalasi ini; tidak perlu mengagetkan admin.
  // Campaign kedaluwarsa (>= baseline, jendela 14 hari lewat)
  // selalu dilaporkan walau server mati tanpa penanda.
  if (closed.closedReason === 'pre-baseline' && !closed.existed) return;
  try {
    require('./adminNotifyService').notify({
      dedupeKey: `broadcast28:${closed.key}:closed:${closed.closedReason}`,
      type: 'broadcast28',
      title: '⚠️ Broadcast tagihan tanggal 28 ditutup tanpa kirim basi',
      body: closed.closedReason === 'pre-baseline'
        ? `Campaign ${closed.key} sebelum baseline broadcast instalasi ini ditutup (skipped). ${closed.sentCount} penerima yang sudah tercatat menerima tetap tersimpan dan tidak dikirimi ulang.`
        : `Campaign ${closed.key} melewati jendela kejar ${isolirSchedule.BROADCAST_CATCHUP_MAX_AGE_DAYS} hari sejak tanggal 28 dan ditutup (expired/skipped) agar tidak terkirim basi. ${closed.sentCount} penerima tercatat menerima; sisanya tidak dikejar lagi.`,
      severity: 'warning'
    });
  } catch (e) {
    logger.warn(`[CRON] Notifikasi penutupan broadcast gagal dicatat: ${e.message}`);
  }
}

/**
 * Seed baseline BC28 idempoten (awal startCronJobs + awal handler
 * BC 09.00): baseline yang sudah sah dipertahankan; belum ada ->
 * '2026-12' bila ada penanda 2026-11/12 atau sekarang <= 11 Jan
 * 2027, selain itu bulan berjalan. Campaign pra-baseline
 * (khususnya sisa sebagian 2026-11) ditutup skipped tanpa
 * menghapus sentIds; campaign >= baseline tidak disentuh seed.
 * Saat maintenance pemulihan DB, seed ditunda (tidak menulis).
 */
function ensureBroadcastBaseline(nowArg) {
  const now = nowArg instanceof Date ? nowArg : getCurrentDateInTimezone();
  const existing = db.getAppSetting(isolirSchedule.BROADCAST_BASELINE_KEY);
  try {
    require('./moneyAudit34Service').assertNotMaintenance(db, 'seed baseline broadcast');
  } catch (e) {
    logger.warn('[CRON] Seed baseline broadcast ditunda maintenance: ' + e.message);
    const parsed = isolirSchedule.parseBroadcastBaseline(existing);
    return { baseline: parsed ? parsed.label : null, seeded: false,
      closed: [], maintenance: true };
  }
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  const keys = [
    isolirSchedule.broadcastKey(y, m),
    isolirSchedule.broadcastKey(prev.y, prev.m),
    isolirSchedule.broadcastKey(2026, 11),
    isolirSchedule.broadcastKey(2026, 12)
  ];
  const progressByKey = {};
  for (const k of keys) progressByKey[k] = db.getAppSetting(k);
  const plan = isolirSchedule.planBroadcastBaseline(now, {
    existingBaseline: existing, progressByKey });
  if (plan.seeded) {
    db.saveAppSetting(isolirSchedule.BROADCAST_BASELINE_KEY, plan.baseline);
    logger.info(`[CRON] Baseline broadcast tagihan ditetapkan ${plan.baseline}; campaign sebelumnya tidak dikejar.`);
  }
  const closed = [];
  for (const key of plan.closeKeys) {
    const c = closeBroadcastCampaign(key, 'pre-baseline', now);
    if (c) { closed.push(c); notifyBroadcastClosed(c); }
  }
  return { baseline: plan.baseline, seeded: plan.seeded, closed };
}

/**
 * Ucapan ulang tahun pelanggan via WA, 07.00 WIB (keputusan Imam:
 * sopan, anti-dobel, tanpa promo). Penanda per pelanggan per tahun
 * di app_settings hanya ditulis sesudah kiriman terbukti terkirim
 * (atau hasil tidak pasti, agar tidak dobel); kiriman ditahan
 * penjaga (pause/jam tenang) TIDAK ditandai. Pelanggan lahir
 * 29 Feb diucapkan 28 Feb pada tahun non-kabisat. Dependensi bisa
 * disuntik untuk uji fixture lokal tanpa mengirim WA asli.
 */
let birthdayGreetingsRunning = false;
async function runBirthdayGreetings(opts = {}) {
  const summary = { today: null, candidates: 0, sent: 0,
    skippedDuplicate: 0, skippedInvalid: 0, held: 0, uncertain: 0,
    failed: 0, alreadyRunning: false };
  if (birthdayGreetingsRunning) {
    summary.alreadyRunning = true;
    return summary;
  }
  birthdayGreetingsRunning = true;
  try {
    const database = opts.db || db;
    const now = opts.now ? new Date(opts.now) : new Date();
    const today = now.toLocaleDateString('en-CA',
      { timeZone: 'Asia/Jakarta' });
    summary.today = today;
    const mmdd = today.slice(5);
    const year = today.slice(0, 4);
    const mmdds = [mmdd];
    if (mmdd === '02-28' &&
        new Date(Number(year), 1, 29).getMonth() !== 1) {
      mmdds.push('02-29');
    }
    const rows = database.prepare(
      `SELECT id,name,phone,birth_date FROM customers
       WHERE substr(birth_date,6,5) IN (${mmdds.map(() => '?').join(',')})
         AND TRIM(COALESCE(phone,''))<>''
         AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')
             IN ('active','aktif')
       ORDER BY id`).all(...mmdds);
    summary.candidates = rows.length;
    const waSvc = opts.waService || require('./whatsappService');
    const render = opts.render ||
      ((values) => waSvc.renderCustomerTemplateMessage(
        'whatsapp_birthday_message', values));
    const send = opts.send ||
      ((phone, msg, sendOpts) =>
        waSvc.sendWhatsAppMessage(phone, msg, sendOpts));
    for (const c of rows) {
      const birthDate = String(c.birth_date || '').trim();
      const age = Number(year) - Number(birthDate.slice(0, 4));
      const validDate = /^\d{4}-\d{2}-\d{2}$/.test(birthDate) &&
        Number(birthDate.slice(5, 7)) >= 1 &&
        Number(birthDate.slice(5, 7)) <= 12 &&
        Number(birthDate.slice(8, 10)) >= 1 &&
        Number(birthDate.slice(8, 10)) <= 31 &&
        age >= 1 && age <= 120;
      if (!validDate) { summary.skippedInvalid++; continue; }
      const key = `birthday_${c.id}_${year}`;
      const done = database.prepare(
        'SELECT value FROM app_settings WHERE key=?').get(key);
      if (done) { summary.skippedDuplicate++; continue; }
      let msg = render({ nama: c.name || '',
        rincian: ` yang ke-${age}` });
      // Tanpa promo (keputusan Imam): templat tersimpan yang
      // menyelipkan promo/diskon/voucher gratis tidak dikirim apa
      // adanya; jatuh ke ucapan sopan bawaan tanpa promo.
      if (/promo|diskon|voucher\s+gratis|gratis\s+.*voucher/i
          .test(String(msg || ''))) {
        msg = 'Assalamualaikum, selamat pagi Kak ' +
          `${c.name || ''}.\n\n🎂 *Selamat Ulang Tahun, Kak ` +
          `${c.name || ''}!*\n\nKeluarga besar Gobes Net ` +
          `mengucapkan selamat ulang tahun yang ke-${age}. ` +
          'Semoga panjang umur, sehat selalu, rezeki lancar, ' +
          'dan semua harapan baik terkabul. 🙏\n\nTerima kasih ' +
          'sudah menjadi pelanggan setia Gobes Net.\n\nSalam,\n' +
          'Tim Gobes Net';
      }
      try {
        const ok = await send(c.phone, msg,
          { category: 'notification', recipientRole: 'customer',
            customerName: c.name || '', customerContext: 'birthday',
            dedupeKey: `birthday:${c.id}:${year}` });
        if (ok && ok.sent === true) {
          database.prepare(
            'INSERT OR REPLACE INTO app_settings (key,value) VALUES (?,?)')
            .run(key, today);
          summary.sent++;
        } else {
          summary.failed++;
          logger.error('[CRON-BIRTHDAY] kiriman ke ' + c.name +
            ' belum terbukti terkirim; penanda tidak ditulis.');
        }
      } catch (e) {
        const text = String((e && (e.code || e.message)) || e);
        if (/WA_SEND_UNCERTAIN/.test(text) || (e && e.uncertain)) {
          // Mungkin sudah terkirim: tandai agar tidak dobel.
          database.prepare(
            'INSERT OR REPLACE INTO app_settings (key,value) VALUES (?,?)')
            .run(key, 'uncertain:' + today);
          summary.uncertain++;
          logger.warn('[CRON-BIRTHDAY] hasil kirim ke ' + c.name +
            ' tidak pasti; ditandai agar tidak dobel.');
        } else if (/WA_GUARD_HELD/.test(text) || (e && e.heldReason)) {
          summary.held++;
          logger.warn('[CRON-BIRTHDAY] kiriman ke ' + c.name +
            ' ditahan penjaga WA; penanda tidak ditulis.');
        } else {
          summary.failed++;
          logger.error('[CRON-BIRTHDAY] gagal kirim ke ' + c.name +
            ': ' + (e && e.message ? e.message : text));
        }
      }
    }
    return summary;
  } finally {
    birthdayGreetingsRunning = false;
  }
}

function startCronJobs() {
  // Seed baseline BC28 paling awal: sisa campaign pra-baseline
  // (Nov 2026) ditutup sebelum jadwal apa pun bisa mengejarnya.
  try { ensureBroadcastBaseline(getWibNow()); }
  catch (e) { logger.warn('[CRON] Seed baseline broadcast gagal: ' + e.message); }
  const automationEnabled = boolSetting44(getSetting('automation_enabled', true), true);
  if (!automationEnabled) { logger.info('[CRON] automation_enabled=false: cron tagihan/isolir/WA/usage/FUP TIDAK dijalankan. Aktifkan sadar di settings.json setelah data & integrasi terverifikasi.'); return; }
  const tz = 'Asia/Jakarta'; // BC/isolir Imam selalu WIB, setting tidak menggeser
  const cronOptions = { scheduled: true, timezone: tz };
  logger.info(`[CRON] Memulai penjadwalan tugas otomatis dengan zona waktu: ${tz}`);

  // Helper agar semua tugas cron otomatis terikat ke zona waktu yang benar (WIB / Asia/Jakarta)
  const scheduleJob = (pattern, fn) => {
    return cron.schedule(pattern, fn, cronOptions);
  };

  // 0. Cleanup otomatis pesanan voucher & topup pending yang kadaluarsa setiap 10 menit
  scheduleJob('*/10 * * * *', async () => {
    try {
      try { require('./moneyAudit34Service').assertNotMaintenance(db, 'cron pembayaran'); }
      catch (_) { return; }
      // Audit34 F1: pemulihan fulfilling basi tiap 10 menit.
      try {
        const m34 = require('./moneyAudit34Service');
        await m34.recoverStaleFulfilling(db, {
          findUser: async (order) => {
            if (!order.voucher_code) return false;
            const users = await mikrotikService.getHotspotUsers(order.router_id).catch(() => null);
            if (!Array.isArray(users)) return null;
            const hit = users.find((u) => String(u.name || u.username || '') === String(order.voucher_code));
            return hit ? { code: order.voucher_code, password: hit.password || order.voucher_password || order.voucher_code } : false;
          },
          createUser: async (order) => {
            const code = String(order.voucher_code || '').trim() ||
              require('crypto').randomBytes(4).toString('hex');
            await mikrotikService.addHotspotUser({ server: 'all', name: code,
              password: code, profile: order.profile_name,
              comment: 'vc-recovery-' + order.id,
              ...(order.validity ? { 'limit-uptime': order.validity } : {}) },
              order.router_id ?? null);
            const hit = await mikrotikService.getHotspotUserByName(code, order.router_id ?? null);
            return hit ? { code, password: code } : null;
          },
          // Audit35 S13: WA kode sesudah fulfilled terverifikasi,
          // dedupe per order.
          notifyBuyer: async (order) => {
            const { sendWA } = await import('./whatsappBot.mjs');
            return sendWA(order.buyer_phone,
              '🎫 *Voucher Anda sudah aktif*\nKode: `' + order.voucher_code +
              '`\nPassword: `' + (order.voucher_password || order.voucher_code) +
              '`\nSilakan login hotspot dengan kode tersebut.',
              { category: 'payment', recipientRole: 'customer',
                customerContext: 'voucher',
                dedupeKey: 'payment:voucher:' + order.id });
          } });
      } catch (e) { logger.warn('[CRON] Pemulihan fulfilling: ' + e.message); }
      // Audit35 S14: lanjutkan sisa antrean rekonsiliasi restore.
      try { require('./moneyAudit35Service').drainRestoreReconciliation(db, { limit: 200 }); } catch (_) {}
      const uniqueCodeService = require('./uniqueCodeService');
      const res = uniqueCodeService.cleanupExpiredPendingOrders();
      if (res.expiredVouchers > 0 || res.expiredTopups > 0) {
        logger.info(`[CRON] Cleaned up expired pending orders: ${res.expiredVouchers} vouchers, ${res.expiredTopups} topups released.`);
      }
    } catch (e) {
      logger.error(`[CRON] Gagal auto-expire pending orders: ${e?.message || e}`);
    }
  });

  // 0b. Sinkron paket voucher dari profile MikroTik tiap 15 menit, hanya
  // router yang memang punya baris paket voucher (bukan router PPPoE).
  // Di luar jalur pembayaran: hanya tabel voucher_packages yang disentuh,
  // paket baru tetap Nonaktif, voucher terjual/transaksi tidak diubah.
  let voucherSyncRunning = false;
  const runVoucherPackageSync = async () => {
    if (voucherSyncRunning) return;
    voucherSyncRunning = true;
    try {
      const { syncVoucherPackagesFromProfiles } = require('../utils/voucherPackageSync');
      const routerIds = db.prepare(
        'SELECT DISTINCT router_id FROM voucher_packages WHERE router_id IS NOT NULL'
      ).all().map(r => Number(r.router_id)).filter(id => id > 0);
      for (const rid of routerIds) {
        try {
          const profiles = await mikrotikService.getHotspotUserProfiles(rid);
          const r = syncVoucherPackagesFromProfiles(db, rid, profiles);
          if (r.updated || r.inserted || r.stale) {
            logger.info(`[CRON] Sinkron paket voucher router ${rid}: updated=${r.updated} inserted=${r.inserted} stale=${r.stale}`);
          }
        } catch (e) {
          logger.warn(`[CRON] Sinkron paket voucher router ${rid} gagal: ${e.message}`);
        }
      }
    } catch (e) {
      logger.warn(`[CRON] Sinkron paket voucher gagal: ${e.message}`);
    } finally {
      voucherSyncRunning = false;
    }
  };
  scheduleJob('*/15 * * * *', runVoucherPackageSync);
  setTimeout(runVoucherPackageSync, 60000);

  // 1. Helper Generate Tagihan Otomatis Bulanan (Idempotent & Timezone-Safe)
  const runMonthlyInvoiceCheck = (triggerLabel) => {
    const nowTz = getCurrentDateInTimezone();
    const month = nowTz.getMonth() + 1;
    const year = nowTz.getFullYear();
    try {
      const count = billingSvc.generateMonthlyInvoices(month, year);
      if (count > 0 || triggerLabel === 'Bulanan Tgl 1') {
        logger.info(`[CRON] (${triggerLabel}) Berhasil generate ${count} tagihan otomatis untuk ${month}/${year}.`);
      }
    } catch (error) {
      logger.error(`[CRON] (${triggerLabel}) Gagal generate tagihan otomatis ${month}/${year}: ${error.message}`);
    }
  };

  // 1a. Jadwal utama setiap tanggal 1 jam 01:00 WIB (menghindari batas tengah malam 23:59-00:01)
  scheduleJob('0 1 1 * *', () => runMonthlyInvoiceCheck('Bulanan Tgl 1'));

  // 1b. Safety-net harian jam 01:05 WIB & catch-up saat startup (sebelum isolir jam 02:00)
  scheduleJob('5 1 * * *', () => runMonthlyInvoiceCheck('Catch-up Harian'));
  setTimeout(() => runMonthlyInvoiceCheck('Startup Catch-up'), 10000);

  // 2. Isolir Otomatis setiap hari jam 02:00
  const runAutoIsolateInner = async (mode) => {
    try { require('./moneyAudit34Service').assertNotMaintenance(db, 'isolir otomatis'); }
    catch (e) { logger.warn('[CRON] Isolir ditahan maintenance: ' + e.message); return; }
    // Retry MikroTik gagal (isolir/buka): hanya pelanggan
    // berpenanda persisten, tanpa WA/status dobel. Jalan tiap
    // jam + startup + sebelum isolir terjadwal, jadi MikroTik
    // yang pulih tidak menunggu besok jam 12.00.
    if (mode === 'retry' || mode === 'postpaid' || mode === 'prepaid' ||
        mode === 'catchup') {
      for (const rid of customerSvc.listMikrotikRetryIds('isolir')) {
        try {
          const r = await customerSvc.retrySuspendMikrotik(rid);
          if (r && r.isolated) logger.info(`[CRON] Retry isolir MikroTik pelanggan ${rid} berhasil.`);
        } catch (e) { logger.error(`[CRON] Retry isolir pelanggan ${rid}: ${e.message}`); }
      }
      for (const rid of customerSvc.listMikrotikRetryIds('nonaktif')) {
        try {
          const r = await customerSvc.retryDeactivateMikrotik(rid);
          if (r && r.deactivated) logger.info(`[CRON] Retry putus layanan nonaktif pelanggan ${rid} berhasil.`);
        } catch (e) { logger.error(`[CRON] Retry nonaktif pelanggan ${rid}: ${e.message}`); }
      }
      for (const rid of customerSvc.listMikrotikRetryIds('aktivasi')) {
        try {
          const r = await customerSvc.retryActivateMikrotik(rid);
          if (r && r.activated) logger.info(`[CRON] Retry buka isolir MikroTik pelanggan ${rid} berhasil.`);
        } catch (e) { logger.error(`[CRON] Retry buka isolir pelanggan ${rid}: ${e.message}`); }
      }
      if (mode === 'retry') return;
    }
    if (!boolSetting44(getSetting('auto_isolate_enabled', true), true)) {
      logger.info('[CRON] auto_isolate_enabled=false: isolir otomatis tidak dijalankan.'); return;
    }
    const now = getWibNow();
    const today = now.getDate();
    logger.info(`[CRON] Menjalankan pengecekan isolir otomatis harian (Tanggal ${today})`);

    let isolatedCount = 0;
    const BATCH_SIZE = 100;
    let lastId = 0;

    while (true) {
      const batch = db.prepare(
        `SELECT c.*, p.billing_type AS package_billing_type
         FROM customers c LEFT JOIN packages p ON c.package_id = p.id
         WHERE LOWER(TRIM(COALESCE(c.status,''))) IN ('active','aktif') /* Audit46 #1 */ AND c.id > ?
         ORDER BY c.id ASC
         LIMIT ?`
      ).all(lastId, BATCH_SIZE);

      if (batch.length === 0) break;

      for (const c of batch) {
        lastId = c.id;
        if (mode === 'prepaid' && !moneyStatus42.isPrepaidBillingType(c.package_billing_type)) continue;
        if (mode === 'postpaid' && moneyStatus42.isPrepaidBillingType(c.package_billing_type)) continue;
        // mode 'catchup' menilai prabayar + pascabayar satu
        // putaran; gerbang masing-masing di bawah yang menjaga
        // tidak isolir dini.
        const isAutoIsolateEnabled = moneyStatus42.moneyBooleanInt(c.auto_isolate, 1) !== 0;
        if (!isAutoIsolateEnabled) continue;

        const isPrepaid = moneyStatus42.isPrepaidBillingType(c.package_billing_type);

        if (isPrepaid) {
          if (isolirSchedule.prepaidIsolationDue({ now, expiredAt: c.expired_at })) {
              try {
                logger.info(`[CRON] Isolir otomatis PRABAYAR: ${c.name} (${c.pppoe_username || c.hotspot_username || '-'}) - Berakhir: ${c.expired_at}`);
                const rIso = await customerSvc.suspendCustomer(c.id);
                if (rIso && rIso.isolated) isolatedCount++;
              } catch (err) {
                logger.error(`[CRON] Gagal isolir prabayar ${c.name}: ${err.message}`);
              }
          }
        } else {
          // Tanggal isolir per pelanggan (input Imam): tgl 2 ya tgl 2,
          // tgl 5 ya tgl 5. Sebelum tanggalnya tidak diisolir.
          const customerIsolirDay = isolirSchedule.effectiveIsolateDay(
            c.isolate_day, getSetting('isolir_day', 2), now.getFullYear(), now.getMonth() + 1);
          const unpaidRow = db.prepare("SELECT COUNT(*) as cnt, MIN(period_year*12+period_month) as oldest_idx FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid' AND (period_year<? OR (period_year=? AND period_month<=?))").get(c.id, now.getFullYear(), now.getFullYear(), now.getMonth()+1);
          const unpaidCount = unpaidRow?.cnt || 0;
          if (isolirSchedule.postpaidIsolationDue({
            now, isolateDay: c.isolate_day,
            fallbackDay: getSetting('isolir_day', 2), unpaidCount,
            oldestUnpaidPeriodIndex: unpaidRow?.oldest_idx })) {
            try {
              logger.info(`[CRON] Isolir otomatis PASCABAYAR: ${c.name} (${c.pppoe_username || c.hotspot_username || '-'}) - Tgl Isolir: ${customerIsolirDay}`);
              const rIso2 = await customerSvc.suspendCustomer(c.id);
              if (rIso2 && rIso2.isolated) isolatedCount++;
            } catch (err) {
              logger.error(`[CRON] Gagal isolir pascabayar ${c.name}: ${err.message}`);
            }
          }
        }
      }

      if (batch.length === BATCH_SIZE) {
        await new Promise(r => setTimeout(r, 300)); // Jeda 300ms antar batch
      }
    }

    logger.info(`[CRON] Selesai pengecekan isolir. Total ${isolatedCount} pelanggan baru di-isolir.`);
  };
  let isolirRunning = false;
  const runAutoIsolate = async (mode) => {
    if (isolirRunning) return;
    isolirRunning = true;
    try {
      // Susulan per jam + startup jalan jam berapa pun untuk
      // PRABAYAR dan pascabayar sekaligus: prabayar yang habis
      // siang (expired_at lewat) dikejar tick per jam berikutnya
      // (bukan menunggu besok 02.00, telat ±24 jam), pascabayar
      // gerbang tanggal+pukul 12.00 WIB per pelanggan ada di
      // postpaidIsolationDue + isolationGuard. Prabayar gerbang
      // prepaidIsolationDue (expired_at jam dinding WIB, tanggal
      // saja = akhir hari) menjaga tidak isolir dini.
      await runAutoIsolateInner(mode);
    } finally { isolirRunning = false; }
  };
  scheduleJob('0 2 * * *', () => runAutoIsolate('prepaid'));
  // Pascabayar: jam 12.00 tepat pada tanggal isolir input tiap
  // pelanggan (status active/aktif), sebelum tanggalnya tidak.
  scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'));
  scheduleJob('15 * * * *', () => runAutoIsolate('catchup'));
  // MikroTik gagal (isolir/buka isolir/nonaktif): retry
  // hitungan menit, bukan menunggu catchup per jam, apalagi
  // isolir tanggal 2. Hanya pelanggan berpenanda; WA isolir
  // susulan yang belum jatuh tempo tidak dipaksa (gerbang di
  // retrySuspendMikrotik), tanpa WA/status dobel.
  let activateRetryRunning = false;
  const runActivateRetry = async () => {
    if (activateRetryRunning) return;
    activateRetryRunning = true;
    try {
      for (const rid of customerSvc.listMikrotikRetryIds('isolir')) {
        try {
          const r = await customerSvc.retrySuspendMikrotik(rid);
          if (r && r.isolated) logger.info(`[CRON] Retry isolir MikroTik pelanggan ${rid} berhasil.`);
        } catch (e) { logger.error(`[CRON] Retry isolir pelanggan ${rid}: ${e.message}`); }
      }
      for (const rid of customerSvc.listMikrotikRetryIds('nonaktif')) {
        try {
          const r = await customerSvc.retryDeactivateMikrotik(rid);
          if (r && r.deactivated) logger.info(`[CRON] Retry putus layanan nonaktif pelanggan ${rid} berhasil.`);
        } catch (e) { logger.error(`[CRON] Retry nonaktif pelanggan ${rid}: ${e.message}`); }
      }
      for (const rid of customerSvc.listMikrotikRetryIds('aktivasi')) {
        try {
          const r = await customerSvc.retryActivateMikrotik(rid);
          if (r && r.activated) logger.info(`[CRON] Retry buka isolir MikroTik pelanggan ${rid} berhasil.`);
        } catch (e) { logger.error(`[CRON] Retry buka isolir pelanggan ${rid}: ${e.message}`); }
      }
    } finally { activateRetryRunning = false; }
  };
  scheduleJob('2-59/5 * * * *', runActivateRetry);
  setTimeout(() => runAutoIsolate('catchup'), 90000);
  // Tick susulan startup: gerbang tanggal+jam di handler mencegah
  // isolir sebelum waktunya; server mati lewat jadwal dikejar.
  setTimeout(() => { runAutoIsolate('prepaid'); runAutoIsolate('postpaid'); }, 100000);

  // Guard anti tumpang tindih: sesi BC bisa berjam-jam (jeda
  // anti-spam); pemanggilan 09.00 berikutnya tidak boleh jalan
  // bersamaan dan mengklaim/mengirim penerima yang sama.
  let bcRunning = false;
  const runBroadcast28 = async () => {
    try { require('./moneyAudit34Service').assertNotMaintenance(db, 'broadcast tagihan'); }
    catch (e) { logger.warn('[CRON] Broadcast ditahan maintenance: ' + e.message); return; }
    // Broadcast KESELURUHAN tanggal 28 pukul 09.00 untuk semua
    // pelanggan (bukan mengikuti tanggal isolir per pelanggan),
    // isinya tagihan bulan depan. Server mati tgl 28 dikejar
    // paling lama 14 hari kalender sejak tgl 28 campaign itu
    // (28 Des-11 Jan); lewat itu ditutup expired/skipped, tidak
    // dikirim basi dan tidak memblokir campaign bulan berjalan.
    // Campaign sebelum baseline tidak pernah dikejar.
    const _nowBc = getWibNow();
    const _bcSeed = ensureBroadcastBaseline(_nowBc);
    const _bcKeys = [isolirSchedule.broadcastKey(_nowBc.getFullYear(), _nowBc.getMonth() + 1)];
    const _prevBc = _nowBc.getMonth() === 0
      ? { y: _nowBc.getFullYear() - 1, m: 12 }
      : { y: _nowBc.getFullYear(), m: _nowBc.getMonth() };
    _bcKeys.push(isolirSchedule.broadcastKey(_prevBc.y, _prevBc.m));
    const _bcProgressByKey = {};
    for (const k of _bcKeys) _bcProgressByKey[k] = db.getAppSetting(k);
    const _bc = isolirSchedule.broadcastDecision(_nowBc, {
      baseline: _bcSeed.baseline, progressByKey: _bcProgressByKey });
    // Tutup campaign pra-baseline/lewat umur walau hari ini tidak
    // ada yang due (mis. 12 Jan campaign Des kedaluwarsa).
    for (const closeKey of _bc.closeKeys) {
      const parsedClose = isolirSchedule.parseBroadcastKey(closeKey);
      const baseParsed = isolirSchedule.parseBroadcastBaseline(_bcSeed.baseline);
      const praBaseline = parsedClose && baseParsed &&
        (parsedClose.year * 12 + parsedClose.month) < baseParsed.index;
      const closed = closeBroadcastCampaign(closeKey,
        praBaseline ? 'pre-baseline' : 'expired-catchup-window', _nowBc);
      if (closed) notifyBroadcastClosed(closed);
    }
    if (!_bc.due) return;
    const _bcKey = _bc.key;
    const _bcProgress = isolirSchedule.parseBroadcastProgress(db.getAppSetting(_bcKey));
    if (_bcProgress.corrupt) {
      logger.warn(`[CRON] Catatan progres broadcast ${_bcKey} rusak; campaign dianggap sudah dimulai, anti-dobel penerima dijaga claim persisten per nomor.`);
    }
    if (_bc.catchUp) logger.info(`[CRON] Broadcast tagihan ${_bcKey} dikejar (jadwal utama tgl 28 09.00 terlewat/server mati, masih dalam jendela ${isolirSchedule.BROADCAST_CATCHUP_MAX_AGE_DAYS} hari).`);
    // Konfirmasi ke admin lewat Telegram + aplikasi (bukan WA):
    // Imam tahu BC jalan/terlewat/terkirim berapa tanpa membuka log.
    const _bcDate = `${_nowBc.getFullYear()}-${String(_nowBc.getMonth()+1).padStart(2,'0')}-${String(_nowBc.getDate()).padStart(2,'0')}`;
    const _bcNotify = (suffix, title, body, severity) => {
      try {
        require('./adminNotifyService').notify({
          dedupeKey: `broadcast28:${_bcKey}:${suffix}:${_bcDate}`,
          type: 'broadcast28', title, body, severity: severity || 'info'
        });
      } catch (e) { logger.warn(`[CRON] Konfirmasi broadcast gagal dicatat: ${e.message}`); }
    };
    // Simpan progres LENGKAP (started/terminal/attempts ikut),
    // bukan hanya sentIds+done, agar penanda tidak hilang.
    const _bcSaveProgress = (done) => {
      db.saveAppSetting(_bcKey,
        isolirSchedule.serializeBroadcastProgress(_bcProgress, done));
    };
    // Penanda started ditulis SEBELUM cek pengaturan/WA: campaign
    // yang tertahan pengaturan/WA mati tetap tercatat pernah
    // dimulai dan dikejar dalam jendela 14 hari, bukan hilang
    // tanpa jejak lalu muncul basi berbulan-bulan kemudian.
    _bcProgress.started = true;
    if (!_bcProgress.startedAt) _bcProgress.startedAt = _nowBc.toISOString();
    _bcProgress.lastAttemptAt = _nowBc.toISOString();
    _bcSaveProgress(false);
    const _bcBlocked = (reason) => {
      _bcProgress.lastAttemptAt = new Date().toISOString();
      _bcProgress.lastBlockedReason = reason;
      _bcSaveProgress(false);
    };
    const bool43 = require('../utils/backupSchedule').parseBooleanSetting;
    const enabled = bool43(getSetting('whatsapp_auto_billing_enabled', false), false);
    const waEnabled = bool43(getSetting('whatsapp_enabled', false), false);
    const billingEnabled = bool43(getSetting('whatsapp_billing_to_customer_enabled', true), true);
    if (!enabled || !waEnabled || !billingEnabled) {
      _bcBlocked('settings-disabled');
      _bcNotify('skipped-settings', '⚠️ Broadcast tagihan tanggal 28 tidak jalan',
        'Pengaturan broadcast otomatis / WhatsApp / kirim tagihan ke pelanggan belum aktif semua. Sisa kiriman dikejar jadwal berikutnya sesudah diaktifkan.', 'warning');
      return;
    }

    const gatewayType = String(getSetting('wa_gateway_type', 'baileys') || '').trim().toLowerCase() || 'baileys';
    const waSvc = require('./whatsappService');
    if (!['baileys', 'fonnte', 'meta'].includes(gatewayType)) {
      _bcBlocked('gateway-unknown');
      logger.warn('[CRON] Gateway WA tidak dikenal, pengingat tagihan otomatis dilewati.');
      _bcNotify('skipped-gateway', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'Gateway WhatsApp di pengaturan tidak dikenal (harus Baileys/Fonnte/Meta). Sisa kiriman dikejar jadwal berikutnya sesudah diperbaiki.', 'warning');
      return;
    }
    if (gatewayType === 'meta') {
      const phoneId = String(getSetting('meta_phone_number_id', '') || '').trim();
      const token = String(getSetting('meta_access_token', '') || '').trim();
      if (!phoneId || !token) {
        _bcBlocked('meta-credentials-missing');
        logger.warn('[CRON] Kredensial Meta API belum diisi, pengingat tagihan otomatis dilewati.');
        _bcNotify('skipped-meta', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'Kredensial Meta API belum lengkap. Sisa kiriman dikejar jadwal berikutnya.', 'warning');
        return;
      }
    } else if (gatewayType === 'fonnte') {
      const token = String(getSetting('fonnte_token', '') || '').trim();
      if (!token) {
        _bcBlocked('fonnte-token-missing');
        logger.warn('[CRON] Token Fonnte belum diisi, pengingat tagihan otomatis dilewati.');
        _bcNotify('skipped-fonnte', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'Token Fonnte belum diisi. Sisa kiriman dikejar jadwal berikutnya.', 'warning');
        return;
      }
    } else {
      let whatsappStatus;
      try {
        const mod = await import('./whatsappBot.mjs');
        whatsappStatus = mod.whatsappStatus;
      } catch (e) {
        _bcBlocked('wa-bot-load-failed');
        logger.error(`[CRON] Gagal load WhatsApp bot: ${e.message || e}`);
        _bcNotify('skipped-bot', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'WhatsApp bot gagal dimuat. Sisa kiriman dikejar jadwal berikutnya.', 'warning');
        return;
      }

      if (!whatsappStatus || whatsappStatus.connection !== 'open') {
        _bcBlocked('wa-not-connected');
        logger.warn('[CRON] WhatsApp bot belum terhubung, pengingat tagihan otomatis dilewati.');
        _bcNotify('skipped-wa', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'WhatsApp belum terhubung/scan QR. Sisa kiriman dikejar jadwal berikutnya tanpa dobel.', 'warning');
        return;
      }
    }

    // Pengaturan + WA lolos: sesi benar-benar jalan.
    _bcProgress.lastBlockedReason = null;
    _bcProgress.lastAttemptAt = new Date().toISOString();
    _bcSaveProgress(false);

    const resolveBaseUrl = () => {
      const explicit = String(getSetting('public_base_url', '') || '').trim();
      if (explicit) return explicit.replace(/\/+$/, '');

      const hostRaw = String(getSetting('server_host', 'localhost') || 'localhost').trim();
      const port = Number(getSetting('server_port', 3001) || 3001);
      const hasProto = /^https?:\/\//i.test(hostRaw);
      const proto = port === 443 ? 'https' : 'http';
      const host = hasProto ? hostRaw.replace(/\/+$/, '') : `${proto}://${hostRaw}`;
      const withPort = (port === 80 || port === 443) ? host : `${host}:${port}`;
      return withPort.replace(/\/+$/, '');
    };

    const loginLink = `${resolveBaseUrl()}/customer/login`;
    const baseDelayMs = getBroadcastDelaySeconds() * 1000; // satu sumber jeda BC
    const batchSize = 15; // 15 pesan per batch (dari 20)
    const batchPauseMs = 120000; // Pause 2 menit setelah batch (dari 1 menit)

    const today = _nowBc;
    const day = today.getDate();

    const _bcCampaign = isolirSchedule.parseBroadcastKey(_bcKey);
    // P1 26 Des 2026: pelanggan yang generate bulan depannya
    // gagal/dilewati dicatat di sini; keputusan tahan di bawah
    // memakai bukti tagihan bulan depan + kewajiban pelanggan,
    // alasan generate ini memperjelas alert admin.
    const bcGenerateSkipped = new Map();
    if (_bcCampaign) {
      const _nextBc = _bcCampaign.month === 12
        ? { m: 1, y: _bcCampaign.year + 1 }
        : { m: _bcCampaign.month + 1, y: _bcCampaign.year };
      try {
        // includeSuspended: yang sudah terisolir sebelum tgl 28
        // tetap diterbitkan tagihan bulan depannya agar QR BC
        // Januari benar-benar ada (status tidak diaktifkan;
        // ditangguhkan juga tidak diaktifkan dini di sini).
        const madeBc = billingSvc.generateMonthlyInvoices(_nextBc.m, _nextBc.y,
          { includeSuspended: true,
            onSkipped: (cust, reason, message) => {
              bcGenerateSkipped.set(Number(cust.id), { reason, message });
            } });
        if (madeBc > 0) logger.info(`[CRON] BC28: ${madeBc} tagihan bulan depan ${_nextBc.m}/${_nextBc.y} diterbitkan sebelum broadcast.`);
      } catch (e) {
        logger.error(`[CRON] BC28: generate tagihan bulan depan gagal: ${e.message}`);
        _bcBlocked('generate-next-month-failed');
        _bcNotify('skipped-generate', '⚠️ Broadcast tagihan tanggal 28 ditahan',
          'Tagihan bulan depan gagal diterbitkan, jadi BC tidak dikirim agar tidak ada pesan lunas palsu. Sisa dikejar jadwal berikutnya sesudah diperbaiki.', 'warning');
        return;
      }
    }
    const customers = customerSvc.getAllCustomers();
    let targetCount = 0;
    let sent = 0;
    let failed = 0;
    let batchCount = 0;

    const defaultTemplate =
      `{{sapaan}}\n\n` +
      `Terima kasih atas kepercayaan Kakak menggunakan layanan Gobes Net. Dengan hormat kami sampaikan rincian tagihan bulan depan Kakak, mohon berkenan melakukan pembayaran sebelum tanggal isolir agar layanan Kakak tetap lancar.\n\n` +
      `👤 *Pelanggan:* {{nama}}\n` +
      `📦 *Paket:* {{paket}}\n` +
      `📅 *Periode:* {{periode}}\n` +
      `🗓️ *Masa layanan:* {{masa_layanan}}\n` +
      `⏰ *Batas pembayaran:* sebelum tanggal isolir pukul 12.00 WIB ({{batas_isolir}})\n` +
      `💰 *Total Tagihan:* Rp {{tagihan}}\n` +
      `💰 *Nominal QRIS:* Rp {{qris_nominal}}\n\n` +
      `Portal pelanggan: {{link}}\n\n` +
      `Terima kasih atas perhatian dan kerja sama Kakak.\n` +
      `Salam hormat,\nTim Gobes Net`;
    const template = normalizeReminderTemplate(String(db.getAppSetting('whatsapp_auto_billing_message', defaultTemplate) || defaultTemplate));
    const defaultQrisTemplate = `{{sapaan}}\n\nTerima kasih atas kepercayaan Kakak menggunakan layanan Gobes Net. Dengan hormat kami sampaikan rincian tagihan bulan depan Kakak:\n\n👤 *Pelanggan:* {{nama}}\n📦 *Paket:* {{paket}}\n📅 *Periode:* {{periode}}\n🗓️ *Masa layanan:* {{masa_layanan}}\n⏰ *Batas pembayaran:* sebelum tanggal isolir pukul 12.00 WIB ({{batas_isolir}})\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}\n\n{{qris_qr}}\n\nPortal pelanggan: {{link}}\n\nTerima kasih atas perhatian dan kerja sama Kakak.\nSalam hormat,\nTim Gobes Net`;
    const templateQris = normalizeQrisManualTemplate(String(db.getAppSetting('whatsapp_billing_qris_message', defaultQrisTemplate) || defaultQrisTemplate));
    const templateBroadcastPaid = normalizeBroadcastPaidTemplate(db.getAppSetting('whatsapp_broadcast_paid_message', ''));

    // Target BC tgl 28: SEMUA pelanggan PPPoE aktif (Imam 22 Des),
    // bukan hanya penunggak, DITAMBAH pelanggan terisolir yang
    // masih menunggak s.d. tagihan bulan depan campaign: yang
    // sudah terisolir sebelum tgl 28 dan yang baru terisolir di
    // tengah hari/sesi BC (susulan hari sama) tetap menerima QR
    // Januari, bukan dibuang. includeSuspended SELALU true di
    // campaign ini, bukan hanya saat catch-up. Dedupe per nomor
    // bersama sesudah ini: satu nomor ditandai terkirim untuk
    // semua id-nya, jeda anti-spam waGuard tetap per kiriman.
    const _campT = isolirSchedule.parseBroadcastKey(_bcKey);
    const _maxT = _campT ? _campT.year * 12 + _campT.month + 1 : 0;
    const eligibleBcCustomers = (list) =>
      isolirSchedule.broadcastTargets(list, { includeSuspended: true })
        .filter((c) => moneyStatus42.isCustomerActiveStatus(c.status) ||
          (billingSvc.getUnpaidInvoicesByCustomerId(c.id) || []).some((inv) =>
            Number(inv.period_year) * 12 + Number(inv.period_month) <= _maxT && Number(inv.amount) > 0));
    const eligibleCustomers = eligibleBcCustomers(customers);
    const initialEligibleIds = new Set(eligibleCustomers.map((c) => Number(c.id)));
    // Sisa eligible yang BELUM terkirim/terminal menurut data
    // segar. Dipakai sebelum campaign ditandai done: pelanggan
    // yang baru jadi eligible di tengah sesi (baru terisolir,
    // baru aktif, nomor baru diisi) tidak boleh tertinggal
    // sementara campaign dinyatakan selesai tanpanya.
    const remainingNewEligibleBc = () => {
      const freshEligible = eligibleBcCustomers(customerSvc.getAllCustomers());
      const remaining = [];
      for (const c of freshEligible) {
        const id = Number(c.id);
        if (initialEligibleIds.has(id)) continue;
        if (_bcProgress.sentIds.has(id) ||
            _bcProgress.terminalFailedIds.has(id)) continue;
        try {
          const pk = require('./moneyAudit34Service').peekBroadcastRecipient(db, {
            campaign: 'broadcast28:' + _bcKey, customerId: c.id, phone: c.phone });
          if (pk.claimed) { _bcProgress.sentIds.add(id); continue; }
        } catch (_) {}
        remaining.push(c);
      }
      return remaining;
    };
    const _bcGrouped = isolirSchedule.groupBroadcastRecipients(
      eligibleCustomers, _bcProgress.sentIds);
    for (const id of _bcGrouped.alreadyNotifiedIds) _bcProgress.sentIds.add(id);
    const targetCustomers = _bcGrouped.targets.map((g) => ({
      ...g.customer,
      _groupIds: g.ids,
      _groupCustomers: eligibleCustomers.filter((x) => g.ids.includes(Number(x.id)))
    }));
    const targetIdsByCustomerId = new Map(
      _bcGrouped.targets.map((g) => [Number(g.customer.id), g.ids]));
    // Audit35 F2: JANGAN claim semua penerima sebelum loop.
    // Peek saja untuk membuang yang sudah pernah claim; claim
    // sungguhan per penerima tepat sebelum kirim di dalam loop,
    // sehingga held berhenti tidak membakar penerima belum dicoba.
    const m34bc = require('./moneyAudit34Service');
    for (const t of targetCustomers) {
      const freshCust = [];
      for (const gc of (t._groupCustomers || [t])) {
        // Gagal permanen/gave-up sesi sebelumnya: terminal,
        // tidak dicoba lagi dan tidak menahan campaign selesai.
        if (_bcProgress.terminalFailedIds.has(Number(gc.id))) continue;
        const pk = m34bc.peekBroadcastRecipient(db, {
          campaign: 'broadcast28:' + _bcKey, customerId: gc.id, phone: gc.phone || t.phone });
        if (!pk.claimed) freshCust.push(gc);
        else _bcProgress.sentIds.add(Number(gc.id));
      }
      t._groupCustomers = freshCust;
      t._groupIds = freshCust.map((gc) => Number(gc.id));
      t._bcClaims35 = null;
    }
    const filteredTargets = targetCustomers.filter((t) => t._groupCustomers.length > 0);
    targetCustomers.length = 0; targetCustomers.push(...filteredTargets);

    // P1 26 Des 2026: tahan grup nomor yang salah satu
    // pelanggannya seharusnya punya tagihan bulan depan tetapi
    // tagihan itu tidak terbit (generate gagal/dilewati: tanpa
    // paket, paket rusak, prabayar habis) atau statusnya belum
    // terbukti lunas. Tanpa tahan ini ringkasan tunggakannya
    // nol dan ia menerima pesan "sudah lunas" palsu tanpa QR,
    // lalu campaign ditandai selesai. Grup ditahan utuh (satu
    // nomor satu kiriman, dedupe per nomor tetap utuh): tidak
    // dikirimi, tidak masuk sentIds/terminal, campaign TIDAK
    // selesai, admin dialert; sesi berikutnya dalam jendela
    // campaign mengiriminya sesudah data diperbaiki. Yang
    // memang lunas (tagihan bulan depan lunas / prabayar masa
    // aktif melewati masa layanan) tidak ditahan.
    const heldBcGroups = [];
    const heldBcCustomers = [];
    if (_campT) {
      const bcNextHeld = _campT.month === 12
        ? { m: 1, y: _campT.year + 1 }
        : { m: _campT.month + 1, y: _campT.year };
      const bcNextInvoiceByCustomer = new Map(
        db.prepare('SELECT customer_id, status, amount FROM invoices WHERE period_month=? AND period_year=?')
          .all(bcNextHeld.m, bcNextHeld.y)
          .map((r) => [Number(r.customer_id), r]));
      for (const t of targetCustomers) {
        const holds = (t._groupCustomers || [t])
          .map((gc) => ({ gc, hold: isolirSchedule.broadcastNextInvoiceHold({
            customer: gc,
            nextInvoice: bcNextInvoiceByCustomer.get(Number(gc.id)) || null,
            campaignYear: _campT.year, campaignMonth: _campT.month,
            fallbackDay: getSetting('isolir_day', 2) }) }))
          .filter((x) => x.hold);
        if (holds.length) {
          heldBcGroups.push(t);
          heldBcCustomers.push(...holds);
        }
      }
      if (heldBcGroups.length) {
        const heldSet = new Set(heldBcGroups);
        const keptTargets = targetCustomers.filter((t) => !heldSet.has(t));
        targetCustomers.length = 0;
        targetCustomers.push(...keptTargets);
        _bcProgress.lastBlockedReason = 'generate-next-invoice-held';
        _bcSaveProgress(false);
        const heldList = heldBcCustomers.map(({ gc, hold }) => {
          const gen = bcGenerateSkipped.get(Number(gc.id));
          return `${gc.name || 'Pelanggan'} (#${gc.id}: ${hold.message}` +
            (gen && gen.message && !hold.message.includes(gen.message)
              ? `; generate: ${gen.message}` : '') + ')';
        }).join(', ');
        logger.warn(`[CRON] BC28: ${heldBcCustomers.length} pelanggan ditahan (tagihan bulan depan belum terbukti): ${heldList}`);
        _bcNotify('held-generate', '⚠️ Broadcast tagihan tanggal 28 ditahan sebagian',
          `${heldBcCustomers.length} pelanggan TIDAK dikirimi pesan lunas dan campaign TIDAK ditandai selesai karena tagihan bulan depannya belum terbit/belum terbukti lunas: ${heldList}. Perbaiki paket/data pelanggan itu, sisa kiriman dikejar jadwal berikutnya dalam jendela ${isolirSchedule.BROADCAST_CATCHUP_MAX_AGE_DAYS} hari.`,
          'warning');
      }
    }

    // Preflight QRIS: BC bertunggakan tanpa gambar QR tidak boleh
    // ditandai terkirim/selesai. Tahan sesi sebelum claim apa pun.
    {
      const campPre = isolirSchedule.parseBroadcastKey(_bcKey);
      const maxPre = campPre ? campPre.year * 12 + campPre.month + 1 : 0;
      const hasUnpaidTarget = targetCustomers.some((t) =>
        (t._groupCustomers || [t]).some((gc) =>
          (billingSvc.getUnpaidInvoicesByCustomerId(gc.id) || []).some((inv) =>
            Number(inv.period_year) * 12 + Number(inv.period_month) <= maxPre && Number(inv.amount) > 0)));
      const qrisPayloadPre = String(getSetting('qris_static_payload', '') || '').trim();
      const qrisEnabledPre = boolSetting44(getSetting('qris_static_enabled', true), true);
      // Gateway aktif apa pun (Baileys/Fonnte/Meta) mengirim BC
      // + gambar QRIS lewat whatsappService; BC tidak lagi mati
      // total hanya karena gateway bukan Baileys. Yang menahan
      // hanya QRIS memang belum siap (nonaktif/payload kosong).
      if (hasUnpaidTarget && (!qrisEnabledPre || !qrisPayloadPre)) {
        _bcBlocked('qris-image-unavailable');
        _bcNotify('skipped-qris', '⚠️ Broadcast tagihan tanggal 28 ditahan',
          'QRIS belum siap, jadi BC bertunggakan tidak dikirim tanpa QR. Sisa dikejar jadwal berikutnya sesudah QRIS diperbaiki.', 'warning');
        return;
      }
    }
    if (targetCustomers.length === 0) {
      // Cek ulang segar: yang baru eligible (mis. baru terisolir
      // sesudah daftar awal dibuat) menahan done; sesi berikutnya
      // dalam jendela campaign mengiriminya.
      const newEligibleEmpty = remainingNewEligibleBc();
      if (newEligibleEmpty.length) {
        _bcProgress.lastBlockedReason = 'new-eligible-pending';
        _bcSaveProgress(false);
        _bcNotify('partial-new-eligible', '⚠️ Broadcast tagihan tanggal 28 belum tuntas',
          `${newEligibleEmpty.length} pelanggan baru menjadi target (baru terisolir/baru aktif) dan belum menerima broadcast; campaign TIDAK ditandai selesai dan sisa dikejar jadwal berikutnya dalam jendela ${isolirSchedule.BROADCAST_CATCHUP_MAX_AGE_DAYS} hari.`, 'warning');
        return;
      }
      if (heldBcGroups.length) {
        // Semua sisa target tertahan generate: bukan selesai.
        // Alert admin sudah dikirim di atas; dikejar sesi berikut.
        _bcProgress.lastBlockedReason = 'generate-next-invoice-held';
        _bcSaveProgress(false);
        return;
      }
      logger.info('[CRON] Tidak ada pelanggan PPPoE aktif bernomor WA untuk broadcast hari ini.');
      _bcProgress.lastBlockedReason = null;
      _bcSaveProgress(true);
      _bcNotify('done-empty', '✅ Broadcast tagihan tanggal 28 selesai',
        `Tidak ada nomor PPPoE aktif yang tersisa untuk dikirimi. Total tercatat menerima: ${_bcProgress.sentIds.size} pelanggan.` +
        (_bcProgress.terminalFailedIds.size
          ? ` Gagal permanen (tidak dikejar lagi): ${_bcProgress.terminalFailedIds.size} pelanggan (ID ${[..._bcProgress.terminalFailedIds].join(', ')}).`
          : ''));
      return;
    }

    logger.info(`[CRON] Memulai broadcast tagihan tgl 28 ke ${targetCustomers.length} nomor pelanggan PPPoE aktif (semua, bukan hanya penunggak) dengan jeda anti-spam.`);

    // Kirim pesan dengan smart rate limit.
    // done campaign = !guardHeld && retryableFailed===0: gagal
    // permanen penerima (terminalFailedIds) dan gave-up sesudah
    // 3 sesi tidak menahan selesai, tetapi dilaporkan ke admin.
    let guardHeld = false;
    let stopSession = false; // error sistemik/ambang sistemik
    let retryableFailed = 0;
    let terminalFailedSession = 0;
    const sessionTerminalIds = [];
    let sessionTerminalGroups = 0;
    for (let i = 0; i < targetCustomers.length; i++) {
      if (guardHeld || stopSession) break; // sisa dikejar jadwal berikutnya, bukan dipaksa sekarang
      const c = targetCustomers[i];
      let attemptCount = 0;
      const maxAttempts = 3;

      while (attemptCount < maxAttempts) {
        try {
          // Smart Random Delay
          const randomDelay = getRandomDelay(baseDelayMs, 2000);
          await new Promise(r => setTimeout(r, randomDelay));

          const groupCustomers = c._groupCustomers && c._groupCustomers.length ? c._groupCustomers : [c];
          // SATU basis BC28 untuk teks total DAN QRIS: tunggakan
          // s.d. campaign + tagihan bulan depan campaign; dua
          // bulan depan tidak ikut. Grup multi: rincian+QR per
          // pelanggan.
          const money33 = require('./moneyAudit33Service');
          const bcCampaign = isolirSchedule.parseBroadcastKey(_bcKey) ||
            { year: _nowBc.getFullYear(), month: _nowBc.getMonth() + 1 };
          const dueByCustomer = groupCustomers.map((gc) =>
            money33.broadcastSummaryForCustomer(gc,
              billingSvc.getUnpaidInvoicesByCustomerId(gc.id) || [],
              bcCampaign));
          const unpaidInvoices = dueByCustomer.flatMap((d) =>
            d.invoices.map((inv) => ({ ...inv, _customerName: d.name })));
          const summary = formatUnpaidInvoicesSummary(unpaidInvoices);
          const totalTagihan = summary.totalAmount;
          const rincianBulan = summary.periodText;
          const displayPeriode = summary.isMultiple
            ? `${summary.periodText}\n\n📋 *Rincian Tunggakan:*\n${summary.breakdownText}`
            : summary.periodText;

          // Process Dynamic QRIS if enabled & available
          let qrisImageBuffer = null;
          let qrisUniqueCode = 0;
          let finalTagihanStr = totalTagihan.toLocaleString('id-ID');

          const qrisPerCustomer = [];
          if (unpaidInvoices.length > 0) {
            try {
              const uniqueCodeService = require('./uniqueCodeService');
              for (const d of dueByCustomer) {
                if (!d.invoices.length || !(d.total > 0)) continue;
                const inv0 = d.invoices[0];
                let code0 = 0;
                let amt0 = 0;
                // Selalu ensure: snapshot+riwayat QR ditulis ulang
                // untuk komposisi BC ini, nominal lama sama total
                // tidak boleh memakai snapshot basi.
                try {
                  const ensured = uniqueCodeService.ensureInvoiceQrisUnique(inv0, false, { campaign: bcCampaign });
                  code0 = ensured.uniqueCode; amt0 = ensured.amountUnique;
                } catch (e) {
                  logger.error(`[CRON] Gagal alokasi kode QRIS: ${e?.message || e}`);
                }
                // Audit34 T13: alokasi gagal -> QR nominal lama
                // TIDAK dikirim; teks jujur + daftar gagal admin.
                const qrDecision = require('./moneyAudit34Service').broadcastQrDecision({
                  allocated: amt0 > 0 && code0 > 0 && (amt0 - code0 === d.total),
                  amountUnique: amt0, totalDue: d.total });
                if (!qrDecision.sendQr) {
                  amt0 = 0; code0 = 0;
                  try { require('./moneyAudit32Service').queueReview(db, {
                    kind: 'broadcast_qris_allocation_failed', entityType: 'customer',
                    entityId: d.customerId, amount: d.total,
                    reason: qrDecision.message,
                    dedupeKey: 'bc-qris-fail:' + _bcKey + ':' + d.customerId }); } catch (_) {}
                }
                qrisPerCustomer.push({ customerId: d.customerId, name: d.name, total: d.total,
                  periodText: d.periodText, code: code0, amountUnique: amt0, invoice: inv0,
                  packageName: (groupCustomers.find((gc) => Number(gc.id) === Number(d.customerId)) || {}).package_name || '' });
              }
              const firstQris = qrisPerCustomer[0] || {};
              const inv = firstQris.invoice || unpaidInvoices[0];
              let code = firstQris.code || 0;
              let amt = groupCustomers.length === 1 ? (firstQris.amountUnique || 0) : 0;
              if (groupCustomers.length > 1) {
                finalTagihanStr = totalTagihan.toLocaleString('id-ID') +
                  ' (total; nominal QRIS per pelanggan ada di rincian bawah, bayar terpisah)';
              }

              if (amt > 0) {
                qrisUniqueCode = code;
                finalTagihanStr = amt.toLocaleString('id-ID');
                const qrisPayload = String(getSetting('qris_static_payload', '') || '').trim();
                const qrisEnabledRaw = getSetting('qris_static_enabled', true);
                const qrisEnabled = boolSetting44(qrisEnabledRaw, true);

                if (qrisEnabled && qrisPayload && typeof qrisUtil.buildDynamicQrisJpgBuffer === 'function') {
                  qrisImageBuffer = await qrisUtil.buildDynamicQrisJpgBuffer(qrisPayload, amt, {
                    customerName: c.name,
                    invoiceNumber: inv ? inv.invoice_number : '',
                    packageName: c.package_name || inv?.package_name || '-'
                  });
                }
              }
              if (groupCustomers.length === 1 && amt > 0 && !qrisImageBuffer)
                throw new Error('Gambar QRIS BC gagal dibuat; penerima tidak ditandai terkirim');
              // Grup satu nomor banyak pelanggan: TIDAK ada gambar
              // QR gabungan. Gambar QR dibuat PER pelanggan dengan
              // nominal uniknya sendiri, dikirim terpisah per nama
              // (caption nama+periode+nominal persis) sebelum pesan
              // rincian utama. Payload QRIS kosong/nonaktif = teks
              // nominal persis per nama + portal, tanpa gambar palsu.
              if (groupCustomers.length > 1) {
                const qrisPayload = String(getSetting('qris_static_payload', '') || '').trim();
                const qrisEnabledRaw = getSetting('qris_static_enabled', true);
                const qrisEnabled = boolSetting44(qrisEnabledRaw, true);
                if (qrisEnabled && qrisPayload && typeof qrisUtil.buildDynamicQrisJpgBuffer === 'function') {
                  for (const q of qrisPerCustomer) {
                    if (!(q.amountUnique > 0)) continue;
                    try {
                      q.imageBuffer = await qrisUtil.buildDynamicQrisJpgBuffer(
                        qrisPayload, q.amountUnique, {
                          customerName: q.name,
                          invoiceNumber: q.invoice ? q.invoice.invoice_number : '',
                          packageName: q.packageName || '-'
                        });
                    } catch (e) {
                      throw new Error('Gambar QRIS BC per pelanggan gagal dibuat: ' + e.message);
                    }
                  }
                }
              }
            } catch (qrisErr) {
              logger.warn(`[CRON] Gagal generate QRIS dinamis untuk ${c.name}: ${qrisErr.message}`);
            }
          }

          if (unpaidInvoices.length > 0) {
            if (groupCustomers.length === 1 && qrisPerCustomer[0])
              qrisPerCustomer[0].imageBuffer = qrisImageBuffer;
            const dueCount = dueByCustomer.filter((d) => d.invoices.length && d.total > 0).length;
            const qrisReady = qrisPerCustomer.length === dueCount &&
              qrisPerCustomer.every((q) => q.amountUnique > 0 && q.imageBuffer);
            if (!qrisReady) {
              const e = new Error('QRIS BC belum siap (payload/generate/alokasi); penerima ditahan');
              e.code = 'BC_QRIS_NOT_READY'; throw e;
            }
          }
          // Format pesan dengan Spintax & variation untuk anti-spam.
          // Semua PPPoE aktif dikirimi: yang sudah lunas menerima
          // pemberitahuan periode berjalan tanpa tagihan Rp0/QRIS.
          const hasUnpaid = unpaidInvoices.length > 0 && totalTagihan > 0;
          const activeTemplate = !hasUnpaid ? templateBroadcastPaid
            : (qrisImageBuffer && templateQris) ? templateQris : template;
          const groupNames = [...new Set(groupCustomers
            .map((gc) => gc.name).filter(Boolean))];
          const greetingName = groupNames.length === 1
            ? groupNames[0] : '';
          // Masa layanan bulan depan isolir-ke-isolir per
          // pelanggan (tanggal inputnya sendiri).
          const bcCampaign2 = isolirSchedule.parseBroadcastKey(_bcKey) ||
            { year: _nowBc.getFullYear(), month: _nowBc.getMonth() + 1 };
          const bcWindows = groupCustomers.map((gc) => ({
            customer: gc,
            window: isolirSchedule.broadcastServiceWindow({
              isolateDay: gc.isolate_day,
              fallbackDay: getSetting('isolir_day', 2),
              campaignYear: bcCampaign2.year,
              campaignMonth: bcCampaign2.month })
          }));
          const bcMasaLabels = [...new Set(bcWindows
            .map((x) => x.window && x.window.label).filter(Boolean))];
          // Grup beda tanggal isolir: semua masa disebut, tidak
          // dikosongkan (pesan wajib memuat masa layanan jelas).
          const bcMasa = bcMasaLabels.join('; ');
          const bcBatasLabels = [...new Set(bcWindows
            .map((x) => x.window && x.window.startLabel).filter(Boolean))];
          const bcBatas = bcBatasLabels.join('; ');
          const bcPeriodeDepan = bcWindows[0] && bcWindows[0].window
            ? bcWindows[0].window.periodLabel : '';
          const bcPaketAsli = [...new Set(groupCustomers
            .map((gc) => String(gc.package_name || '').trim())
            .filter(Boolean))].join(', ');
          const greeting = require('../utils/ticketGreeting');
          let formattedMsg = !hasUnpaid
            ? renderBroadcastPaidTemplate(activeTemplate, {
                nama: groupNames.join(', ') || c.name || 'Pelanggan',
                greetingName, paket: bcPaketAsli || c.package_name || '-',
                periode: bcPeriodeDepan || displayPeriode || '-',
                rincian: bcPeriodeDepan || displayPeriode || '-',
                company: getSetting('company_header', 'ISP'), link: loginLink
              })
            : (() => {
              // Audit38 integrasi: nilai fakta broadcast 28
              // (nama/rincian/paket) berisi {{...}}/{A|B}/$&
              // bukan placeholder; tandai + replacer fungsi.
              // parseSpintax di bawah memulihkannya persis.
              const fact = (v) => greeting.protectFactBraces(v ?? '');
              return activeTemplate
            .replace(/\{\{sapaan\}\}|\{sapaan\}/gi,
              () => fact(greeting.sapaanPelanggan(greetingName)))
            .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi,
              () => greeting.waktuSapaan())
            .replace(/{{nama}}/gi, () => fact(groupNames.join(', ') || c.name || 'Pelanggan'))
            .replace(/{{tagihan}}/gi, () => totalTagihan.toLocaleString('id-ID'))
            .replace(/{{qris_nominal}}/gi, () => finalTagihanStr)
            .replace(/{{qris_kode}}/gi, () => String(qrisUniqueCode || '').padStart(3, '0'))
            .replace(/{{qris_qr}}/gi, () => qrisImageBuffer ? 'Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.'
              : (groupCustomers.length > 1 && qrisPerCustomer.some((q) => q.imageBuffer))
                ? 'Gambar QRIS dikirim terpisah per nama pelanggan (satu gambar satu nama, nominal persis di caption-nya). Jangan membayar total gabungan.'
                : 'QRIS tersedia di portal pelanggan di bawah ini.')
            .replace(/{{rincian_detail}}/gi, () => fact(summary.isMultiple ? `📋 *Rincian Tunggakan:*\n${summary.breakdownText}` : ''))
            .replace(/{{rincian}}/gi, () => fact(displayPeriode || '-'))
            .replace(/{{periode}}/gi, () => fact(displayPeriode || '-'))
            .replace(/{{masa_layanan}}/gi, () => fact(bcMasa || '-'))
            .replace(/{{batas_isolir}}/gi, () => fact(bcBatas || '-'))
            .replace(/{{paket}}/gi, () => fact(bcPaketAsli || c.package_name || '-'))
            .replace(/{{link_portal}}/gi, () => loginLink)
            .replace(/{{link}}/gi, () => loginLink);
            })();

          if (hasUnpaid && groupCustomers.length > 1) {
            // Satu nomor banyak pelanggan: sapaan Kak (tanpa nama
            // pertama), rincian nama+periode+total+QR per pelanggan.
            const lines = qrisPerCustomer.map((q) => {
              const win = (bcWindows.find((x) =>
                Number(x.customer.id) === Number(q.customerId)) || {}).window;
              return `• *${q.name}* — ${q.periodText}: Rp ${q.total.toLocaleString('id-ID')}` +
              (win ? ` (masa layanan ${win.label}; batas sebelum tanggal isolir pukul 12.00 WIB (${win.startLabel}))` : '') +
              (q.amountUnique > 0 ? ` (bayar QRIS persis Rp ${q.amountUnique.toLocaleString('id-ID')}${q.imageBuffer ? ', gambar QR atas nama ini dikirim terpisah' : ''})` : ''); });
            formattedMsg += `\n\n📋 *Rincian per pelanggan (bayar terpisah per nama, jangan digabung):*\n${lines.join('\n')}` +
              (qrisPerCustomer.some((q) => q.imageBuffer)
                ? '\nScan hanya gambar QR yang caption-nya atas nama pelanggan yang dibayar.'
                : '\nGambar QR belum tersedia; bayar nominal persis per nama di atas lewat portal pelanggan.');
          }
          const { parseSpintax } = await import('./whatsappBot.mjs');
          formattedMsg = parseSpintax(formattedMsg);
          // Fakta wajib BC28 (paket asli/periode/masa/total/QRIS/
          // PDF OTP www.gobes.my.id) walau template tersimpan lama.
          formattedMsg = ensureBroadcast28Facts(formattedMsg, {
            paid: !hasUnpaid,
            paket: bcPaketAsli,
            periode: hasUnpaid ? (displayPeriode || bcPeriodeDepan)
              : bcPeriodeDepan,
            masaLayanan: bcMasa,
            batasIsolir: bcBatas,
            total: totalTagihan,
            qrisNominal: groupCustomers.length === 1 &&
              qrisPerCustomer[0] ? qrisPerCustomer[0].amountUnique : 0
          });

          // Add subtle variation untuk menghindari spam detection
          formattedMsg = addMessageVariation(formattedMsg, i);

          // Cek ulang segar penerima: definisi yang sama dipakai
          // sebelum claim DAN di dalam antrean waGuard tepat
          // sebelum kirim asli (runBroadcastSendGuarded di bawah,
          // pola WA isolir). Sudah bayar / centang Jangan-di-BC /
          // nomor/status/setting berubah selama pesan antre
          // membatalkan kiriman nagih ini: claim dilepas, log
          // failed_proven (tidak ditandai terkirim), campaign
          // tidak done (retryable) kecuali permanent-out pola
          // lama (tercentang/nonaktif/terhapus semua).
          const bcRecheck = () => {
            const freshCustomers = customerSvc.getAllCustomers();
            const freshMap = new Map(freshCustomers.map((x) => [Number(x.id), x]));
            const settingsOff = !bool43(getSetting('whatsapp_auto_billing_enabled', false), false) ||
              !bool43(getSetting('whatsapp_enabled', false), false) ||
              !bool43(getSetting('whatsapp_billing_to_customer_enabled', true), true);
            const money33r = require('./moneyAudit33Service');
            const freshDue = groupCustomers.map((gc) => money33r.broadcastSummaryForCustomer(
              freshMap.get(Number(gc.id)) || gc,
              billingSvc.getUnpaidInvoicesByCustomerId(gc.id) || [], bcCampaign));
            // Bukti tagihan bulan depan dicek ulang juga (data
            // berubah di tengah sesi/antrean: tagihan lunas
            // terhapus/paket dicabut) agar pesan lunas palsu
            // tidak lolos dari saringan awal sesi.
            const bcNextFresh = bcCampaign.month === 12
              ? { m: 1, y: bcCampaign.year + 1 }
              : { m: bcCampaign.month + 1, y: bcCampaign.year };
            const heldFresh = groupCustomers.some((gc) => {
              const freshGc = freshMap.get(Number(gc.id)) || gc;
              const nextInv = db.prepare(
                'SELECT status, amount FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1')
                .get(gc.id, bcNextFresh.m, bcNextFresh.y) || null;
              return Boolean(isolirSchedule.broadcastNextInvoiceHold({
                customer: freshGc, nextInvoice: nextInv,
                campaignYear: bcCampaign.year,
                campaignMonth: bcCampaign.month,
                fallbackDay: getSetting('isolir_day', 2) }));
            });
            return broadcastRecheckDecision({
              freshCustomers, groupCustomers, phone: c.phone,
              settingsOff, freshDue, dueByCustomer, heldFresh });
          };
          const handleBcCancelled = (decision) => {
            if (c._bcClaims35) {
              for (const cl of c._bcClaims35) {
                if (cl.claimed) { try {
                  require('./moneyAudit34Service').releaseBroadcastClaim(db, cl.key);
                } catch (_) {} }
              }
              c._bcClaims35 = null;
            }
            try { db.prepare("UPDATE broadcast_send_log SET status='failed_proven', updated_at=(NOW_LOCAL()) WHERE dedupe_key=? AND status='claimed'")
              .run('broadcast28:' + _bcKey + ':' + isolirSchedule.broadcastPhoneKey(c.phone)); } catch (_) {}
            logger.info('[CRON] BC28 penerima dibatalkan cek ulang (' +
              decision.action + '/' + decision.reason +
              '); pesan nagih tidak dikirim.');
            if (decision.action === 'permanent-out') {
              for (const gc of groupCustomers) _bcProgress.sentIds.add(Number(gc.id));
              _bcSaveProgress(false);
            } else if (decision.action === 'settings-off') {
              retryableFailed++; stopSession = true;
            } else {
              if (decision.reason === 'generate-next-invoice-held') {
                _bcProgress.lastBlockedReason = 'generate-next-invoice-held';
              }
              retryableFailed++;
            }
          };
          const preBcDecision = bcRecheck();
          if (preBcDecision.action !== 'send') {
            handleBcCancelled(preBcDecision);
            break;
          }
          // Audit35 F2: claim per penerima TEPAT sebelum kirim.
          if (!c._bcClaims35) {
            c._bcClaims35 = groupCustomers.map((gc) =>
              require('./moneyAudit34Service').claimBroadcastRecipient(db, {
                campaign: 'broadcast28:' + _bcKey, customerId: gc.id,
                phone: gc.phone || c.phone }));
            if (!c._bcClaims35.some((cl) => cl.claimed)) {
              for (const gc of groupCustomers) _bcProgress.sentIds.add(Number(gc.id));
              _bcSaveProgress(false);
              break; // semua sudah pernah claim: tidak kirim ulang
            }
          }
          const bcPeriod = _bcKey;
          const bcDedupeKey = 'broadcast28:' + bcPeriod + ':' +
            isolirSchedule.broadcastPhoneKey(c.phone);
          const sendOptions = { category: 'broadcast', dedupeKey: bcDedupeKey,
            recipientRole: 'customer', customerName: greetingName,
            customerContext: hasUnpaid ? 'billing' : 'broadcast_paid' };
          // QR per pelanggan (grup multi) dikirim TERPISAH per nama
          // SEBELUM pesan rincian utama, masing-masing claim
          // persisten + dedupeKey sendiri + kategori broadcast
          // (jeda anti-spam waGuard >=15 detik antar pesan tetap
          // berlaku). Gagal terbukti = status failed_proven dan
          // percobaan berikut hanya mengulang QR yang gagal itu;
          // QR yang sudah sent/claimed tidak dikirim ulang.
          // Gambar QR per nama jalan lewat gateway aktif apa pun
          // (Baileys/Fonnte file multipart/Meta upload media)
          // dengan caption nominal persis per nama.
          let bcCancelledDecision = null;
          if (hasUnpaid && groupCustomers.length > 1) {
            for (const q of qrisPerCustomer) {
              if (!q.imageBuffer || !(q.amountUnique > 0)) continue;
              const qKey = bcDedupeKey + ':qris:' + q.customerId;
              let qClaimed = true;
              try {
                require('./moneyAudit32Service').ensureMoneyAudit32Schema(db);
                const ins = db.prepare(`INSERT OR IGNORE INTO broadcast_send_log
                  (dedupe_key, period, phone, customer_ids, status) VALUES (?,?,?,?, 'claimed')`)
                  .run(qKey, bcPeriod, String(c.phone || ''),
                    JSON.stringify([q.customerId]));
                if (ins.changes !== 1) {
                  const prev = db.prepare('SELECT status FROM broadcast_send_log WHERE dedupe_key=?').get(qKey);
                  if (prev && prev.status === 'failed_proven') {
                    db.prepare("UPDATE broadcast_send_log SET status='claimed', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
                      .run(qKey);
                  } else {
                    qClaimed = false; // sudah sent/claimed: anti-dobel
                  }
                }
              } catch (_) {}
              if (!qClaimed) continue;
              const caption =
                `🧾 *QRIS Tagihan — ${q.name}*\n` +
                `📅 *Periode:* ${q.periodText}\n` +
                `💰 *Bayar persis:* Rp ${q.amountUnique.toLocaleString('id-ID')}\n` +
                `Scan gambar QR ini hanya untuk tagihan atas nama *${q.name}*. ` +
                `Pelanggan lain di nomor ini punya gambar QR dan nominal sendiri; jangan digabung.`;
              try {
                const qOk = await runBroadcastSendGuarded({
                  guardOpts: { to: c.phone, text: caption,
                    category: 'broadcast', dedupeKey: qKey,
                    recipientRole: 'customer' },
                  recheck: bcRecheck,
                  send: () => waSvc.sendWhatsAppMessage(c.phone, caption, {
                    category: 'broadcast', dedupeKey: qKey,
                    recipientRole: 'customer', customerName: q.name,
                    customerContext: 'billing', image: q.imageBuffer,
                    requireImage: true }) });
                if (qOk && qOk.bcCancelled) {
                  try { db.prepare("UPDATE broadcast_send_log SET status='failed_proven', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
                    .run(qKey); } catch (_) {}
                  bcCancelledDecision = qOk.bcCancelled;
                  break;
                }
                if (!qOk || qOk.sent !== true || qOk.imageSent !== true) throw new Error('Gagal kirim gambar QR per pelanggan');
                try { db.prepare("UPDATE broadcast_send_log SET status='sent', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
                  .run(qKey); } catch (_) {}
              } catch (qErr) {
                const outcome36 = require('./moneyAudit35Service')
                  .broadcastQrOutcome(qErr);
                if (outcome36.action === 'continue-main') {
                  // Audit36 #12: QR uncertain mungkin sudah sampai;
                  // QR tidak diulang, pesan utama (isi beda) tetap
                  // menyusul agar pelanggan tidak kehilangan rincian.
                  try { db.prepare("UPDATE broadcast_send_log SET status='uncertain', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
                    .run(qKey); } catch (_) {}
                  logger.warn('[CRON] QR per pelanggan uncertain; QR tidak diulang, pesan utama tetap dikirim.');
                  continue;
                }
                // Held/gagal terbukti: QR belum terkirim, boleh ulang.
                try { db.prepare("UPDATE broadcast_send_log SET status='failed_proven', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
                  .run(qKey); } catch (_) {}
                throw qErr;
              }
            }
          }
          if (bcCancelledDecision) {
            handleBcCancelled(bcCancelledDecision);
            break;
          }
          // Claim persisten SEBELUM kirim: crash sesudah kirim
          // tidak mengulang; claim lama = sudah/uncertain.
          try {
            const core32 = require('./moneyAudit32Service');
            core32.ensureMoneyAudit32Schema(db);
            const claimRes = db.prepare(`INSERT OR IGNORE INTO broadcast_send_log
              (dedupe_key, period, phone, customer_ids, status) VALUES (?,?,?,?, 'claimed')`)
              .run(bcDedupeKey, bcPeriod, String(c.phone || ''),
                JSON.stringify(c._groupIds || [c.id]));
            if (claimRes.changes !== 1) {
              const prev = db.prepare('SELECT status FROM broadcast_send_log WHERE dedupe_key=?').get(bcDedupeKey);
              if (prev && prev.status === 'failed_proven') {
                db.prepare("UPDATE broadcast_send_log SET status='claimed', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
                  .run(bcDedupeKey);
              } else {
                sent++; batchCount++;
                for (const id of (c._groupIds || [c.id])) _bcProgress.sentIds.add(id);
                _bcSaveProgress(false);
                break;
              }
            }
          } catch (_) {}
          if (qrisImageBuffer) {
            sendOptions.image = qrisImageBuffer;
            // BC bertunggakan wajib gambar QRIS di gateway aktif
            // apa pun; fallback teks tanpa QR tidak ditandai
            // terkirim (gagal terbukti aman dicoba lagi).
            sendOptions.requireImage = true;
          }

          // Kirim utama lewat antrean waGuard dengan cek ulang di
          // dalam antrean tepat sebelum kirim asli: bayar saat
          // antre membatalkan pesan nagih (handleBcCancelled:
          // claim dilepas, tidak ditandai terkirim, campaign
          // tidak done). Ditahan penjaga = WA_GUARD_HELD seperti
          // jalur lama; false biasa = gagal kirim.
          const ok = await runBroadcastSendGuarded({
            guardOpts: { to: c.phone, text: formattedMsg,
              category: 'broadcast', dedupeKey: bcDedupeKey,
              recipientRole: 'customer' },
            recheck: bcRecheck,
            send: () => waSvc.sendWhatsAppMessage(c.phone, formattedMsg, sendOptions) });
          if (ok && ok.bcCancelled) {
            handleBcCancelled(ok.bcCancelled);
            break;
          }
          if (ok && ok.sent === true && qrisImageBuffer &&
              ok.imageSent !== true) {
            throw new Error('Gambar QRIS BC tidak terkirim lewat gateway aktif; penerima tidak ditandai terkirim');
          }
          if (ok && ok.sent === true) {
            try { db.prepare("UPDATE broadcast_send_log SET status='sent', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
              .run(bcDedupeKey); } catch (_) {}
            sent++;
            targetCount++;
            batchCount++;
            for (const id of (targetIdsByCustomerId.get(Number(c.id)) || [Number(c.id)])) {
              _bcProgress.sentIds.add(id);
              delete _bcProgress.attempts[id];
            }
            // Simpan progres tiap terkirim: crash/gagal sebagian
            // dikejar besok tanpa dobel ke yang sudah menerima.
            _bcSaveProgress(false);
          } else {
            throw new Error('Gagal kirim pesan');
          }

          // Batch Processing: Pause setelah N pesan
          if (batchCount >= batchSize && i < targetCustomers.length - 1) {
            logger.info(`[CRON] Selesai batch ${Math.floor(i / batchSize) + 1} (${batchSize} pesan). Pause ${Math.floor(batchPauseMs / 1000)} detik...`);
            await new Promise(r => setTimeout(r, batchPauseMs));
            batchCount = 0;
          }

          break; // Sukses, keluar dari retry loop
        } catch (e) {
          attemptCount++;
          const errorMsg = e.message || e.toString();

          if (e && e.code === 'BC_QRIS_NOT_READY') {
            retryableFailed++; failed++;
            _bcProgress.lastBlockedReason = 'qris-not-ready';
            _bcSaveProgress(false);
            logger.error('[CRON] BC ditahan QRIS belum siap: ' + e.message);
            break;
          }
          const failureKind = isolirSchedule.classifyBroadcastFailure(errorMsg);
          const failureIds = (c._groupCustomers && c._groupCustomers.length
            ? c._groupCustomers : [c]).map((gc) => Number(gc.id));
          if (failureKind === 'uncertain') {
            // Error tak pasti: jangan retry (bisa dobel), claim
            // tetap; sesi berikutnya claim itu menandai terkirim.
            // Menahan done sesi ini (retryable), bukan terminal.
            logger.warn(`[CRON] Broadcast uncertain, tidak di-retry: ${errorMsg}`);
            retryableFailed += isolirSchedule.recordBroadcastFailure(
              _bcProgress, failureIds, 'uncertain').retryableDelta;
            failed++;
            _bcSaveProgress(false);
            break;
          }
          // Audit35 F2: held/gagal terbukti belum terkirim -> lepas
          // claim penerima ini; penerima belum dicoba tidak punya
          // claim, catch-up berikutnya mengklaim ulang secara sah.
          if (c._bcClaims35) {
            for (const cl of c._bcClaims35) {
              if (cl.claimed) { try {
                require('./moneyAudit34Service').releaseBroadcastClaim(db, cl.key);
              } catch (_) {} }
            }
            c._bcClaims35 = null;
          }
          try { db.prepare("UPDATE broadcast_send_log SET status='failed_proven', updated_at=(NOW_LOCAL()) WHERE dedupe_key=?")
            .run('broadcast28:' + _bcKey + ':' + isolirSchedule.broadcastPhoneKey(c.phone)); } catch (_) {}
          if (failureKind === 'guard-held') {
            // Ditahan anti-spam (pause/jam tenang/batas/pemutus arus):
            // berhenti total, pelanggan ini + sisa tidak ditandai
            // terkirim dan dikejar jadwal catch-up berikutnya.
            logger.warn(`[CRON] Broadcast berhenti: ${errorMsg}`);
            guardHeld = true;
            failed++;
            break;
          }
          if (failureKind === 'systemic') {
            // Banned/blocked/400/404 = masalah pengirim/sistem:
            // hentikan sesi, penerima TIDAK ditandai terminal.
            logger.error(`[CRON] Broadcast berhenti karena error sistemik: ${moneyPolicy.redactSensitiveText(errorMsg)}`);
            retryableFailed += isolirSchedule.recordBroadcastFailure(
              _bcProgress, failureIds, 'systemic').retryableDelta;
            failed++;
            stopSession = true;
            _bcSaveProgress(false);
            _bcNotify('systemic-stop', '⛔ Broadcast tagihan tanggal 28 berhenti (error sistemik)',
              `Pengiriman dihentikan sesi ini karena error sistemik WhatsApp (${moneyPolicy.redactSensitiveText(errorMsg)}). Penerima yang gagal tidak ditandai permanen; sisa dikejar jadwal berikutnya dalam jendela ${isolirSchedule.BROADCAST_CATCHUP_MAX_AGE_DAYS} hari. Terkirim sesi ini ${sent} nomor.`,
              'warning');
            break;
          }
          if (failureKind === 'permanent') {
            // Nomor invalid/tidak terdaftar: terminal per penerima
            // (persisten), tidak menahan campaign selesai, tetap
            // dilaporkan ke admin di ringkasan akhir.
            const rec = isolirSchedule.recordBroadcastFailure(
              _bcProgress, failureIds, 'permanent', {
                sessionTerminalIds, sessionTerminalGroups,
                targetTotal: targetCustomers.length });
            failed++;
            if (rec.action === 'threshold-rollback') {
              // Terlalu banyak "permanen" dalam satu sesi (>10 atau
              // >20% target): pola gangguan sistem, bukan nomor
              // invalid massal. Batalkan terminal sesi ini,
              // hentikan sesi, beri tahu admin.
              terminalFailedSession = 0;
              sessionTerminalIds.length = 0;
              sessionTerminalGroups = 0;
              retryableFailed += rec.retryableDelta;
              stopSession = true;
              _bcSaveProgress(false);
              logger.error('[CRON] Broadcast berhenti: gagal permanen melewati ambang sistemik sesi ini, penanda terminal sesi dibatalkan.');
              _bcNotify('systemic-threshold', '⛔ Broadcast tagihan tanggal 28 berhenti (ambang sistemik)',
                `Gagal permanen dalam satu sesi melewati ambang sistemik (>10 atau >20% dari ${targetCustomers.length} nomor target), jadi penanda terminal sesi ini dibatalkan dan pengiriman dihentikan agar tidak menandai massal penerima secara keliru. Sisa dikejar jadwal berikutnya dalam jendela ${isolirSchedule.BROADCAST_CATCHUP_MAX_AGE_DAYS} hari sesudah WhatsApp dipastikan sehat.`,
                'warning');
              break;
            }
            sessionTerminalIds.push(...failureIds);
            sessionTerminalGroups++;
            terminalFailedSession += rec.terminalAdded.length;
            logger.warn(`[CRON] SKIP terminal: nomor tidak bisa dikirimi ${moneyPolicy.maskPhoneNormalized(c.phone)} - ${moneyPolicy.redactSensitiveText(errorMsg)}`);
            _bcSaveProgress(false);
            break; // penerima berikutnya
          }

          // Error sementara: retry dalam sesi; gagal final sesi
          // ini menaikkan attempts persisten (3 sesi -> gave-up).
          logger.error(`[CRON] Gagal kirim ke ${moneyPolicy.maskPhoneNormalized(c.phone)} (attempt ${attemptCount}/${maxAttempts}): ${moneyPolicy.redactSensitiveText(errorMsg)}`);

          if (attemptCount >= maxAttempts) {
            logger.warn(`[CRON] Max attempts tercapai untuk ${moneyPolicy.maskPhoneNormalized(c.phone)}`);
            const rec = isolirSchedule.recordBroadcastFailure(
              _bcProgress, failureIds, 'retryable');
            retryableFailed += rec.retryableDelta;
            terminalFailedSession += rec.terminalAdded.length;
            failed++;
            _bcSaveProgress(false);
          } else {
            // Exponential backoff untuk retry
            const backoffDelay = getBackoffDelay(attemptCount);
            logger.info(`[CRON] Retry ke ${moneyPolicy.maskPhoneNormalized(c.phone)} dalam ${Math.floor(backoffDelay / 1000)} detik...`);
            await new Promise(r => setTimeout(r, backoffDelay));
          }
        }
      }
    }

    // Selesai hanya bila tidak ditahan waGuard, tidak ada gagal
    // yang masih bisa dikejar, dan tidak ada pelanggan yang baru
    // jadi eligible di tengah sesi (baru terisolir/baru aktif)
    // yang belum terkirim; gagal permanen/gave-up terminal tidak
    // menahan, tetapi wajib terlihat admin.
    const newEligiblePending = remainingNewEligibleBc();
    if (newEligiblePending.length) {
      retryableFailed += newEligiblePending.length;
      _bcProgress.lastBlockedReason = 'new-eligible-pending';
      logger.warn(`[CRON] BC28: ${newEligiblePending.length} pelanggan baru eligible belum terkirim; campaign tidak ditandai selesai.`);
    }
    if (heldBcGroups.length) {
      // Grup tertahan generate belum terkirim: campaign tidak
      // boleh selesai tanpanya (alert admin sudah dikirim).
      retryableFailed += heldBcGroups.length;
      if (!newEligiblePending.length) {
        _bcProgress.lastBlockedReason = 'generate-next-invoice-held';
      }
      logger.warn(`[CRON] BC28: ${heldBcGroups.length} nomor tertahan generate tagihan bulan depan; campaign tidak ditandai selesai.`);
    }
    const bcDone = !guardHeld && retryableFailed === 0;
    _bcProgress.lastAttemptAt = new Date().toISOString();
    if (bcDone) _bcProgress.lastBlockedReason = null;
    _bcSaveProgress(bcDone);
    logger.info(`[CRON] Pengingat tagihan otomatis selesai: target=${targetCount}, terkirim=${sent}, gagal=${failed}, retryable=${retryableFailed}, terminal=${_bcProgress.terminalFailedIds.size}, done=${bcDone}`);
    _bcNotify(bcDone ? 'done' : 'partial',
      bcDone ? '✅ Broadcast tagihan tanggal 28 selesai' : '⚠️ Broadcast tagihan tanggal 28 belum tuntas',
      `Target sesi ini ${targetCustomers.length} nomor, terkirim ${sent}, gagal/ditahan ${failed}` +
      (heldBcCustomers.length ? `, tertahan tagihan bulan depan belum terbit ${heldBcCustomers.length} pelanggan` : '') +
      (terminalFailedSession ? `, gagal permanen sesi ini ${terminalFailedSession} pelanggan` : '') +
      `, sisa dikejar ${bcDone ? 0 : Math.max(0, targetCustomers.length - sent - sessionTerminalGroups) + newEligiblePending.length + heldBcGroups.length} nomor. Total tercatat menerima ${_bcProgress.sentIds.size} pelanggan.` +
      (_bcProgress.terminalFailedIds.size
        ? ` Gagal permanen total (tidak dikejar lagi): ${_bcProgress.terminalFailedIds.size} pelanggan (ID ${[..._bcProgress.terminalFailedIds].join(', ')}); periksa nomor WA mereka.`
        : '') +
      ` Jeda antar pesan minimal 15 detik.`,
      bcDone && !_bcProgress.terminalFailedIds.size ? 'info' : 'warning');
  };
  const runBroadcastOnce = async () => {
    if (bcRunning) {
      logger.warn('[CRON] Broadcast tagihan sesi sebelumnya masih berjalan; pemanggilan ini dilewati agar tidak tumpang tindih.');
      return;
    }
    bcRunning = true;
    try { await runBroadcast28(); }
    catch (e) { logger.error(`[CRON] Broadcast tagihan gagal: ${e?.message || e}`); }
    finally { bcRunning = false; }
  };
  scheduleJob('0 9 * * *', runBroadcastOnce);
  // Tick susulan startup dalam jendela BC; gerbang 09.00 WIB +
  // tanggal/baseline mencegah BC sebelum waktunya.
  setTimeout(runBroadcastOnce, 120000);
  scheduleJob('5 * * * *', () => {
    const h = getWibNow().getHours();
    if (h >= 9 && h < 21) runBroadcastOnce();
  });

  // 4. Jam Kalong (Night Speed) Start - Jam 00:00
  scheduleJob('0 0 * * *', async () => {
    logger.info('[CRON] Memulai Jam Kalong (Night Speed) - Ganti Profile...');
    try {
      let count = 0;
      const BATCH_SIZE = 100;
      let offset = 0;

      while (true) {
        const batch = db.prepare(
          `SELECT c.id, c.name, c.pppoe_username, c.router_id, c.package_id,
                  p.use_night_speed, p.night_profile_name
           FROM customers c
           JOIN packages p ON c.package_id = p.id
           WHERE c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
             AND ${ACTIVE_CUSTOMER_SQL}
             AND p.use_night_speed = 1 AND p.night_profile_name IS NOT NULL AND p.night_profile_name != ''
           LIMIT ? OFFSET ?`
        ).all(BATCH_SIZE, offset);

        if (batch.length === 0) break;

        for (const c of batch) {
          try {
            logger.info(`[CRON] Switching ${c.name} to Night Profile: ${c.night_profile_name}`);
            if (await applyCronPppoeProfileIfActive(c, c.night_profile_name, 'Jam Kalong')) count++;
          } catch (err) {
            logger.error(`[CRON] Gagal switch Jam Kalong untuk ${c.name}: ${err.message}`);
          }
        }

        offset += BATCH_SIZE;
        if (batch.length === BATCH_SIZE) await new Promise(r => setTimeout(r, 200));
      }
      logger.info(`[CRON] Jam Kalong aktif untuk ${count} pelanggan.`);
    } catch (e) {
      logger.error(`[CRON] Error Jam Kalong Start: ${e.message}`);
    }
  });

  // 5. Jam Kalong (Night Speed) End - Jam 06:00
  scheduleJob('0 6 * * *', async () => {
    logger.info('[CRON] Mengakhiri Jam Kalong (Night Speed) - Kembali ke Profile Normal...');
    try {
      let count = 0;
      const BATCH_SIZE = 100;
      let offset = 0;

      while (true) {
        const batch = db.prepare(
          `SELECT c.id, c.name, c.pppoe_username, c.router_id, c.package_id,
                  p.use_night_speed, p.name AS normal_profile
           FROM customers c
           JOIN packages p ON c.package_id = p.id
           WHERE c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
             AND ${ACTIVE_CUSTOMER_SQL}
             AND p.use_night_speed = 1
           LIMIT ? OFFSET ?`
        ).all(BATCH_SIZE, offset);

        if (batch.length === 0) break;

        for (const c of batch) {
          try {
            logger.info(`[CRON] Restoring ${c.name} to Normal Profile: ${c.normal_profile}`);
            if (await applyCronPppoeProfileIfActive(c, c.normal_profile, 'Jam Kalong selesai')) count++;
          } catch (err) {
            logger.error(`[CRON] Gagal restore profil normal untuk ${c.name}: ${err.message}`);
          }
        }

        offset += BATCH_SIZE;
        if (batch.length === BATCH_SIZE) await new Promise(r => setTimeout(r, 200));
      }
      logger.info(`[CRON] Profil normal dikembalikan untuk ${count} pelanggan.`);
    } catch (e) {
      logger.error(`[CRON] Error Jam Kalong End: ${e.message}`);
    }
  });

  // 6. Track Usage Pelanggan (Data Traffic) - Setiap 10 Menit
  scheduleJob('*/10 * * * *', async () => {
    const enabled = boolSetting44(getSetting('usage_tracking_enabled', true), true);
    if (!enabled) return;

    try {
      const routers = mikrotikService.getAllRouters();
      // Hanya load pelanggan yang punya pppoe_username (lebih efisien)
      const customers = db.prepare(
        `SELECT c.id, c.pppoe_username FROM customers c
         WHERE c.pppoe_username IS NOT NULL AND c.pppoe_username != '' AND LOWER(TRIM(COALESCE(c.status,''))) = 'active'`
      ).all();
      const customerMap = new Map();
      customers.forEach(c => customerMap.set(c.pppoe_username, c));

      for (const r of routers) {
        try {
          const actives = await mikrotikService.getPppoeActive(r.id);
          for (const s of actives) {
            const username = s.name;
            const cust = customerMap.get(username);
            if (!cust) continue;

            const totalIn = parseInt(s['bytes-in']) || 0;
            const totalOut = parseInt(s['bytes-out']) || 0;

            const now = new Date();
            const currentUsage = usageSvc.getUsage(cust.id, now.getMonth()+1, now.getFullYear());

            let deltaIn = 0;
            let deltaOut = 0;

            if (currentUsage) {
              if (totalIn < currentUsage.last_total_bytes_in || totalOut < currentUsage.last_total_bytes_out) {
                deltaIn = totalIn;
                deltaOut = totalOut;
              } else {
                deltaIn = totalIn - currentUsage.last_total_bytes_in;
                deltaOut = totalOut - currentUsage.last_total_bytes_out;
              }
            } else {
              deltaIn = totalIn;
              deltaOut = totalOut;
            }

            if (deltaIn > 0 || deltaOut > 0) {
              usageSvc.updateUsage(cust.id, deltaIn, deltaOut, totalIn, totalOut);
            }
          }
        } catch (err) {
          logger.error(`[CRON] Gagal track usage di router ${r.name}: ${err.message}`);
        }
      }
    } catch (e) {
      logger.error(`[CRON] Error Usage Tracking: ${e.message}`);
    }
  });

  // 7. FUP (Fair Usage Policy) Check - Setiap Jam
  scheduleJob('0 * * * *', async () => {
    logger.info('[CRON] Mengecek FUP Pelanggan...');
    try {
      const now = new Date();
      const month = now.getMonth() + 1;
      const year = now.getFullYear();
      const BATCH_SIZE = 100;
      let offset = 0;
      let fupCount = 0;

      while (true) {
        // Hanya ambil pelanggan yang paketnya punya FUP aktif
        const batch = db.prepare(
          `SELECT c.id, c.name, c.pppoe_username, c.router_id,
                  p.fup_limit_gb, p.fup_profile_name
           FROM customers c
           JOIN packages p ON c.package_id = p.id
           WHERE c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
             AND ${ACTIVE_CUSTOMER_SQL}
             AND p.use_fup = 1 AND p.fup_limit_gb > 0
             AND p.fup_profile_name IS NOT NULL AND p.fup_profile_name != ''
           LIMIT ? OFFSET ?`
        ).all(BATCH_SIZE, offset);

        if (batch.length === 0) break;

        for (const c of batch) {
          const usage = usageSvc.getUsage(c.id, month, year);
          if (!usage) continue;

          const totalGB = (usage.bytes_in + usage.bytes_out) / (1024 * 1024 * 1024);
          if (totalGB >= c.fup_limit_gb) {
            logger.warn(`[CRON] FUP: ${c.name} (${totalGB.toFixed(2)} GB / ${c.fup_limit_gb} GB). Turunkan kecepatan...`);
            try {
              if (await applyCronPppoeProfileIfActive(c, c.fup_profile_name, 'FUP')) fupCount++;
            } catch (err) {
              logger.error(`[CRON] Gagal apply FUP untuk ${c.name}: ${err.message}`);
            }
          }
        }

        offset += BATCH_SIZE;
        if (batch.length === BATCH_SIZE) await new Promise(r => setTimeout(r, 200));
      }
      logger.info(`[CRON] FUP check selesai. ${fupCount} pelanggan di-throttle.`);
    } catch (e) {
      logger.error(`[CRON] Error FUP Check: ${e.message}`);
    }
  });

  // 8. Auto-Refresh ACS Devices & Sync IPs - Setiap 5 Menit
  scheduleJob('*/5 * * * *', async () => {
    const enabled = boolSetting44(getSetting('use_builtin_acs', false), false);
    if (!enabled) return;

    logger.info('[CRON] Menjalankan sinkronisasi dan auto-refresh ACS Devices...');
    try {
      const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap();
      const acsDevices = db.prepare('SELECT id, ip_address, connection_request_url, params, last_inform FROM acs_devices').all();

      const acsServerService = require('./acsServerService');
      let triggeredCount = 0;
      let ipUpdatedCount = 0;

      for (const dev of acsDevices) {
        let params = {};
        try { params = JSON.parse(dev.params || '{}'); } catch (_) {}

        // Extract PPPoE user
        let pppoeUser = '';
        const pppoeUserKeys = [
          'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
          'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1.Username',
          'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.3.WANPPPConnection.1.Username',
          'Device.PPP.Interface.1.Username',
          'VirtualParameters.pppoeUsername',
          'VirtualParameters.pppUsername'
        ];
        for (const key of pppoeUserKeys) {
          if (params[key] && params[key] !== '-') {
            pppoeUser = params[key];
            break;
          }
        }
        
        if (!pppoeUser) {
          for (const key of Object.keys(params)) {
            if (key.toLowerCase().includes('wanpppconnection') && key.toLowerCase().endsWith('.username') && params[key]) {
              pppoeUser = params[key];
              break;
            }
          }
        }

        if (!pppoeUser || pppoeUser === '-') continue;

        const activeSession = activeSessionsMap.get(pppoeUser.toLowerCase());
        if (activeSession) {
          const currentIp = activeSession.ip;
          
          if (currentIp && currentIp !== dev.ip_address) {
            logger.info(`[ACS-Sync] IP address changed for device ${dev.id} (${pppoeUser}): ${dev.ip_address} -> ${currentIp}`);
            
            let newCrUrl = dev.connection_request_url || '';
            if (newCrUrl) {
              try {
                if (newCrUrl.startsWith('http')) {
                  const urlObj = new URL(newCrUrl);
                  urlObj.hostname = currentIp;
                  newCrUrl = urlObj.toString();
                } else {
                  newCrUrl = newCrUrl.replace(/(https?:\/\/)([^:/]+)(.*)/, `$1${currentIp}$3`);
                }
              } catch (e) {
                newCrUrl = newCrUrl.replace(/(https?:\/\/)([^:/]+)(.*)/, `$1${currentIp}$3`);
              }
            } else {
              newCrUrl = `http://${currentIp}:58000/`;
            }

            const now = new Date().toISOString();
            db.prepare('UPDATE acs_devices SET ip_address = ?, connection_request_url = ?, updated_at = ? WHERE id = ?')
              .run(currentIp, newCrUrl, now, dev.id);
            
            ipUpdatedCount++;
            
            dev.ip_address = currentIp;
            dev.connection_request_url = newCrUrl;
          }

          const lastInformTime = dev.last_inform ? new Date(dev.last_inform).getTime() : 0;
          const isStale = (Date.now() - lastInformTime) > 15 * 60 * 1000;

          if (isStale) {
            logger.info(`[ACS-Sync] Device ${dev.id} (${pppoeUser}) is active on MikroTik but offline/stale in ACS. Triggering connection request to refresh data.`);
            acsServerService.triggerConnectionRequest(dev.id).catch(err => {
              logger.warn(`[ACS-Sync] Failed to trigger connection request for ${dev.id}: ${err.message}`);
            });
            triggeredCount++;
          }
        }
      }

      logger.info(`[CRON] Selesai sinkronisasi ACS. IP diperbarui: ${ipUpdatedCount}, Connection requests dipicu: ${triggeredCount}`);
    } catch (e) {
      logger.error(`[CRON] Error Auto-Refresh ACS: ${e.message}`);
    }
  });

  // 9. Autonomous AI Self-Healing & Network Watchdog (Setiap 30 Menit)
  scheduleJob('*/30 * * * *', async () => {
    const isEnabled = boolSetting44(getSetting('ai_self_healing_enabled', true), true);
    if (!isEnabled) return;

    try {
      const selfHealingSvc = require('./selfHealingService');
      const res = await selfHealingSvc.autoRepair('AI Autonomous Watchdog');
      if (res.stats.anomaliesRepaired > 0) {
        logger.info(`[CRON-AI-HEAL] Berhasil memperbaiki ${res.stats.anomaliesRepaired} anomali secara otomatis: ${res.repairs.join('; ')}`);
      }
    } catch (e) {
      logger.error(`[CRON-AI-HEAL] Error: ${e.message}`);
    }
  });

  // 10. AI Security Watchdog - Deteksi Brute Force MikroTik (Setiap 2 Menit)
  scheduleJob('*/2 * * * *', async () => {
    try {
      const securityWatchdog = require('./securityWatchdogService');
      await securityWatchdog.scanMikrotikLoginFailures();
    } catch (e) {
      logger.error(`[CRON-SECURITY-WATCHDOG] Error: ${e.message}`);
    }
  });

  // 11. Smart Outage Watchdog - Deteksi Pemadaman Massal / Kabel Putus (Setiap 3 Menit)
  scheduleJob('*/3 * * * *', async () => {
    try {
      const outageWatchdog = require('./outageWatchdogService');
      await outageWatchdog.scanNetworkOutages();
    } catch (e) {
      logger.error(`[CRON-OUTAGE-WATCHDOG] Error: ${e.message}`);
    }
  });

  // 12. Briefing: pagi 07.30 semua, sore admin/teknisi 17.00, seller 20.00
  // Audit34 slot17: cron kirim slot eksplisit pagi/sore + tanggal
  // WIB ke briefing service (kelompok teknisi menyesuaikan service);
  // report jam 17.00 ditahan bila briefing sore dibuat (metrik sekali).
  // Audit36 #4: report 17.00 menunggu HASIL briefing sore,
  // bukan ditahan hanya karena briefing aktif. Briefing gagal/
  // sebagian = report mengisi peran yang belum dapat (coalesce
  // per peran di hourlyReportService berdasar popup terbukti).
  let briefingSoreState36 = { date: '', status: 'idle' };
  [['30 7 * * *', 'pagi', null], ['0 17 * * *', 'sore', { excludeRoles: ['seller'] }], ['0 20 * * *', 'sore', { onlyRoles: ['seller'] }]].forEach(([expr, slot, roleOpts]) => scheduleJob(expr, async () => {
    const wibDate = getWibDateString(new Date());
    if (slot === 'sore' && roleOpts && roleOpts.excludeRoles) {
      briefingSoreState36 = { date: wibDate, status: 'running' };
    }
    try {
      const isEnabled = boolSetting44(getSetting('morning_briefing_enabled', true), true);
      if (isEnabled) {
        const morningBriefing = require('./morningBriefingService');
        await morningBriefing.sendMorningBriefing(
          { slot, slotName: slot, dateWib: wibDate, ...(roleOpts || {}) });
      }
    } catch (e) {
      logger.error(`[CRON-MORNING-BRIEFING] Error: ${e.message}`);
    } finally {
      if (slot === 'sore' && roleOpts && roleOpts.excludeRoles) {
        briefingSoreState36 = { date: wibDate, status: 'done' };
      }
    }
  }));
  // Retry antrean briefing held/failed berkala (pause/batas pulih
  // -> briefing tidak hilang; uncertain tidak diulang service).
  scheduleJob('*/15 * * * *', async () => {
    try {
      await require('./morningBriefingService').retryPendingBriefings();
    } catch (e) {
      logger.error(`[CRON-BRIEFING-RETRY] Error: ${e.message}`);
    }
  });


  // 12a. Report tiap 1 jam popup+suara aplikasi admin+teknisi
  // (Imam): slot 07.00-20.00 bunyi, 21.00-06.00 senyap riwayat.
  scheduleJob('0 * * * *', async () => {
    try {
      // Audit33: saklar report 1 jam TERPISAH dari briefing pagi
      // (hourly_report_enabled, default aktif; label UI kelompok tampilan).
      const isEnabled = boolSetting44(getSetting('hourly_report_enabled', true), true);
      if (!isEnabled) return;
      const nowTz36 = getCurrentDateInTimezone();
      const briefingEnabled36 = boolSetting44(getSetting('morning_briefing_enabled', true), true);
      if (nowTz36.getHours() === 17 && briefingEnabled36) {
        // Tunggu briefing sore menit yang sama selesai (maks
        // 3 menit) agar coalesce per peran berdasar hasil
        // nyata; timeout tetap jalan, dedupe popup per peran
        // mencegah dobel bagi yang sudah dapat briefing.
        const today36 = getWibDateString(new Date());
        const waitStart36 = Date.now();
        const deadline36 = waitStart36 + 3 * 60 * 1000;
        while (Date.now() < deadline36 &&
            !(briefingSoreState36.date === today36 &&
              briefingSoreState36.status === 'done')) {
          // Audit36 integrasi: briefing idle sesudah tenggang
          // 15 detik = cron briefing terlewat (restart); report
          // jalan sekarang, tidak tertahan 3 menit sia-sia.
          // Briefing running tetap ditunggu maks 3 menit.
          if (briefingSoreState36.status !== 'running' &&
              Date.now() - waitStart36 > 15000) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      await require('./hourlyReportService').sendHourlyReport();
    } catch (e) {
      logger.error(`[CRON-HOURLY-REPORT] Error: ${e.message}`);
    }
  });

  // 12b. Laporan harian teknisi otomatis ke admin (Telegram + notif APK
  // admin). Dicek tiap menit agar jamnya bisa diatur di Pengaturan dan
  // server yang sempat mati tetap mengejar rekap hari yang sama; dedupe
  // per tanggal di service memastikan tidak terkirim dobel.
  scheduleJob('* * * * *', () => {
    try {
      const techDailyAdminReport = require('./techDailyAdminReportService');
      techDailyAdminReport.maybeSendDailyAdminReport();
    } catch (e) {
      logger.error(`[CRON-TECH-DAILY-REPORT] Error: ${e.message}`);
    }
  });

  // Ucapan ulang tahun pelanggan via WA 07.00 WIB (keputusan
  // Imam: sopan, anti-dobel per pelanggan per tahun, tanpa promo;
  // lewat waGuard kategori notification, jam tenang tidak kena
  // karena 07.00 di luar 21.00-06.00).
  scheduleJob('0 7 * * *', async () => {
    try {
      const r = await runBirthdayGreetings();
      if (r.candidates || r.sent || r.failed || r.held || r.uncertain) {
        logger.info('[CRON-BIRTHDAY] ' + r.today + ': kandidat=' +
          r.candidates + ' terkirim=' + r.sent + ' dobel-dilewati=' +
          r.skippedDuplicate + ' ditahan=' + r.held +
          ' tidak-pasti=' + r.uncertain + ' gagal=' + r.failed);
      }
    } catch (e) { logger.error('[CRON-BIRTHDAY] ' + e.message); }
  });

  // 13. Daily Database Maintenance & Pruning (Setiap Hari Pukul 03:30 WIB)
  scheduleJob('30 3 * * *', () => {
    try {
      logger.info('[CRON-DB-MAINTENANCE] Menjalankan pembersihan database harian...');
      // 0. Task bawaan basi kedaluwarsa; bawaan mati dibatalkan,
      // agar tidak terkirim belakangan (audit putaran 21).
      try {
        const acsSvc = require('./acsServerService');
        if (acsSvc.isBuiltinAcsEnabled()) acsSvc.expireStaleBuiltinTasks();
        else acsSvc.cancelPendingBuiltinTasks();
      } catch (_) {}
      // 1. Bersihkan tasks TR-069 yang sudah selesai/gagal/
      // kedaluwarsa/dibatalkan lebih dari 7 hari
      const deletedTasks = db.prepare("DELETE FROM acs_tasks WHERE status IN ('completed', 'failed', 'expired', 'cancelled') AND created_at < datetime('now', '-7 days')").run();
      // 2. Bersihkan session TR-069 yang sudah kadaluarsa lebih dari 7 hari
      let deletedSessions = { changes: 0 };
      try {
        deletedSessions = db.prepare("DELETE FROM acs_sessions WHERE updated_at < datetime('now', '-7 days')").run();
      } catch (_) {}
      // 3. Truncate SQLite WAL file agar tidak membengkak di disk
      db.pragma('wal_checkpoint(TRUNCATE)');
      logger.info(`[CRON-DB-MAINTENANCE] Pembersihan selesai: ${deletedTasks.changes || 0} acs_tasks dihapus, ${deletedSessions.changes || 0} acs_sessions dihapus. WAL truncated.`);
    } catch (e) {
      logger.error(`[CRON-DB-MAINTENANCE] Error: ${e.message}`);
    }
  });

  logger.info('[CRON] Semua tugas penjadwalan telah aktif.');
}

module.exports = { startCronJobs, ensureBroadcastBaseline,
  broadcastRecheckDecision, runBroadcastSendGuarded,
  runBirthdayGreetings, applyCronPppoeProfileIfActive,
  ACTIVE_CUSTOMER_SQL };
