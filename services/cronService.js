/**
 * Service: Penjadwalan Tugas Otomatis (Cron)
 */
const cron = require('node-cron');
const billingSvc = require('./billingService');
const { logger } = require('../config/logger');

const customerSvc = require('./customerService');
const mikrotikService = require('./mikrotikService');
const usageSvc = require('./usageService');
const { getSetting, getCurrentDateInTimezone, getBroadcastDelaySeconds } = require('../config/settingsManager');
const db = require('../config/database');
const qrisUtil = require('../utils/qrisUtil');
const { formatUnpaidInvoicesSummary, normalizeBroadcastPaidTemplate, renderBroadcastPaidTemplate, normalizeReminderTemplate, normalizeQrisManualTemplate } = require('./whatsappService');
const isolirSchedule = require('../utils/isolirSchedule');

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

// Helper: Cek apakah error adalah permanent (tidak perlu retry)
function isPermanentError(errorMessage) {
  const permanentErrorPatterns = [
    /invalid.*number/i,
    /number.*not.*found/i,
    /phone.*not.*exist/i,
    /blocked/i,
    /banned/i,
    /not.*registered/i,
    /user.*not.*found/i,
    /WA_GUARD_HELD/i, // ditahan penjaga anti-spam: retry hanya membakar antrean
    /404/i,
    /400/i
  ];
  return permanentErrorPatterns.some(pattern => pattern.test(errorMessage));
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

function startCronJobs() {
  const automationEnabled = getSetting('automation_enabled', true) !== false && getSetting('automation_enabled', true) !== 'false';
  if (!automationEnabled) { logger.info('[CRON] automation_enabled=false: cron tagihan/isolir/WA/usage/FUP TIDAK dijalankan. Aktifkan sadar di settings.json setelah data & integrasi terverifikasi.'); return; }
  const tz = getSetting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta';
  const cronOptions = { scheduled: true, timezone: tz };
  logger.info(`[CRON] Memulai penjadwalan tugas otomatis dengan zona waktu: ${tz}`);

  // Helper agar semua tugas cron otomatis terikat ke zona waktu yang benar (WIB / Asia/Jakarta)
  const scheduleJob = (pattern, fn) => {
    return cron.schedule(pattern, fn, cronOptions);
  };

  // 0. Cleanup otomatis pesanan voucher & topup pending yang kadaluarsa setiap 10 menit
  scheduleJob('*/10 * * * *', () => {
    try {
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
  const runAutoIsolate = async (mode) => {
    const now = getCurrentDateInTimezone();
    const today = now.getDate();
    logger.info(`[CRON] Menjalankan pengecekan isolir otomatis harian (Tanggal ${today})`);

    let isolatedCount = 0;
    const BATCH_SIZE = 100;
    let lastId = 0;

    while (true) {
      const batch = db.prepare(
        `SELECT c.*, p.billing_type AS package_billing_type
         FROM customers c LEFT JOIN packages p ON c.package_id = p.id
         WHERE c.status = 'active' AND c.id > ?
         ORDER BY c.id ASC
         LIMIT ?`
      ).all(lastId, BATCH_SIZE);

      if (batch.length === 0) break;

      for (const c of batch) {
        lastId = c.id;
        if (mode === 'prepaid' && c.package_billing_type !== 'prepaid') continue;
        if (mode === 'postpaid' && c.package_billing_type === 'prepaid') continue;
        const isAutoIsolateEnabled = c.auto_isolate !== 0;
        if (!isAutoIsolateEnabled) continue;

        const isPrepaid = c.package_billing_type === 'prepaid';

        if (isPrepaid) {
          if (isolirSchedule.prepaidIsolationDue({ now, expiredAt: c.expired_at })) {
              try {
                logger.info(`[CRON] Isolir otomatis PRABAYAR: ${c.name} (${c.pppoe_username || c.hotspot_username || '-'}) - Berakhir: ${c.expired_at}`);
                await customerSvc.suspendCustomer(c.id);
                isolatedCount++;
              } catch (err) {
                logger.error(`[CRON] Gagal isolir prabayar ${c.name}: ${err.message}`);
              }
          }
        } else {
          // Tanggal isolir per pelanggan (input Imam): tgl 2 ya tgl 2,
          // tgl 5 ya tgl 5. Sebelum tanggalnya tidak diisolir.
          const customerIsolirDay = isolirSchedule.effectiveIsolateDay(
            c.isolate_day, getSetting('isolir_day', 2), now.getFullYear(), now.getMonth() + 1);
          const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid' AND (period_year<? OR (period_year=? AND period_month<=?))").get(c.id, now.getFullYear(), now.getFullYear(), now.getMonth()+1)?.cnt || 0;
          if (isolirSchedule.postpaidIsolationDue({
            now, isolateDay: c.isolate_day,
            fallbackDay: getSetting('isolir_day', 2), unpaidCount })) {
            try {
              logger.info(`[CRON] Isolir otomatis PASCABAYAR: ${c.name} (${c.pppoe_username || c.hotspot_username || '-'}) - Tgl Isolir: ${customerIsolirDay}`);
              await customerSvc.suspendCustomer(c.id);
              isolatedCount++;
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
  scheduleJob('0 2 * * *', () => runAutoIsolate('prepaid'));
  scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'));

  scheduleJob('0 9 * * *', async () => {
    // Broadcast KESELURUHAN tanggal 28 pukul 09.00 untuk semua
    // pelanggan (bukan mengikuti tanggal isolir per pelanggan).
    // Server mati tgl 28 dikejar 29-akhir bulan / tgl 1 berikutnya.
    const _nowBc = getCurrentDateInTimezone();
    const _bcKeys = [isolirSchedule.broadcastKey(_nowBc.getFullYear(), _nowBc.getMonth() + 1)];
    const _prevBc = _nowBc.getMonth() === 0
      ? { y: _nowBc.getFullYear() - 1, m: 12 }
      : { y: _nowBc.getFullYear(), m: _nowBc.getMonth() };
    _bcKeys.push(isolirSchedule.broadcastKey(_prevBc.y, _prevBc.m));
    const _bcDone = new Set(_bcKeys.filter(k =>
      isolirSchedule.parseBroadcastProgress(db.getAppSetting(k)).done));
    const _bc = isolirSchedule.broadcastDue(_nowBc, _bcDone);
    if (!_bc.due) return;
    const _bcKey = _bc.key;
    const _bcProgress = isolirSchedule.parseBroadcastProgress(db.getAppSetting(_bcKey));
    if (_bc.catchUp) logger.info(`[CRON] Broadcast tagihan ${_bcKey} dikejar (jadwal utama tgl 28 09.00 terlewat/server mati).`);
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
    const enabled = getSetting('whatsapp_auto_billing_enabled', false);
    const waEnabled = getSetting('whatsapp_enabled', false);
    const billingEnabled = getSetting('whatsapp_billing_to_customer_enabled', true);
    if (!enabled || !waEnabled || !billingEnabled) {
      _bcNotify('skipped-settings', '⚠️ Broadcast tagihan tanggal 28 tidak jalan',
        'Pengaturan broadcast otomatis / WhatsApp / kirim tagihan ke pelanggan belum aktif semua. Sisa kiriman dikejar jadwal berikutnya sesudah diaktifkan.', 'warning');
      return;
    }

    const gatewayType = getSetting('wa_gateway_type', 'baileys');
    const waSvc = require('./whatsappService');
    
    if (gatewayType === 'meta') {
      const phoneId = getSetting('meta_phone_number_id', '');
      const token = getSetting('meta_access_token', '');
      if (!phoneId || !token) {
        logger.warn('[CRON] Kredensial Meta API belum diisi, pengingat tagihan otomatis dilewati.');
        _bcNotify('skipped-meta', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'Kredensial Meta API belum lengkap. Sisa kiriman dikejar jadwal berikutnya.', 'warning');
        return;
      }
    } else if (gatewayType === 'fonnte') {
      const token = getSetting('fonnte_token', '');
      if (!token) {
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
        logger.error(`[CRON] Gagal load WhatsApp bot: ${e.message || e}`);
        _bcNotify('skipped-bot', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'WhatsApp bot gagal dimuat. Sisa kiriman dikejar jadwal berikutnya.', 'warning');
        return;
      }

      if (!whatsappStatus || whatsappStatus.connection !== 'open') {
        logger.warn('[CRON] WhatsApp bot belum terhubung, pengingat tagihan otomatis dilewati.');
        _bcNotify('skipped-wa', '⚠️ Broadcast tagihan tanggal 28 tidak jalan', 'WhatsApp belum terhubung/scan QR. Sisa kiriman dikejar jadwal berikutnya tanpa dobel.', 'warning');
        return;
      }
    }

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

    const customers = customerSvc.getAllCustomers();
    let targetCount = 0;
    let sent = 0;
    let failed = 0;
    let batchCount = 0;

    const defaultTemplate =
      `Yth. Pelanggan {{nama}},\n\n` +
      `Ini adalah pengingat sebelum tanggal jatuh tempo/isolir.\n\n` +
      `📦 *Paket:* {{paket}}\n` +
      `💰 *Total Tagihan:* Rp {{tagihan}}\n` +
      `💰 *Nominal QRIS:* Rp {{qris_nominal}}\n` +
      `📅 *Periode:* {{rincian}}\n\n` +
      `Mohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\n` +
      `Terima kasih atas kerja samanya.\n` +
      `Salam,\nAdmin ${getSetting('company_header', 'ISP')}`;
    const template = normalizeReminderTemplate(String(db.getAppSetting('whatsapp_auto_billing_message', defaultTemplate) || defaultTemplate));
    const defaultQrisTemplate = `{Halo|Selamat Pagi|Yth.} Pelanggan {{nama}},\n\n{Berikut|Ini adalah} rincian tagihan + QRIS Pembayaran Anda:\n\n📦 *Paket:* {{paket}}\n📅 *Periode:* {{periode}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}\n\n{{qris_qr}}\n\nPortal pelanggan: {{link}}\n\nTerima kasih.`;
    const templateQris = normalizeQrisManualTemplate(String(db.getAppSetting('whatsapp_billing_qris_message', defaultQrisTemplate) || defaultQrisTemplate));
    const templateBroadcastPaid = normalizeBroadcastPaidTemplate(db.getAppSetting('whatsapp_broadcast_paid_message', ''));

    // Target BC tgl 28: SEMUA pelanggan PPPoE aktif (Imam 22 Des),
    // bukan hanya penunggak. Dedupe per nomor bersama sesudah ini:
    // satu nomor ditandai terkirim untuk semua id-nya, jeda
    // anti-spam broadcast waGuard tetap berlaku per kiriman.
    const eligibleCustomers = isolirSchedule.broadcastTargets(customers);
    const _bcGrouped = isolirSchedule.groupBroadcastRecipients(
      eligibleCustomers, _bcProgress.sentIds);
    for (const id of _bcGrouped.alreadyNotifiedIds) _bcProgress.sentIds.add(id);
    const targetCustomers = _bcGrouped.targets.map((g) => g.customer);
    const targetIdsByCustomerId = new Map(
      _bcGrouped.targets.map((g) => [Number(g.customer.id), g.ids]));

    if (targetCustomers.length === 0) {
      logger.info('[CRON] Tidak ada pelanggan PPPoE aktif bernomor WA untuk broadcast hari ini.');
      db.saveAppSetting(_bcKey,
        isolirSchedule.serializeBroadcastProgress(_bcProgress.sentIds, true));
      _bcNotify('done-empty', '✅ Broadcast tagihan tanggal 28 selesai',
        `Tidak ada nomor PPPoE aktif yang tersisa untuk dikirimi. Total tercatat menerima: ${_bcProgress.sentIds.size} pelanggan.`);
      return;
    }

    logger.info(`[CRON] Memulai broadcast tagihan tgl 28 ke ${targetCustomers.length} nomor pelanggan PPPoE aktif (semua, bukan hanya penunggak) dengan jeda anti-spam.`);

    // Kirim pesan dengan smart rate limit
    let guardHeld = false;
    for (let i = 0; i < targetCustomers.length; i++) {
      if (guardHeld) break; // sisa dikejar jadwal berikutnya, bukan dipaksa sekarang
      const c = targetCustomers[i];
      let attemptCount = 0;
      const maxAttempts = 3;

      while (attemptCount < maxAttempts) {
        try {
          // Smart Random Delay
          const randomDelay = getRandomDelay(baseDelayMs, 2000);
          await new Promise(r => setTimeout(r, randomDelay));

          const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(c.id);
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

          if (unpaidInvoices.length > 0) {
            try {
              const inv = unpaidInvoices[0];
              let code = Number(inv.qris_unique_code || 0) || 0;
              let amt = Number(inv.qris_amount_unique || 0) || 0;
              const invId = Number(inv.id);
              const baseAmount = totalTagihan > 0 ? totalTagihan : Number(inv.amount || 0);

              // Jika amt tidak ada atau amt tidak cocok dengan akumulasi total tagihan + kode, buat/perbarui nominal unik
              if ((!code || !amt || (amt - code !== baseAmount)) && invId > 0 && baseAmount > 0) {
                try {
                  const uniqueCodeService = require('./uniqueCodeService');
                  const ensured = uniqueCodeService.ensureInvoiceQrisUnique(inv, false);
                  code = ensured.uniqueCode;
                  amt = ensured.amountUnique;
                } catch (e) {
                  logger.error(`[CRON] Gagal alokasi kode QRIS: ${e?.message || e}`);
                }
              }

              if (amt > 0) {
                qrisUniqueCode = code;
                finalTagihanStr = amt.toLocaleString('id-ID');
                const qrisPayload = String(getSetting('qris_static_payload', '') || '').trim();
                const qrisEnabledRaw = getSetting('qris_static_enabled', true);
                const qrisEnabled = !(qrisEnabledRaw === false || qrisEnabledRaw === 'false' || qrisEnabledRaw === 0 || qrisEnabledRaw === '0');

                if (qrisEnabled && qrisPayload && typeof qrisUtil.buildDynamicQrisJpgBuffer === 'function') {
                  qrisImageBuffer = await qrisUtil.buildDynamicQrisJpgBuffer(qrisPayload, amt, {
                    customerName: c.name,
                    invoiceNumber: inv ? inv.invoice_number : '',
                    packageName: c.package_name || inv?.package_name || '-'
                  });
                }
              }
            } catch (qrisErr) {
              logger.warn(`[CRON] Gagal generate QRIS dinamis untuk ${c.name}: ${qrisErr.message}`);
            }
          }

          // Format pesan dengan Spintax & variation untuk anti-spam.
          // Semua PPPoE aktif dikirimi: yang sudah lunas menerima
          // pemberitahuan periode berjalan tanpa tagihan Rp0/QRIS.
          const hasUnpaid = unpaidInvoices.length > 0 && totalTagihan > 0;
          const activeTemplate = !hasUnpaid ? templateBroadcastPaid
            : (qrisImageBuffer && templateQris) ? templateQris : template;
          let formattedMsg = !hasUnpaid
            ? renderBroadcastPaidTemplate(activeTemplate, {
                nama: c.name || 'Pelanggan', paket: c.package_name || '-',
                periode: displayPeriode || '-', rincian: displayPeriode || '-',
                company: getSetting('company_header', 'ISP'), link: loginLink
              })
            : activeTemplate
            .replace(/{{nama}}/gi, c.name || 'Pelanggan')
            .replace(/{{tagihan}}/gi, totalTagihan.toLocaleString('id-ID'))
            .replace(/{{qris_nominal}}/gi, finalTagihanStr)
            .replace(/{{qris_kode}}/gi, String(qrisUniqueCode || '').padStart(3, '0'))
            .replace(/{{qris_qr}}/gi, qrisImageBuffer ? 'Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.' : 'QRIS tersedia di portal pelanggan di bawah ini.')
            .replace(/{{rincian_detail}}/gi, summary.isMultiple ? `📋 *Rincian Tunggakan:*\n${summary.breakdownText}` : '')
            .replace(/{{rincian}}/gi, displayPeriode || '-')
            .replace(/{{periode}}/gi, displayPeriode || '-')
            .replace(/{{paket}}/gi, c.package_name || '-')
            .replace(/{{link_portal}}/gi, loginLink)
            .replace(/{{link}}/gi, loginLink);

          const { parseSpintax } = await import('./whatsappBot.mjs');
          formattedMsg = parseSpintax(formattedMsg);

          // Add subtle variation untuk menghindari spam detection
          formattedMsg = addMessageVariation(formattedMsg, i);

          const sendOptions = { category: 'broadcast' };
          if (qrisImageBuffer) {
            sendOptions.image = qrisImageBuffer;
          }

          // sendWhatsAppMessage melempar WA_GUARD_HELD bila ditahan
          // penjaga; false biasa = gagal kirim. Keduanya bukan sukses.
          const ok = await waSvc.sendWhatsAppMessage(c.phone, formattedMsg, sendOptions);
          if (ok) {
            sent++;
            targetCount++;
            batchCount++;
            for (const id of (targetIdsByCustomerId.get(Number(c.id)) || [Number(c.id)])) {
              _bcProgress.sentIds.add(id);
            }
            // Simpan progres tiap terkirim: crash/gagal sebagian
            // dikejar besok tanpa dobel ke yang sudah menerima.
            db.saveAppSetting(_bcKey, isolirSchedule
              .serializeBroadcastProgress(_bcProgress.sentIds, false));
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

          if (/WA_GUARD_HELD/.test(errorMsg)) {
            // Ditahan anti-spam (pause/jam tenang/batas/pemutus arus):
            // berhenti total, pelanggan ini + sisa tidak ditandai
            // terkirim dan dikejar jadwal catch-up berikutnya.
            logger.warn(`[CRON] Broadcast berhenti: ${errorMsg}`);
            guardHeld = true;
            failed++;
            break;
          }
          // Cek apakah error permanent (tidak perlu retry)
          if (isPermanentError(errorMsg)) {
            logger.warn(`[CRON] SKIP: Error permanent untuk ${c.phone} - ${errorMsg}`);
            failed++;
            break; // Skip retry langsung ke pelanggan berikutnya
          }

          // Error temporary, bisa retry
          logger.error(`[CRON] Gagal kirim ke ${c.phone} (attempt ${attemptCount}/${maxAttempts}): ${errorMsg}`);

          if (attemptCount >= maxAttempts) {
            logger.warn(`[CRON] Max attempts tercapai untuk ${c.phone}`);
            failed++;
          } else {
            // Exponential backoff untuk retry
            const backoffDelay = getBackoffDelay(attemptCount);
            logger.info(`[CRON] Retry ke ${c.phone} dalam ${Math.floor(backoffDelay / 1000)} detik...`);
            await new Promise(r => setTimeout(r, backoffDelay));
          }
        }
      }
    }

    db.saveAppSetting(_bcKey, isolirSchedule
      .serializeBroadcastProgress(_bcProgress.sentIds, failed === 0));
    logger.info(`[CRON] Pengingat tagihan otomatis selesai: target=${targetCount}, terkirim=${sent}, gagal=${failed}`);
    _bcNotify(failed === 0 ? 'done' : 'partial',
      failed === 0 ? '✅ Broadcast tagihan tanggal 28 selesai' : '⚠️ Broadcast tagihan tanggal 28 belum tuntas',
      `Target sesi ini ${targetCustomers.length} nomor, terkirim ${sent}, gagal/ditahan ${failed}, sisa dikejar ${Math.max(0, targetCustomers.length - sent)} nomor. Total tercatat menerima ${_bcProgress.sentIds.size} pelanggan. Jeda antar pesan minimal 15 detik.`,
      failed === 0 ? 'info' : 'warning');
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
             AND p.use_night_speed = 1 AND p.night_profile_name IS NOT NULL AND p.night_profile_name != ''
           LIMIT ? OFFSET ?`
        ).all(BATCH_SIZE, offset);

        if (batch.length === 0) break;

        for (const c of batch) {
          try {
            logger.info(`[CRON] Switching ${c.name} to Night Profile: ${c.night_profile_name}`);
            await mikrotikService.setPppoeProfile(c.pppoe_username, c.night_profile_name, c.router_id);
            count++;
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
             AND p.use_night_speed = 1
           LIMIT ? OFFSET ?`
        ).all(BATCH_SIZE, offset);

        if (batch.length === 0) break;

        for (const c of batch) {
          try {
            logger.info(`[CRON] Restoring ${c.name} to Normal Profile: ${c.normal_profile}`);
            await mikrotikService.setPppoeProfile(c.pppoe_username, c.normal_profile, c.router_id);
            count++;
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
    const enabled = getSetting('usage_tracking_enabled', true);
    if (!enabled) return;

    try {
      const routers = mikrotikService.getAllRouters();
      // Hanya load pelanggan yang punya pppoe_username (lebih efisien)
      const customers = db.prepare(
        `SELECT c.id, c.pppoe_username FROM customers c
         WHERE c.pppoe_username IS NOT NULL AND c.pppoe_username != '' AND c.status = 'active'`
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
              await mikrotikService.setPppoeProfile(c.pppoe_username, c.fup_profile_name, c.router_id);
              fupCount++;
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
    const enabled = getSetting('use_builtin_acs', false) === true || getSetting('use_builtin_acs', false) === 'true';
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
    const isEnabled = getSetting('ai_self_healing_enabled', true) === true || getSetting('ai_self_healing_enabled', true) === 'true';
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

  // 12. Briefing harian: pagi 07.30 WhatsApp admin, sore 17.00 Telegram saja
  ['30 7 * * *','0 17 * * *'].forEach(expr => scheduleJob(expr, async () => {
    try {
      const isEnabled = getSetting('morning_briefing_enabled', true);
      if (isEnabled !== false && isEnabled !== 'false') {
        const morningBriefing = require('./morningBriefingService');
        await morningBriefing.sendMorningBriefing();
      }
    } catch (e) {
      logger.error(`[CRON-MORNING-BRIEFING] Error: ${e.message}`);
    }
  }));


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

  // Ucapan ulang tahun pelanggan via WA DIMATIKAN (Imam 22 Des:
  // WA hanya brute-force, briefing pagi, BC tagihan tgl 28,
  // pembayaran lunas, isolir + respons OTP/balasan bot/manual).
  // Jadwal dipertahankan nonaktif agar mudah diaudit, tidak mengirim.
  scheduleJob('0 7 * * *', async () => {
    return; // eslint-disable-line no-unreachable
    try {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
      const mmdd = today.slice(5);
      const year = today.slice(0,4);
      const mmdds = [mmdd];
      if (mmdd === '02-28' && new Date(Number(year),1,29).getMonth() !== 1) mmdds.push('02-29');
      const rows = db.prepare(`SELECT id,name,phone,birth_date FROM customers WHERE substr(birth_date,6,5) IN (${mmdds.map(()=>'?').join(',')}) AND phone<>'' AND status='active'`).all(...mmdds);
      const waSvc = require('./whatsappService');
      for (const c of rows) {
        const key = `birthday_${c.id}_${year}`;
        const done = db.prepare("SELECT value FROM app_settings WHERE key=?").get(key);
        if (done) continue;
        const age = Number(year) - Number(String(c.birth_date).slice(0,4));
        const msg = `🎂 *Selamat Ulang Tahun, ${c.name}!*\n\nKeluarga besar Gobes Net mengucapkan selamat ulang tahun yang ke-${age}. Semoga panjang umur, sehat selalu, rezeki lancar, dan semua harapan baik terkabul. 🙏\n\nTerima kasih sudah menjadi pelanggan setia Gobes Net.`;
        try {
          const ok = await waSvc.sendWhatsAppMessage(c.phone, msg, { category: 'notification' });
          if (ok) db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES (?,?)").run(key, today);
        } catch (e) { logger.error('[CRON-BIRTHDAY] gagal kirim ke ' + c.name + ': ' + e.message); }
      }
    } catch (e) { logger.error('[CRON-BIRTHDAY] ' + e.message); }
  });

  // 13. Daily Database Maintenance & Pruning (Setiap Hari Pukul 03:30 WIB)
  scheduleJob('30 3 * * *', () => {
    try {
      logger.info('[CRON-DB-MAINTENANCE] Menjalankan pembersihan database harian...');
      // 1. Bersihkan tasks TR-069 yang sudah selesai/gagal lebih dari 7 hari
      const deletedTasks = db.prepare("DELETE FROM acs_tasks WHERE status IN ('completed', 'failed') AND created_at < datetime('now', '-7 days')").run();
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

module.exports = { startCronJobs };
