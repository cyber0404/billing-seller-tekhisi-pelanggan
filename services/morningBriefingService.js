/**
 * ──────────────────────────────────────────────────────────────────────────────
 * Service: Morning Executive Briefing
 * ──────────────────────────────────────────────────────────────────────────────
 * Menyajikan ringkasan eksekutif harian kondisi operasional GobesNet & ISP:
 * 1. Keuangan & Kasir: Pemasukan kemarin, bulan berjalan, tagihan tertunda, dan voucher.
 * 2. Kesehatan Jaringan: Sesi PPPoE aktif di MikroTik, status ONT di ACS, dan redaman kritis.
 * 3. Keamanan: Rangkuman penangkalan brute force, auto-block status, dan blacklist.
 * 4. Layanan: Tiket komplain pelanggan yang masih open / in-progress.
 */

'use strict';

const db = require('../config/database');
const { logger } = require('../config/logger');
const { getSetting, getCurrentDateInTimezone } = require('../config/settingsManager');
const receivablePeriod = require('../utils/receivablePeriod');

function normalizeWaNumber(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('62')) return d;
  if (d.startsWith('0')) return '62' + d.slice(1);
  if (d.startsWith('8')) return '62' + d;
  return d;
}
/**
 * Routing briefing (Imam 22 Des): pagi 07.30 WhatsApp admin +
 * Telegram + aplikasi; sore 17.00 Telegram + aplikasi (tidak WA).
 * Telegram semua notifikasi harus ada, briefing tidak hilang.
 */
function briefingChannel(now = new Date(), tz = 'Asia/Jakarta') {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', hour12: false
  }).format(now)) % 24;
  return hour >= 12 ? 'telegram' : 'whatsapp';
}
function briefingSlot(now = new Date(), tz = 'Asia/Jakarta') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(now).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

class MorningBriefingService {

  /**
   * Mengumpulkan semua metrik operasional secara real-time
   */
  async collectBriefingMetrics() {
    const metrics = {
      timestamp: new Date(),
      invoices: { yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 }, unpaid: { count: 0, total: 0 } },
      vouchers: { yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 } },
      network: { activePppoe: 0, categories: null, totalAcs: 0, onlineAcs: 0, offlineAcs: 0, criticalOptical: [], offlineOnt: [], offlineOntTotal: 0, criticalCount: 0, staleCritical: 0, rxUnknown: 0, weakCount: 0, losCount: 0, losFresh: 0, redamanOk: false, nocAlerts: [], acsConfigured: false, acsAvailable: false, acsPartial: false },
      security: { autoBlock: true, blockedIps: 0, blockedMacs: 0, attacksLast24h: 0 },
      tickets: { openCount: 0, sampleTickets: [], closedYesterday: 0 }, customers: { total: 0, active: 0, suspended: 0 }, system: { cpuLoad: '-', ramUsed: '-', diskUsed: '-' }, olt: null, newYesterday: 0, waConnected: null, backupOk: null
    };

    // 1. KEUANGAN & INVOICE
    try {
      const yesterdayInv = db.prepare(`
        SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total 
        FROM invoices 
        WHERE status = 'paid' AND date(paid_at) = date('now', '-1 day', 'localtime')
      `).get();
      if (yesterdayInv) metrics.invoices.yesterday = yesterdayInv;

      const thisMonthInv = db.prepare(`
        SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total 
        FROM invoices 
        WHERE status = 'paid' AND strftime('%Y-%m', paid_at) = strftime('%Y-%m', 'now', 'localtime')
      `).get();
      if (thisMonthInv) metrics.invoices.thisMonth = thisMonthInv;

      const _split = receivablePeriod.getReceivableSplit(db, getCurrentDateInTimezone());
      metrics.invoices.unpaid = { count: _split.dueCount, total: _split.dueAmount };
      metrics.invoices.unpaidFuture = { count: _split.futureCount, total: _split.futureAmount };
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal query invoice: ${err.message}`);
    }

    // 2. PENJUALAN VOUCHER HOTSPOT — sumber yang sama dengan web/APK/NOC:
    // seller + publik tercatat + aktivasi Mikhmon belum tercatat.
    // Nominal hanya metrik internal; pesan briefing ke pegawai tetap
    // tanpa nominal keuangan, cukup jumlah transaksi dan stok.
    try {
      const snapshot = await require('./dashboardSnapshotService')
        .getDashboardSnapshot();
      const voucherSource = snapshot.voucherSource;
      if (voucherSource && voucherSource.omzet) {
        metrics.vouchers.today = {
          count: voucherSource.omzet.today.count,
          total: voucherSource.omzet.today.amount
        };
        metrics.vouchers.yesterday = {
          count: voucherSource.omzet.yesterday.count,
          total: voucherSource.omzet.yesterday.amount
        };
        metrics.vouchers.thisMonth = {
          count: voucherSource.omzet.month.count,
          total: voucherSource.omzet.month.amount
        };
        metrics.vouchers.partial = snapshot.voucher.partial;
        metrics.vouchers.partialLabel = snapshot.voucher.partialLabel;
        metrics.vouchers.source = voucherSource.omzet.source;
        metrics.vouchers.stock = voucherSource.stock;
      } else {
        // Timeout voucher: label sebagian yang sama dengan
        // Dashboard/NOC/APK, bukan diam seolah lengkap.
        metrics.vouchers.partial = true;
        metrics.vouchers.partialLabel = snapshot.voucher.partialLabel;
      }
    } catch (_) {}

    // 3. KESEHATAN JARINGAN (PPPOE MIKROTIK & ONT ACS)
    try {
      const mt = require('./mikrotikService');
      const activeMap = await mt.getActivePppoeSessionsMap().catch(() => new Map());
      metrics.network.activePppoe = activeMap ? activeMap.size : 0;
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal cek PPPoE MikroTik: ${err.message}`);
    }

    try {
      // Sumber ONT yang benar = ACS terkonfigurasi yang sama dengan NOC
      // (ACS eksternal/additional/builtin aktif). Tabel acs_devices lokal
      // TIDAK dipakai: saat ACS eksternal (GobesNet-ACS-Rust) yang hidup,
      // baris lokal basi menghasilkan angka salah seperti ONT 0/4.
      const nocSvc = require('./nocService');
      const acs = await Promise.race([
        nocSvc.getAcsStatsFresh(),
        new Promise(r => setTimeout(() => r(null), 8000))
      ]);
      if (acs) {
        metrics.network.acsConfigured = !!acs.configured;
        metrics.network.acsAvailable = !!acs.available;
        metrics.network.acsPartial = !!acs.partial;
        metrics.network.totalAcs = acs.total || 0;
        metrics.network.onlineAcs = acs.online || 0;
        metrics.network.offlineAcs = Math.max(0, (acs.total || 0) - (acs.online || 0));
        metrics.network.criticalCount = acs.critical || 0;
        metrics.network.staleCritical = acs.staleCritical || 0;
        metrics.network.rxUnknown = acs.rxUnknown || 0;
        metrics.network.weakCount = acs.weak ?? acs.rxWeak ?? 0;
        metrics.network.losCount = acs.losCount || 0;
        metrics.network.losFresh = acs.losFresh || 0;
        metrics.network.redamanOk = Boolean(acs.redamanOk);
      }
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal analisis perangkat ACS: ${err.message}`);
    }

    try {
      const nocSvc = require('./nocService');
      const noc = await Promise.race([
        nocSvc.getNocData(null, false),
        new Promise(r => setTimeout(() => r(null), 8000))
      ]);
      if (noc && noc.acs) {
        metrics.network.offlineOnt = (Array.isArray(noc.acs.longestOffline)
          ? noc.acs.longestOffline : []).map(d => ({
            ...d,
            displayLabel: d.displayLabel || d.customerName ||
              (d.locationName ? `AP ${d.locationName}` : '') ||
              d.secretName || 'Belum cocok akun PPPoE'
          }));
        metrics.network.offlineOntTotal = noc.acs.longestOfflineTotal ??
          metrics.network.offlineOnt.length;
        // Hanya kritis/LOS SEGAR yang jadi daftar briefing; yang
        // basi disebut terpisah sebagai staleCritical, tidak
        // menggelembungkan hitungan kritis (worstRxTotal lama
        // mencampur segar+basi).
        const freshWorst = Array.isArray(noc.acs.worstRxFresh)
          ? noc.acs.worstRxFresh
          : (Array.isArray(noc.acs.worstRx) ? noc.acs.worstRx : [])
              .filter(d => d && d.fresh !== false);
        metrics.network.criticalOptical = freshWorst
          .filter(d => d && (d.los || d.rx === 'LOS' ||
            (d.rx !== null && d.rx !== undefined &&
             Number.isFinite(Number(d.rx)) && Number(d.rx) <= -27)))
          .map(d => ({
            ...d,
            displayLabel: d.displayLabel || d.customerName ||
              (d.locationName ? `AP ${d.locationName}` : '') ||
              d.secretName || 'Belum cocok akun PPPoE',
            rx: (d.los || d.rx === 'LOS') ? 'LOS' : Number(d.rx)
          }));
        if (noc.acs.critical !== undefined && noc.acs.critical !== null) {
          metrics.network.criticalCount = noc.acs.critical;
        }
        metrics.network.weakCount = noc.acs.weak ?? noc.acs.rxWeak ??
          metrics.network.weakCount;
        metrics.network.losCount = noc.acs.losCount ?? metrics.network.losCount;
        metrics.network.losFresh = noc.acs.losFresh ?? metrics.network.losFresh;
        metrics.network.redamanOk = Boolean(noc.acs.redamanOk);
        // Alert port/PON dari alerts[] server yang sama dengan NOC.
        metrics.network.nocAlerts = (Array.isArray(noc.alerts) ? noc.alerts : [])
          .filter(a => ['interface-down', 'pon-full', 'pon-near',
            'pon-stale', 'pon-partial'].includes(a.type));
      }
      if (noc && noc.clients && noc.clients.categories) {
        metrics.network.categories = noc.clients.categories;
        if (noc.clients.pppoe && noc.clients.pppoe.active !== null) {
          metrics.network.activePppoe = noc.clients.pppoe.active;
        }
      }
    } catch (_) {}

    // 4. KEAMANAN & WATCHDOG
    try {
      const securityWatchdog = require('./securityWatchdogService');
      const secStatus = await securityWatchdog.getDetailedSecurityStatus().catch(() => ({}));
      metrics.security.autoBlock = secStatus.policy ? secStatus.policy.autoBlockEnabled : getSetting('security_auto_block_enabled', true);
      metrics.security.blockedIps = secStatus.mikrotikBlockedIps ? secStatus.mikrotikBlockedIps.length : 0;
      metrics.security.blockedMacs = secStatus.mikrotikBlockedMacs ? secStatus.mikrotikBlockedMacs.length : 0;

      const attacks24h = db.prepare(`
        SELECT COUNT(*) as count 
        FROM audit_trail 
        WHERE action LIKE '%BRUTE_FORCE%' AND created_at >= datetime('now', '-24 hours')
      `).get();
      metrics.security.attacksLast24h = attacks24h ? attacks24h.count : 0;
    } catch (_) {}

    // 5. TIKET KOMPLAIN & GANGGUAN
    try {
      const openTix = db.prepare(`
        SELECT t.id, t.subject, t.status, COALESCE(c.name, 'Umum') as customer_name
        FROM tickets t
        LEFT JOIN customers c ON t.customer_id = c.id
        WHERE t.status IN ('open', 'in_progress', 'pending')
        ORDER BY t.created_at DESC LIMIT 5
      `).all() || [];

      const totalOpenTix = db.prepare(`
        SELECT COUNT(*) as count FROM tickets WHERE status IN ('open', 'in_progress', 'pending')
      `).get();

      metrics.tickets.openCount = totalOpenTix ? totalOpenTix.count : 0;
      metrics.tickets.sampleTickets = openTix;
    } catch (_) {}

    try {
      const c = db.prepare(`SELECT COUNT(*) total, SUM(status='active') active, SUM(status IN ('suspended','isolated','isolir','ditangguhkan')) suspended FROM customers`).get();
      if (c) metrics.customers = { total: c.total||0, active: c.active||0, suspended: c.suspended||0 };
      const t = db.prepare(`SELECT COUNT(*) count FROM tickets WHERE status IN ('closed','resolved','done') AND date(updated_at)=date('now','-1 day','localtime')`).get();
      metrics.tickets.closedYesterday = t ? t.count : 0;
      const nc = db.prepare(`SELECT COUNT(*) count FROM customers WHERE date(created_at)=date('now','-1 day','localtime')`).get(); metrics.newYesterday = nc ? nc.count : 0;
      try { const mmdd = new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Jakarta'}).slice(5); metrics.birthdays = db.prepare("SELECT name,birth_date FROM customers WHERE substr(birth_date,6,5)=? AND status='active'").all(mmdd); } catch(e) { metrics.birthdays = []; }
    } catch (_) {}
    try {
      const oltSvc = require('./oltService');
      const all = await Promise.race([oltSvc.getAllOltsStats(true), new Promise(r=>setTimeout(()=>r(null),8000))]);
      // getAllOltsStats mengembalikan OBJEK agregat (bukan array): dulu
      // all[0] selalu undefined sehingga baris ONU OLT tidak pernah tampil
      // di briefing dan selisih ACS vs OLT tidak bisa dijelaskan.
      const o = Array.isArray(all) ? all[0] : all;
      if (o && Array.isArray(o.olts_summary) && o.olts_summary.length) {
        const pon={}; (o.onus||[]).forEach(u=>{const k=u.pon_port||u.port||'?'; pon[k]=(pon[k]||0)+(u.status==='online'||u.online?1:0)});
        // total null = belum terbaca (bukan 0 ONU).
        metrics.olt={total:o.onus_total ?? null,online:o.onus_online ?? null,offline:o.onus_offline ?? null,weak:o.onus_weak,pon,partial:Boolean(o.partial),stale:Boolean(o.stale)};
      }
    } catch (_) {}
    try {
      const os = require('os'); const fs = require('fs');
      metrics.system.cpuLoad = os.loadavg()[0].toFixed(2);
      metrics.system.ramUsed = Math.round((1 - os.freemem()/os.totalmem())*100) + '%';
      const st = fs.statfsSync('/'); metrics.system.diskUsed = Math.round((1 - st.bavail/st.blocks)*100) + '%';
    } catch (_) {}
    return metrics;
  }

  /**
   * Format metrik menjadi pesan Markdown Telegram yang rapi dan elegan
   */
  formatBriefingMessage(m) {
    const tz = getSetting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta';
    const now = new Date();
    const dateStr = now.toLocaleDateString('id-ID', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const timeStr = now.toLocaleTimeString('id-ID', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).replace('.', ':');
    const problem = (m.network.acsConfigured && !m.network.acsAvailable) || (m.network.offlineAcs > 0) || ((m.network.criticalCount || m.network.criticalOptical.length) > 0) || ((m.network.weakCount || 0) > 0) || ((m.network.nocAlerts || []).length > 0) || (m.olt && m.olt.offline > 0);
    const sore = Number(now.toLocaleString('en-US',{timeZone:tz,hour:'numeric',hour12:false})) >= 12;
    let msg = `${sore?'🌇 *BRIEFING SORE':'☀️ *BRIEFING PAGI'} — GOBES NET*\n📅 *${dateStr}* | ⏰ *${timeStr} WIB*\n${problem ? '🟡 *KONDISI: PERLU PERHATIAN*' : '🟢 *KONDISI: NORMAL*'}\n\n${sore?'Selamat sore':'Selamat pagi'} Owner, NOC, dan Teknisi Gobes Net.\n\n`;
    const cat = m.network.categories || {};
    msg += `📡 *JARINGAN*\n`;
    msg += `• Pelanggan Tagihan: *${m.customers.active} aktif* | Terisolir *${m.customers.suspended}*\n`;
    msg += cat.apVoucher && cat.apVoucher.available
      ? `• AP Voucher: *${cat.apVoucher.online} / ${cat.apVoucher.enabled} aktif online* | Offline *${cat.apVoucher.offline}* | Nonaktif *${cat.apVoucher.disabled}* (total AP *${cat.apVoucher.total}*)\n`
      : `• AP Voucher: *belum terbaca*\n`;
    msg += `• User Voucher Online: *${cat.voucherUsersOnline === null || cat.voucherUsersOnline === undefined ? 'belum terbaca' : cat.voucherUsersOnline}*\n`;
    const vch = m.vouchers || {};
    msg += `• Transaksi Voucher Hari Ini: *${vch.today ? vch.today.count : 'belum terbaca'}* | Bulan Ini: *${vch.thisMonth ? vch.thisMonth.count : 'belum terbaca'}*${vch.partial ? ' (' + (vch.partialLabel || 'aktivasi Mikhmon belum terbaca') + ')' : ''}\n`;
    msg += vch.stock && vch.stock.available
      ? `• Stok Voucher MikroTik: *${vch.stock.availableStock} tersedia* | Terpakai *${vch.stock.used}* | Total user *${vch.stock.total}*\n`
      : `• Stok Voucher MikroTik: *belum terbaca*\n`;
    msg += cat.pppoeSecrets && cat.pppoeSecrets.enabled !== null && cat.pppoeSecrets.enabled !== undefined
      ? `• Secret PPPoE: *${cat.pppoeSecrets.online} / ${cat.pppoeSecrets.enabled} aktif online* | Offline *${cat.pppoeSecrets.offline}* | Nonaktif *${cat.pppoeSecrets.disabled}* (total secret *${cat.pppoeSecrets.total}*, pelanggan + AP voucher)\n`
      : `• Secret PPPoE: *${m.network.activePppoe} sesi online*\n`;
    if (!m.network.acsConfigured) msg += `• ONT (ACS): *belum dikonfigurasi*\n`;
    else if (!m.network.acsAvailable) msg += `• ONT (ACS): *tidak terbaca (ACS belum terhubung)*\n`;
    else msg += `• ONT Online (ACS, inform TR-069): *${m.network.onlineAcs} / ${m.network.totalAcs}*${m.network.acsPartial ? ' (sebagian ACS offline)' : ''}\n`;
    if (m.network.acsAvailable && (m.network.offlineOntTotal || m.network.offlineAcs)) {
      const offlineList = Array.isArray(m.network.offlineOnt) ? m.network.offlineOnt : [];
      const fmtOffline = (ms) => {
        if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return 'durasi belum terbaca';
        const mins = Math.floor(Number(ms) / 60000);
        if (mins < 60) return `${mins} menit`;
        const hrs = Math.floor(mins / 60);
        return hrs < 24 ? `${hrs} jam ${mins % 60} menit` : `${Math.floor(hrs / 24)} hari ${hrs % 24} jam`;
      };
      msg += `• ONT Offline Terlama: *${m.network.offlineOntTotal || m.network.offlineAcs} ONT*\n`;
      offlineList.slice(0, 10).forEach((d, i) => {
        const label = d.displayLabel || d.label || 'Belum cocok akun PPPoE';
        msg += `  ${i + 1}. ${label} — offline ${fmtOffline(d.offlineMs)}\n`;
      });
      const shown = Math.min(10, offlineList.length);
      const totalOffline = Number(m.network.offlineOntTotal || m.network.offlineAcs || 0);
      if (totalOffline > shown) msg += `  …dan ${totalOffline - shown} ONT offline lainnya\n`;
    }
    if (m.olt) msg += m.olt.total === null || m.olt.total === undefined
      ? `• ONU OLT: *belum terbaca*${m.olt.partial ? ' (sebagian OLT belum terbaca)' : ''}\n`
      : `• ONU OLT Online: *${m.olt.online} / ${m.olt.total}* | Offline: *${m.olt.offline}* | Sinyal Lemah (Rx ≤ -25 dBm): *${m.olt.weak == null ? 'tidak terbaca' : m.olt.weak}*${m.olt.stale ? ' (data terakhir)' : ''}\n`;
    if (m.network.acsAvailable && m.olt && m.olt.total !== null &&
        m.olt.total !== undefined && m.olt.total !== m.network.totalAcs) msg += `• _Selisih ACS vs OLT wajar: ACS menghitung modem inform TR-069, OLT menghitung semua ONU di PON._\n`;
    (m.network.nocAlerts || []).forEach(a => { msg += `• ⚠️ ${a.message}\n`; });
    msg += `• RX Kritis/LOS segar: *${m.network.criticalCount || 0}*${m.network.losFresh ? ` (LOS: ${m.network.losFresh})` : ''} | Lemah segar (-27 < RX ≤ -25): *${m.network.weakCount || 0}*${m.network.staleCritical ? ` | Kritis data basi: *${m.network.staleCritical}*` : ''}${m.network.rxUnknown ? ` | RX belum terbaca: *${m.network.rxUnknown}*` : ''}\n`;
    m.network.criticalOptical.slice(0,5).forEach((d,i)=>{ msg += `  ${i+1}. ${d.customer || d.displayLabel || d.label || 'Belum cocok akun PPPoE'}: ${d.rx==='LOS'?'🔴 LOS':d.rx+' dBm'}${d.odp ? ` [ODP: ${d.odp}]` : ''}\n`; });
    msg += `\n👥 *PELANGGAN TAGIHAN*\n• Total terinput: *${m.customers.total}* | Aktif: *${m.customers.active}* | Terisolir: *${m.customers.suspended}*\n• Pelanggan Baru Kemarin: *${m.newYesterday}*\n\n`;
    msg += `🎫 *TUGAS HARI INI*\n• Tiket Aktif: *${m.tickets.openCount}*\n• Tiket Selesai Kemarin: *${m.tickets.closedYesterday}*\n`;
    const ticketStatusLabel = { open: 'Belum ditangani', in_progress: 'Sedang dikerjakan', pending: 'Menunggu', resolved: 'Selesai', closed: 'Ditutup' };
    m.tickets.sampleTickets.slice(0,5).forEach((t,i)=>{ msg += `  ${i+1}. ${t.customer_name} — ${t.subject} (${ticketStatusLabel[String(t.status || '').toLowerCase()] || 'Status tidak dikenal'})\n`; });
    msg += `\n🖥️ *SISTEM*\n• Server: Beban CPU *${m.system.cpuLoad}* | RAM *${m.system.ramUsed}* | Disk *${m.system.diskUsed}*\n• Keamanan: *${m.security.autoBlock?'🟢 Aktif':'🔴 Nonaktif'}*, ${m.security.attacksLast24h} serangan ditangkal 24 jam\n• Blacklist MikroTik: *${m.security.blockedIps} IP* | *${m.security.blockedMacs} MAC Hotspot*\n`;
    if (m.birthdays && m.birthdays.length) { msg += `\n🎂 *ULANG TAHUN HARI INI*\n`; m.birthdays.forEach(c=>{ msg += `• ${c.name}\n`; }); }
    msg += `\n📌 *PRIORITAS*\n${m.tickets.openCount ? '• Selesaikan tiket aktif' : '• Pantau jaringan, tidak ada tiket aktif'}\n${problem ? '• Tangani ONT/ONU offline dan RX kritis\n' : ''}`;
    msg += `\n══════════════════════════════\n_Semoga hari ini lancar, jaringan stabil, dan semua pekerjaan selesai dengan baik. 🙏_`;
    return msg;
  }

  /**
   * Menghasilkan teks briefing langsung
   */
  async getFormattedBriefing() {
    const metrics = await this.collectBriefingMetrics();
    return this.formatBriefingMessage(metrics);
  }

  /**
   * Mengirim briefing: pagi 07.30 WA Admin + Telegram + aplikasi,
   * sore 17.00 Telegram + aplikasi. Dedupe per slot+saluran+penerima.
   */
  async sendMorningBriefing() {
    try {
      const tz = getSetting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta';
      const channel = briefingChannel(new Date(), tz);
      logger.info(`[Briefing] Mempersiapkan briefing ${channel === 'telegram' ? 'sore (Telegram)' : 'pagi (WhatsApp)'}...`);
      const msg = await this.getFormattedBriefing();
      const slot = briefingSlot(new Date(), tz);
      let sent = 0, skipped = 0;
      // Salinan Telegram + aplikasi selalu (pagi maupun sore),
      // dedupe per slot; WA pagi di bawah tetap seperti aturan Imam.
      try {
        require('./adminNotifyService').notify({
          dedupeKey: `briefing:${channel}:${slot}`,
          telegramDedupeKey: `briefing-${channel === 'telegram' ? 'sore' : 'pagi'}:${slot}`,
          type: channel === 'telegram' ? 'briefing_sore' : 'briefing_pagi',
          severity: 'info', immediate: true,
          title: channel === 'telegram' ? '🌇 Briefing sore Gobes Net' : '☀️ Briefing pagi Gobes Net',
          body: msg.replace(/\*/g, '').slice(0, 500),
          speech: channel === 'telegram' ? 'Briefing sore GobesNet sudah dibuat.' : 'Briefing pagi GobesNet sudah dibuat.',
          payload: { slot, channel },
          telegramText: msg
        });
      } catch (e) { logger.warn('[Briefing] salinan Telegram+aplikasi gagal: ' + e.message); }

      const claim = (dedupeKey) => {
        try {
          const store = db.getAppSetting('briefing_sent_v1', {}) || {};
          const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
          for (const [k, v] of Object.entries(store)) if (!Number.isFinite(v) || v < cutoff) delete store[k];
          if (store[dedupeKey]) return false;
          store[dedupeKey] = Date.now();
          db.saveAppSetting('briefing_sent_v1', store);
          return true;
        } catch (_) { return true; }
      };
      const unclaim = (dedupeKey) => {
        try {
          const store = db.getAppSetting('briefing_sent_v1', {}) || {};
          delete store[dedupeKey];
          db.saveAppSetting('briefing_sent_v1', store);
        } catch (_) {}
      };

      if (channel === 'telegram') {
        const dedupeKey = `${slot}|telegram`;
        if (!claim(dedupeKey)) {
          skipped++;
        } else {
          const guard = require('../utils/telegramGuard');
          const r = guard.enqueue({
            dedupeKey: `briefing-sore:${slot}`, type: 'briefing_sore',
            severity: 'info', text: msg, immediate: true
          });
          if (r.queued) sent = 1;
          else {
            unclaim(dedupeKey);
            logger.warn(`[Briefing] Briefing sore tidak masuk Telegram: ${r.reason || 'ditahan'}. Tanpa fallback WA.`);
          }
        }
      } else {
        const admins = getSetting('whatsapp_admin_numbers', []);
        const list = (Array.isArray(admins) ? admins : String(admins || '').split(/[,;\s]+/)).filter(Boolean);
        const targets = list.length ? list : [getSetting('admin_phone') || getSetting('company_phone')].filter(Boolean);
        const { sendWhatsAppMessage } = require('./whatsappService');
        for (const phone of [...new Set(targets.map(normalizeWaNumber).filter(Boolean))]) {
          const dedupeKey = `${slot}|whatsapp|${phone}`;
          if (!claim(dedupeKey)) { skipped++; continue; }
          try {
            const r = await sendWhatsAppMessage(phone, msg, { category: 'briefing' });
            if (r === false || r?.success === false) throw new Error(r?.message || 'WA gagal');
            sent++;
          } catch (e) {
            unclaim(dedupeKey);
            logger.warn(`[Briefing] Gagal WA briefing pagi: ${e.message}`);
          }
        }
      }
      if (skipped) logger.info(`[Briefing] ${skipped} penerima dilewati: briefing slot ${slot} sudah terkirim.`);
      if (sent) logger.info(`[Briefing] Briefing ${channel} terkirim/terantre (${sent}).`);
      else logger.warn(`[Briefing] Briefing ${channel} gagal terkirim.`);

      try {
        const soundboxSvc = require('./soundboxService');
        soundboxSvc.queueSoundboxEvent({
          type: 'morning_briefing',
          title: channel === 'telegram' ? 'Briefing Sore' : 'Morning Briefing',
          speechText: sent
            ? `Briefing GobesNet telah dikirim ke ${channel === 'telegram' ? 'Telegram dan aplikasi' : 'WhatsApp, Telegram, dan aplikasi'} Anda.`
            : `Briefing GobesNet gagal dikirim ke ${channel === 'telegram' ? 'Telegram' : 'WhatsApp'}, salinan aplikasi dan Telegram tetap diantre.`,
          amount: 0,
          customerName: 'System'
        });
      } catch (_) {}

      return sent > 0;
    } catch (err) {
      logger.error(`[Briefing] Error eksekusi briefing: ${err.message}`);
      return false;
    }
  }
}

module.exports = new MorningBriefingService();
module.exports._internals = { normalizeWaNumber, briefingSlot, briefingChannel };
