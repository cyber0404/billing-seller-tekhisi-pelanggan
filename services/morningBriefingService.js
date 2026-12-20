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
const { getSetting } = require('../config/settingsManager');

class MorningBriefingService {

  /**
   * Mengumpulkan semua metrik operasional secara real-time
   */
  async collectBriefingMetrics() {
    const metrics = {
      timestamp: new Date(),
      invoices: { yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 }, unpaid: { count: 0, total: 0 } },
      vouchers: { yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 } },
      network: { activePppoe: 0, totalAcs: 0, onlineAcs: 0, offlineAcs: 0, criticalOptical: [] },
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

      const unpaidInv = db.prepare(`
        SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total 
        FROM invoices 
        WHERE status = 'unpaid'
      `).get();
      if (unpaidInv) metrics.invoices.unpaid = unpaidInv;
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal query invoice: ${err.message}`);
    }

    // 2. PENJUALAN VOUCHER HOTSPOT
    try {
      const yesterdayVch = db.prepare(`
        SELECT COUNT(*) as count, COALESCE(SUM(price), 0) as total 
        FROM public_voucher_orders 
        WHERE status = 'paid' AND date(paid_at) = date('now', '-1 day', 'localtime')
      `).get();
      if (yesterdayVch) metrics.vouchers.yesterday = yesterdayVch;

      const thisMonthVch = db.prepare(`
        SELECT COUNT(*) as count, COALESCE(SUM(price), 0) as total 
        FROM public_voucher_orders 
        WHERE status = 'paid' AND strftime('%Y-%m', paid_at) = strftime('%Y-%m', 'now', 'localtime')
      `).get();
      if (thisMonthVch) metrics.vouchers.thisMonth = thisMonthVch;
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
      const acsDevs = db.prepare(`
        SELECT a.id, a.serial_number, a.manufacturer, a.params, a.last_inform,
               c.name as customer_name, c.address as customer_address, o.name as odp_name
        FROM acs_devices a
        LEFT JOIN customers c ON (c.genieacs_tag = a.serial_number OR a.tags LIKE '%' || c.name || '%')
        LEFT JOIN odps o ON c.odp_id = o.id
      `).all() || [];

      metrics.network.totalAcs = acsDevs.length;
      const nowMs = Date.now();
      const onlineThresholdMs = 15 * 60 * 1000; // 15 menit

      for (const d of acsDevs) {
        const lastMs = d.last_inform ? new Date(d.last_inform).getTime() : 0;
        const isOnline = (nowMs - lastMs) <= onlineThresholdMs;
        if (isOnline) {
          metrics.network.onlineAcs++;
        } else {
          metrics.network.offlineAcs++;
        }

        // Ekstraksi Redaman Optik (RX Power)
        let params = {};
        try { params = JSON.parse(d.params || '{}'); } catch (_) {}
        let rxVal = null;
        for (const [k, v] of Object.entries(params)) {
          if (k.toLowerCase().includes('rxpower') || k.toLowerCase().includes('redaman') || k.toLowerCase().includes('opticalsignallevel')) {
            const val = typeof v === 'object' ? (v._value !== undefined ? v._value : v) : v;
            if (val !== undefined && val !== null && val !== '' && val !== '-') {
              const raw = parseFloat(val);
              if (!isNaN(raw)) {
                if (raw === 0 || raw >= 65535) rxVal = 'LOS';
                else if (raw < 0 && raw > -50) rxVal = raw;
                else if (raw <= -50) rxVal = raw / 100;
                else if (raw > 0) rxVal = Math.round((30 + (Math.log10(raw * 1e-7) * 10)) * 100) / 100;
                break;
              }
            }
          }
        }

        if (rxVal === 'LOS' || (typeof rxVal === 'number' && rxVal <= -27)) {
          metrics.network.criticalOptical.push({
            id: d.id,
            sn: d.serial_number,
            manufacturer: d.manufacturer || 'ONT',
            rx: rxVal,
            customer: d.customer_name || 'Belum di-bind',
            odp: d.odp_name || '-'
          });
        }
      }
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal analisis perangkat ACS: ${err.message}`);
    }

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
      const c = db.prepare(`SELECT COUNT(*) total, SUM(status='active') active, SUM(status='suspended') suspended FROM customers`).get();
      if (c) metrics.customers = { total: c.total||0, active: c.active||0, suspended: c.suspended||0 };
      const t = db.prepare(`SELECT COUNT(*) count FROM tickets WHERE status IN ('closed','resolved','done') AND date(updated_at)=date('now','-1 day','localtime')`).get();
      metrics.tickets.closedYesterday = t ? t.count : 0;
      const nc = db.prepare(`SELECT COUNT(*) count FROM customers WHERE date(created_at)=date('now','-1 day','localtime')`).get(); metrics.newYesterday = nc ? nc.count : 0;
      try { const mmdd = new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Jakarta'}).slice(5); metrics.birthdays = db.prepare("SELECT name,birth_date FROM customers WHERE substr(birth_date,6,5)=? AND status='active'").all(mmdd); } catch(e) { metrics.birthdays = []; }
    } catch (_) {}
    try {
      const oltSvc = require('./oltService');
      const all = await Promise.race([oltSvc.getAllOltsStats(true), new Promise(r=>setTimeout(()=>r(null),8000))]);
      if (all && all[0]) { const o=all[0]; const pon={}; (o.onus||[]).forEach(u=>{const k=u.pon_port||u.port||'?'; pon[k]=(pon[k]||0)+(u.status==='online'||u.online?1:0)}); metrics.olt={total:o.onus_total,online:o.onus_online,offline:o.onus_offline,weak:o.onus_weak,pon}; }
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
    const problem = (m.network.offlineAcs > 0) || (m.network.criticalOptical.length > 0) || (m.olt && m.olt.offline > 0);
    const sore = Number(now.toLocaleString('en-US',{timeZone:tz,hour:'numeric',hour12:false})) >= 12;
    let msg = `${sore?'🌇 *BRIEFING SORE':'☀️ *BRIEFING PAGI'} — GOBES NET*\n📅 *${dateStr}* | ⏰ *${timeStr} WIB*\n${problem ? '🟡 *KONDISI: PERLU PERHATIAN*' : '🟢 *KONDISI: NORMAL*'}\n\n${sore?'Selamat sore':'Selamat pagi'} Owner, NOC, dan Teknisi Gobes Net.\n\n`;
    msg += `📡 *JARINGAN*\n• PPPoE Online: *${m.network.activePppoe} pelanggan*\n• ONT Online: *${m.network.onlineAcs} / ${m.network.totalAcs}*\n`;
    if (m.olt) msg += `• ONU OLT Online: *${m.olt.online} / ${m.olt.total}* | Offline: *${m.olt.offline}* | Sinyal Lemah (Rx ≤ -25 dBm): *${m.olt.weak == null ? 'tidak terbaca' : m.olt.weak}*\n`;
    msg += `• RX Kritis/LOS: *${m.network.criticalOptical.length}*\n`;
    m.network.criticalOptical.slice(0,5).forEach((d,i)=>{ msg += `  ${i+1}. ${d.customer} (${d.sn}): ${d.rx==='LOS'?'🔴 LOS':d.rx+' dBm'} [ODP: ${d.odp}]\n`; });
    msg += `\n👥 *PELANGGAN*\n• Total: *${m.customers.total}* | Aktif: *${m.customers.active}* | Terisolir: *${m.customers.suspended}*\n• Pelanggan Baru Kemarin: *${m.newYesterday}*\n\n`;
    msg += `🎫 *TUGAS HARI INI*\n• Tiket Aktif: *${m.tickets.openCount}*\n• Tiket Selesai Kemarin: *${m.tickets.closedYesterday}*\n`;
    m.tickets.sampleTickets.slice(0,5).forEach((t,i)=>{ msg += `  ${i+1}. ${t.customer_name} — ${t.subject}\n`; });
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
   * Mengirim briefing pagi ke Telegram Admin secara otomatis
   */
  async sendMorningBriefing() {
    try {
      logger.info('[MorningBriefing] Mempersiapkan Morning Executive Briefing...');
      const msg = await this.getFormattedBriefing();

      const admins = getSetting('whatsapp_admin_numbers', []);
      const list = (Array.isArray(admins) ? admins : String(admins || '').split(/[,;\s]+/)).filter(Boolean);
      const targets = list.length ? list : [getSetting('admin_phone') || getSetting('company_phone')].filter(Boolean);
      const { sendWhatsAppMessage } = require('./whatsappService');
      let sent = 0;
      for (const phone of [...new Set(targets)]) { try { const r=await sendWhatsAppMessage(phone, msg); if(r===false||r?.success===false) throw new Error(r?.message||'WA gagal'); sent++; } catch (e) { logger.warn(`[MorningBriefing] Gagal WA: ${e.message}`); } }
      if (sent) logger.info(`[MorningBriefing] Berhasil mengirim briefing ke WhatsApp Admin (${sent}).`);
      else logger.warn('[MorningBriefing] Gagal mengirim briefing ke WhatsApp Admin.');

      // Bunyikan Soundbox Kasir (opsional)
      try {
        const soundboxSvc = require('./soundboxService');
        soundboxSvc.queueSoundboxEvent({
          type: 'morning_briefing',
          title: 'Morning Briefing',
          speechText: sent ? 'Laporan eksekutif GobesNet telah dikirim ke WhatsApp Anda.' : 'Laporan eksekutif GobesNet gagal dikirim ke WhatsApp.',
          amount: 0,
          customerName: 'System'
        });
      } catch (_) {}

      return sent>0;
    } catch (err) {
      logger.error(`[MorningBriefing] Error eksekusi briefing: ${err.message}`);
      return false;
    }
  }
}

module.exports = new MorningBriefingService();
