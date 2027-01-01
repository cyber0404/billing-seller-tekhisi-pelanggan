/**
 * Service: AI Security & Brute-Force Anomaly Watchdog
 * Mendeteksi anomali serangan brute force pada:
 * 1. Aplikasi billing (Web Admin, Kasir, Agent, Teknisi)
 * 2. Hotspot MikroTik (serangan tebak kode voucher / login user acak berulang)
 * 3. Router MikroTik Management (brute force Winbox, SSH, Telnet, API, WebFig, FTP)
 * 
 * Tindakan Otomatis (IPS / Intrusion Prevention):
 * - Otomatis memasukkan MAC Address penyerang Hotspot ke /ip hotspot ip-binding (type: blocked)
 * - Otomatis memasukkan IP penyerang ke /ip firewall address-list (BLACKLIST_BRUTEFORCE) dengan timeout 24 jam
 * - Memutus paksa (kick) sesi aktif penyerang di Hotspot
 * - Memastikan filter drop aktif pada MikroTik
 * - Mengirim peringatan siaga ke Telegram Admin & WhatsApp semua admin + teknisi aktif
 * - Membunyikan peringatan suara darurat via Soundbox (TTS)
 */
const db = require('../config/database');
const { logger } = require('../config/logger');
const soundboxSvc = require('./soundboxService');
const { getSetting } = require('../config/settingsManager');
const auditTrail = require('./auditTrailService');
const { collectSecurityAlertRecipients } = require('../utils/securityAlertRecipients');

// In-memory state tracking
const failedAttemptsByIp = new Map();
const blockedIps = new Map(); // ip -> unblockTime
const mikrotikAlertCache = new Map(); // routerId:ip -> timestamp
const processedLogIdsByRouter = new Map(); // routerId -> Set of log IDs
const mikrotikFailureWindow = new Map();
const appAlertCooldown = new Map(); // ip:type -> ts alert terakhir (anti-spam WA/suara) // routerId:ip -> { type, count, targets, service, reasons, firstAttempt, lastAttempt, ... }

const WINDOW_MS = 5 * 60 * 1000; // 5 menit window
const BLOCK_DURATION_MS = 15 * 60 * 1000; // 15 menit untuk app login
const APP_CRITICAL_THRESHOLD = 5;

const MONTHS_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
};

/**
 * Parse /system/clock MikroTik menjadi UTC epoch ms (relatif lokal) untuk pembanding umur log
 */
function parseMikrotikClockMs(clockObj) {
  const now = new Date();
  if (!clockObj || !clockObj.time) return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds());

  const timeMatch = String(clockObj.time).trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!timeMatch) return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds());

  const hh = Number(timeMatch[1]);
  const mm = Number(timeMatch[2]);
  const ss = Number(timeMatch[3]);
  let year = now.getFullYear();
  let month = now.getMonth();
  let day = now.getDate();

  const dateStr = String(clockObj.date || '').trim().toLowerCase();
  const isoMatch = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const mmmMatch = dateStr.match(/^([a-z]{3})\/(\d{1,2})\/(\d{4})$/);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]) - 1;
    day = Number(isoMatch[3]);
  } else if (mmmMatch && MONTHS_MAP[mmmMatch[1]] !== undefined) {
    month = MONTHS_MAP[mmmMatch[1]];
    day = Number(mmmMatch[2]);
    year = Number(mmmMatch[3]);
  }

  return Date.UTC(year, month, day, hh, mm, ss);
}

/**
 * Hitung umur log MikroTik (ms) relatif terhadap jam router saat ini.
 * Mengembalikan null jika format waktu tidak dikenali.
 */
function getMikrotikLogAgeMs(logTimeStr, routerNowMs) {
  if (!logTimeStr) return null;
  const raw = String(logTimeStr).trim().toLowerCase();
  const ref = new Date(routerNowMs);
  const refYear = ref.getUTCFullYear();
  const refMonth = ref.getUTCMonth();
  const refDay = ref.getUTCDate();

  // 1. Format "HH:MM:SS" (log hari ini)
  let m = raw.match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (m) {
    let logMs = Date.UTC(refYear, refMonth, refDay, Number(m[1]), Number(m[2]), Number(m[3]));
    if (logMs - routerNowMs > 60 * 1000) {
      // Melewati tengah malam (misal log 23:59:00, jam sekarang 00:01:00)
      logMs -= 24 * 60 * 60 * 1000;
    }
    return routerNowMs - logMs;
  }

  // 2. Format "YYYY-MM-DD HH:MM:SS" (RouterOS v7)
  m = raw.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (m) {
    const logMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    return routerNowMs - logMs;
  }

  // 3. Format "mmm/dd/YYYY HH:MM:SS"
  m = raw.match(/^([a-z]{3})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (m && MONTHS_MAP[m[1]] !== undefined) {
    const logMs = Date.UTC(Number(m[3]), MONTHS_MAP[m[1]], Number(m[2]), Number(m[4]), Number(m[5]), Number(m[6]));
    return routerNowMs - logMs;
  }

  // 4. Format "mmm/dd HH:MM:SS"
  m = raw.match(/^([a-z]{3})\/(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (m && MONTHS_MAP[m[1]] !== undefined) {
    const mon = MONTHS_MAP[m[1]];
    let yr = refYear;
    if (mon > refMonth + 1) yr -= 1;
    const logMs = Date.UTC(yr, mon, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
    return routerNowMs - logMs;
  }

  return null;
}

/**
 * Mengonversi IP address menjadi format lisan ramah suara TTS
 */
function formatIpForSpeech(ip) {
  if (!ip) return 'tidak diketahui';
  const cleanIp = String(ip).replace(/^::ffff:/, '');
  return cleanIp.split('.').map(octet => octet.split('').join(' ')).join(' titik ');
}

class SecurityWatchdogService {
  /**
   * Cek apakah IP sedang dalam masa blokir sementara pada aplikasi web
   */
  isIpBlocked(rawIp) {
    const ip = String(rawIp || '').replace(/^::ffff:/, '').trim();
    if (!ip) return false;

    const unblockTime = blockedIps.get(ip);
    if (unblockTime) {
      if (Date.now() < unblockTime) {
        return true;
      } else {
        blockedIps.delete(ip);
      }
    }
    return false;
  }

  /**
   * Buka blokir IP aplikasi secara manual
   */
  unblockIp(rawIp) {
    const ip = String(rawIp || '').replace(/^::ffff:/, '').trim();
    if (!ip) return false;
    blockedIps.delete(ip);
    failedAttemptsByIp.delete(ip);
    return true;
  }

  /**
   * Mencatat percobaan login pada aplikasi (Admin / Kasir / Agent / Tech)
   */
  async recordAppLoginAttempt({ type = 'admin', username = '', ip: rawIp = '127.0.0.1', success = false, userAgent = '' }) {
    const ip = String(rawIp || '').replace(/^::ffff:/, '').trim();
    const now = Date.now();

    if (success) {
      failedAttemptsByIp.delete(ip);
      return { allowed: true };
    }

    let record = failedAttemptsByIp.get(ip);
    if (!record || (now - record.lastAttempt > WINDOW_MS)) {
      record = {
        ip,
        count: 1,
        firstAttempt: now,
        lastAttempt: now,
        usernames: new Set([username]),
        alerted: false
      };
    } else {
      record.count++;
      record.lastAttempt = now;
      if (username) record.usernames.add(username);
    }
    failedAttemptsByIp.set(ip, record);

    logger.warn(`[SecurityWatchdog] Login gagal ke ${type} dari IP ${ip} (Percobaan ke-${record.count}, target: ${username})`);
    auditTrail.logLoginFailed({ portal: type, username, ip, userAgent, reason: 'kredensial_salah' });

    const adminThreshold = Math.max(Number(getSetting('security_admin_threshold', APP_CRITICAL_THRESHOLD)) || APP_CRITICAL_THRESHOLD, 2);
    const autoBlockEnabled = require('../utils/backupSchedule').parseBooleanSetting(getSetting('security_auto_block_enabled', true), true); // Audit44 #2
    const shouldBlock = autoBlockEnabled;

    const alertKey = ip + ':' + type;
    const alertCooldownMs = 60 * 60 * 1000; // maks 1 alert/jam per IP+portal
    if (record.count >= adminThreshold && !record.alerted &&
        now - (appAlertCooldown.get(alertKey) || 0) >= alertCooldownMs) {
      record.alerted = true;
      appAlertCooldown.set(alertKey, now);
      if (shouldBlock) {
        blockedIps.set(ip, now + BLOCK_DURATION_MS);
      }

      const targetList = Array.from(record.usernames).filter(Boolean).join(', ') || 'admin';
      const ipSpoken = formatIpForSpeech(ip);

      const speechText = shouldBlock
        ? `Peringatan keamanan! Terdeteksi anomali percobaan login gagal berulang kali ke aplikasi ${type} dari alamat i pe ${ipSpoken}. Sistem telah memblokir sementara akses tersebut.`
        : `Peringatan keamanan! Terdeteksi anomali percobaan login gagal berulang kali ke aplikasi ${type} dari alamat i pe ${ipSpoken}. Mode pantau aktif tanpa blokir otomatis.`;
      
      soundboxSvc.queueSoundboxEvent({
        type: 'security_alert',
        title: 'PERINGATAN BRUTE FORCE APLIKASI',
        speechText: speechText,
        amount: 0,
        customerName: `IP: ${ip} (Target: ${targetList})`
      });
      const waMsg =
        (shouldBlock
          ? `🚨 *PERINGATAN KEAMANAN (BRUTE FORCE APLIKASI DIBLOKIR)*\n\n`
          : `⚠️ *PERINGATAN KEAMANAN (BRUTE FORCE APLIKASI TERDETEKSI - AUTO BLOCK OFF)*\n\n`) +
        `Sistem mendeteksi percobaan login gagal berulang kali ke portal *${type.toUpperCase()}*:\n` +
        `🌐 *Alamat IP:* \`${ip}\`\n` +
        `👤 *Target Username:* ${targetList}\n` +
        `📊 *Jumlah Kegagalan:* ${record.count} kali dalam 5 menit\n` +
        `⏱️ *Waktu:* ${new Date().toLocaleString('id-ID')}\n` +
        (shouldBlock
          ? `🛡️ *Status Tindakan:* IP telah diblokir sementara dari akses aplikasi selama 15 menit.\n\n`
          : `🛡️ *Status Tindakan:* Mode pantau, auto-block nonaktif; IP tidak diblokir.\n\n`) +
        `_Peringatan suara telah dibunyikan otomatis melalui Soundbox._`;

      this._notifyAppCritical(
        `login_failed:app:${type}:${ip}:${Math.floor(now / 3600000)}`,
        `Brute force portal ${type} dari IP ${ip}, target ${targetList}, ${record.count} kali gagal.`,
        waMsg, speechText);
      await this._notifyAdmin(waMsg, `login_failed:app:${type}:${ip}:${Math.floor(now / 3600000)}`);

      this._recordAudit({
        action: 'BRUTE_FORCE_BLOCKED',
        entity_type: 'app_login',
        entity_id: ip,
        details: {
          portal: type,
          failedCount: record.count,
          targets: Array.from(record.usernames),
          userAgent
        },
        ip_address: ip,
        user_agent: userAgent
      });
    }

    if (record.count >= adminThreshold && shouldBlock && !this.isIpBlocked(ip)) {
      // Alert boleh ditahan cooldown, blokir tetap jalan.
      blockedIps.set(ip, now + BLOCK_DURATION_MS);
    }
    return {
      allowed: !this.isIpBlocked(ip),
      attempts: record.count,
      remaining: Math.max(0, APP_CRITICAL_THRESHOLD - record.count)
    };
  }

  /**
   * Pastikan MikroTik memiliki aturan Drop Firewall Filter untuk BLACKLIST_BRUTEFORCE
   */
  async ensureFirewallDropRules(conn) {
    try {
      const filterMenu = conn.client.menu('/ip/firewall/filter');
      const filters = await filterMenu.get();

      // 1. Cek rule drop pada chain input
      const hasInputDrop = filters.some(f => 
        f.chain === 'input' && 
        f.action === 'drop' && 
        (f['src-address-list'] === 'BLACKLIST_BRUTEFORCE' || f.srcAddressList === 'BLACKLIST_BRUTEFORCE')
      );

      if (!hasInputDrop) {
        await filterMenu.add({
          chain: 'input',
          action: 'drop',
          srcAddressList: 'BLACKLIST_BRUTEFORCE',
          comment: 'AI_AUTO_DROP_BLACKLIST_BRUTEFORCE'
        }).catch(() => {});
        logger.info('[SecurityWatchdog] Ditambahkan filter drop input: BLACKLIST_BRUTEFORCE');
      }

      // 2. Cek rule drop pada chain forward
      const hasForwardDrop = filters.some(f => 
        f.chain === 'forward' && 
        f.action === 'drop' && 
        (f['src-address-list'] === 'BLACKLIST_BRUTEFORCE' || f.srcAddressList === 'BLACKLIST_BRUTEFORCE')
      );

      if (!hasForwardDrop) {
        await filterMenu.add({
          chain: 'forward',
          action: 'drop',
          srcAddressList: 'BLACKLIST_BRUTEFORCE',
          comment: 'AI_AUTO_FORWARD_DROP_BLACKLIST_BRUTEFORCE'
        }).catch(() => {});
        logger.info('[SecurityWatchdog] Ditambahkan filter drop forward: BLACKLIST_BRUTEFORCE');
      }
    } catch (err) {
      logger.warn(`[SecurityWatchdog] Gagal memastikan firewall filter drop: ${err.message}`);
    }
  }

  /**
   * Resolusi Alamat MAC dari Alamat IP (via Hotspot Host, DHCP Lease, atau ARP Table)
   */
  async resolveMacFromIp(conn, ip, logs = []) {
    if (!ip) return null;
    try {
      // 1. Cek tabel Hotspot Host
      const hostMenu = conn.client.menu('/ip/hotspot/host');
      const hosts = await hostMenu.get();
      const matchHost = hosts.find(h => h.address === ip);
      if (matchHost) {
        const mac = (matchHost['mac-address'] || matchHost.macAddress || '').toUpperCase();
        if (mac) return mac;
      }

      // 2. Cek tabel DHCP Server Lease
      const leaseMenu = conn.client.menu('/ip/dhcp-server/lease');
      const leases = await leaseMenu.get();
      const matchLease = leases.find(l => l.address === ip);
      if (matchLease) {
        const mac = (matchLease['mac-address'] || matchLease.macAddress || '').toUpperCase();
        if (mac) return mac;
      }

      // 3. Cek tabel ARP
      const arpMenu = conn.client.menu('/ip/arp');
      const arps = await arpMenu.get();
      const matchArp = arps.find(a => a.address === ip);
      if (matchArp) {
        const mac = (matchArp['mac-address'] || matchArp.macAddress || '').toUpperCase();
        if (mac) return mac;
      }

      // 4. Fallback scan dari log buffer DHCP (misal: "dhcp1 assigned 192.168.100.136 to CA:32:A4:EA:B1:78")
      if (Array.isArray(logs) && logs.length > 0) {
        for (let i = logs.length - 1; i >= 0; i--) {
          const m = logs[i].message || '';
          if (m.includes(ip) && (m.includes('assigned') || m.includes('deassigned') || m.includes('dhcp'))) {
            const macMatch = m.match(/([0-9a-fA-F]{2}[:-]){5}([0-9a-fA-F]{2})/);
            if (macMatch) return macMatch[0].toUpperCase();
          }
        }
      }

      // 5. Fallback dari riwayat audit_trail sebelumnya untuk IP ini
      try {
        const prevAudit = db.prepare("SELECT entity_id FROM audit_trail WHERE ip_address = ? AND action LIKE '%BRUTE_FORCE%' AND entity_id NOT LIKE '%no-mac' ORDER BY id DESC LIMIT 1").get(ip);
        if (prevAudit && prevAudit.entity_id) {
          const parts = prevAudit.entity_id.split(':');
          const possibleMac = parts.slice(2).join(':');
          if (/^([0-9a-fA-F]{2}[:-]){5}([0-9a-fA-F]{2})$/.test(possibleMac)) {
            return possibleMac.toUpperCase();
          }
        }
      } catch (_) {}
    } catch (err) {
      logger.warn(`[SecurityWatchdog] Gagal resolusi MAC dari IP ${ip}: ${err.message}`);
    }
    return null;
  }

  /**
   * Eksekusi Pemblokiran Otomatis pada Router MikroTik
   */
  async blockMikrotikTarget({ conn, routerId, routerName, ip, mac, reason, count, targets, service }) {
    const actionsTaken = [];
    let isNewlyBlocked = false;
    const targetsStr = Array.from(targets).slice(0, 3).join(', ') || 'unknown';

    // 1. Jika ada MAC Address (terutama kasus Hotspot Brute Force)
    if (mac) {
      const cleanMac = mac.toUpperCase();
      try {
        const ipBindingMenu = conn.client.menu('/ip/hotspot/ip-binding');
        const bindings = await ipBindingMenu.get();
        const existingBinding = bindings.find(b => {
          const m = (b['mac-address'] || b.macAddress || '').toUpperCase();
          return m === cleanMac;
        });

        if (!existingBinding) {
          try {
            await ipBindingMenu.add({
              macAddress: cleanMac,
              type: 'blocked',
              comment: `AI_BLOCKED: Hotspot Brute Force (${count}x gagal, ip: ${ip || '-'}, user: ${targetsStr})`
            });
            actionsTaken.push(`MAC ${cleanMac} dimasukkan ke Hotspot IP-Binding (type: blocked)`);
            isNewlyBlocked = true;
          } catch (addErr) {
            if (String(addErr.message || '').toLowerCase().includes('already exists')) {
              actionsTaken.push(`MAC ${cleanMac} sudah ada di Hotspot IP-Binding`);
            } else {
              throw addErr;
            }
          }
        } else if (existingBinding.type !== 'blocked') {
          await ipBindingMenu.set({
            type: 'blocked',
            comment: `AI_BLOCKED: Hotspot Brute Force (${count}x gagal, ip: ${ip || '-'}, user: ${targetsStr})`
          }, existingBinding['.id']);
          actionsTaken.push(`MAC ${cleanMac} diperbarui ke type: blocked di IP-Binding`);
          isNewlyBlocked = true;
        } else {
          actionsTaken.push(`MAC ${cleanMac} sudah berstatus blocked`);
        }
      } catch (err) {
        logger.error(`[SecurityWatchdog] Gagal blokir IP-Binding MAC ${cleanMac} di MikroTik ${routerName}: ${err.message}`);
        actionsTaken.push(`Error IP-Binding: ${err.message}`);
      }

      // Kick dari Hotspot Active
      try {
        const activeMenu = conn.client.menu('/ip/hotspot/active');
        const activeUsers = await activeMenu.get();
        for (const u of activeUsers) {
          const uMac = (u['mac-address'] || u.macAddress || '').toUpperCase();
          if (u.address === ip || uMac === cleanMac) {
            await activeMenu.remove(u['.id']).catch(() => {});
            actionsTaken.push(`Sesi Hotspot aktif user '${u.user}' diputus paksa`);
          }
        }
      } catch (err) {
        logger.warn(`[SecurityWatchdog] Gagal kick Hotspot Active di ${routerName}: ${err.message}`);
      }

      // Kick dari Hotspot Host
      try {
        const hostMenu = conn.client.menu('/ip/hotspot/host');
        const hosts = await hostMenu.get();
        for (const h of hosts) {
          const hMac = (h['mac-address'] || h.macAddress || '').toUpperCase();
          if (h.address === ip || hMac === cleanMac) {
            await hostMenu.remove(h['.id']).catch(() => {});
            actionsTaken.push(`Host Hotspot ${ip || cleanMac} dibersihkan`);
          }
        }
      } catch (err) {
        logger.warn(`[SecurityWatchdog] Gagal bersihkan Hotspot Host di ${routerName}: ${err.message}`);
      }
    }

    // 2. Blokir Alamat IP pada /ip firewall address-list (timeout 24 jam)
    if (ip && ip !== '127.0.0.1' && ip !== 'localhost') {
      try {
        const addrListMenu = conn.client.menu('/ip/firewall/address-list');
        const addrLists = await addrListMenu.get();
        const existingList = addrLists.find(a =>
          ['BLACKLIST_BRUTEFORCE', 'BLACKLIST_ANOMALY', 'Daftar blokir brute force'].includes(a.list) &&
          a.address === ip
        );

        if (!existingList) {
          await addrListMenu.add({
            list: 'BLACKLIST_BRUTEFORCE',
            address: ip,
            timeout: '1d',
            comment: `AI_BLOCKED: ${service.toUpperCase()} (${count}x gagal, user: ${targetsStr})`
          });
          actionsTaken.push(`IP ${ip} dimasukkan ke Firewall Address-List 'BLACKLIST_BRUTEFORCE' (timeout 1 hari)`);
          isNewlyBlocked = true;
        } else {
          actionsTaken.push(`IP ${ip} sudah terdaftar di Blacklist Firewall`);
        }

        // Pastikan filter drop aktif
        await this.ensureFirewallDropRules(conn);
      } catch (err) {
        logger.error(`[SecurityWatchdog] Gagal blokir Firewall Address-List IP ${ip} di MikroTik ${routerName}: ${err.message}`);
        actionsTaken.push(`Error Firewall Address-List: ${err.message}`);
      }
    }

    try { require('./mikrotikService').invalidateActiveSessionsMapCache(); } catch (_) {}
    return { actionsTaken, isNewlyBlocked };
  }

  /**
   * Buka Blokir IP atau MAC Address di MikroTik & Billing
   */
  async unblockMikrotikTarget({ target, routerId = null }) {
    // Audit36 #1: jujur gagal/tertahan. Error koneksi/baca/hapus
    // per router TIDAK ditelan jadi sukses; sukses hanya bila
    // semua router tujuan terbaca dan sasaran terverifikasi
    // sudah tidak ada sesudah penghapusan.
    if (!target) return { success: false, found: false, message: 'Target IP atau MAC address harus disebutkan.' };
    const cleanTarget = String(target).trim();
    const isMac = /^([0-9a-fA-F]{2}[:-]){5}([0-9a-fA-F]{2})$/.test(cleanTarget);
    const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(cleanTarget) &&
      cleanTarget.split('.').every((o) => Number(o) <= 255);
    if (!isMac && !isIp)
      return { success: false, found: false, message: 'Target bukan IP/MAC yang sah; tidak ada yang dibuka.' };
    const mt = require('./mikrotikService');
    let routers = [];
    try {
      if (routerId) {
        const r = db.prepare('SELECT id, name, host FROM routers WHERE id = ?').get(routerId);
        if (r) routers.push(r);
      } else {
        routers = db.prepare('SELECT id, name, host FROM routers WHERE is_active = 1').all() || [];
      }
    } catch (e) {
      return { success: false, found: false, held: true,
        message: 'Daftar router belum terbaca (' + String(e.message || e).slice(0, 120) + '); blokir belum dibuka.' };
    }
    const appWasBlocked = isIp && this.isIpBlocked(cleanTarget);
    if (routers.length === 0) {
      if (appWasBlocked) {
        this.unblockIp(cleanTarget);
        return { success: true, found: true, appUnblocked: true, unblockedDetails: ['Portal aplikasi'],
          message: 'Blokir portal aplikasi dibuka; tidak ada router MikroTik aktif yang perlu dibuka.' };
      }
      return { success: false, found: false, held: true,
        message: routerId ? 'Router tujuan tidak ditemukan; blokir belum dibuka.'
          : 'Tidak ditemukan router MikroTik yang aktif; blokir belum bisa dipastikan terbuka.' };
    }
    const unblockedDetails = [];
    const failedRouters = [];
    let foundAny = false;
    let checkedRouters = 0;
    const BLOCK_LISTS = ['BLACKLIST_BRUTEFORCE', 'BLACKLIST_ANOMALY', 'Daftar blokir brute force'];
    for (const r of routers) {
      let conn = null;
      try {
        conn = await mt.getConnection(r.id);
        if (!conn || !conn.client)
          throw new Error('koneksi MikroTik tidak tersedia');
        const matches = [];
        if (isMac) {
          const menu = conn.client.menu('/ip/hotspot/ip-binding');
          const bindings = await menu.get();
          if (!Array.isArray(bindings)) throw new Error('daftar IP-Binding tidak terbaca');
          for (const b of bindings) {
            const m = String(b['mac-address'] || b.macAddress || '').toUpperCase().replace(/-/g, ':');
            if (m === cleanTarget.toUpperCase().replace(/-/g, ':') && b.type === 'blocked')
              matches.push({ menu, id: b['.id'], label: `Router ${r.name}: blokir MAC dihapus dari Hotspot IP-Binding` });
          }
        } else {
          const addrMenu = conn.client.menu('/ip/firewall/address-list');
          const addrLists = await addrMenu.get();
          if (!Array.isArray(addrLists)) throw new Error('daftar address-list tidak terbaca');
          for (const a of addrLists) {
            if (a.address === cleanTarget && BLOCK_LISTS.includes(a.list))
              matches.push({ menu: addrMenu, id: a['.id'], label: `Router ${r.name}: IP dihapus dari Firewall Address-List` });
          }
          const bindMenu = conn.client.menu('/ip/hotspot/ip-binding');
          const bindings = await bindMenu.get();
          if (!Array.isArray(bindings)) throw new Error('daftar IP-Binding tidak terbaca');
          for (const b of bindings) {
            if (b.address === cleanTarget && b.type === 'blocked')
              matches.push({ menu: bindMenu, id: b['.id'], label: `Router ${r.name}: blokir IP dihapus dari Hotspot IP-Binding` });
          }
        }
        if (matches.length) foundAny = true;
        for (const m of matches) {
          await m.menu.remove(m.id); // error TIDAK ditelan
          unblockedDetails.push(m.label);
        }
        // Verifikasi ulang: sasaran harus sudah tidak ada.
        if (isMac) {
          const bindings = await conn.client.menu('/ip/hotspot/ip-binding').get();
          const still = (bindings || []).some((b) =>
            String(b['mac-address'] || b.macAddress || '').toUpperCase().replace(/-/g, ':') ===
              cleanTarget.toUpperCase().replace(/-/g, ':') && b.type === 'blocked');
          if (still) throw new Error('blokir MAC masih ada sesudah penghapusan');
        } else {
          const addrLists = await conn.client.menu('/ip/firewall/address-list').get();
          const bindings = await conn.client.menu('/ip/hotspot/ip-binding').get();
          const still = (addrLists || []).some((a) => a.address === cleanTarget && BLOCK_LISTS.includes(a.list)) ||
            (bindings || []).some((b) => b.address === cleanTarget && b.type === 'blocked');
          if (still) throw new Error('blokir IP masih ada sesudah penghapusan');
        }
        checkedRouters++;
      } catch (err) {
        failedRouters.push({ id: r.id, name: r.name,
          error: String(err.message || err).slice(0, 160) });
        logger.warn(`[SecurityWatchdog] Gagal unblock di router ${r.name}: ${err.message}`);
      } finally {
        try { mt.invalidateActiveSessionsMapCache(); } catch (_) {}
        if (conn && conn.api) { try { await conn.api.close(); } catch (_) {} }
      }
    }
    let appUnblocked = false;
    if (isIp && appWasBlocked) { this.unblockIp(cleanTarget); appUnblocked = true; }
    const partial = failedRouters.length > 0 && (unblockedDetails.length > 0 || appUnblocked);
    const success = failedRouters.length === 0;
    if (success && (foundAny || appUnblocked)) {
      this._recordAudit({
        action: 'SECURITY_TARGET_UNBLOCKED',
        entity_type: isMac ? 'mac_address' : 'ip_address',
        entity_id: cleanTarget,
        details: { target: cleanTarget, isMac, unblockedDetails, appUnblocked }
      });
    }
    if (!success) {
      return { success: false, found: foundAny, partial, held: !partial,
        failedRouters, checkedRouters, unblockedDetails, appUnblocked,
        message: (partial ? 'Buka blokir SEBAGIAN; ' : 'Buka blokir gagal/tertahan; ') +
          'router belum terbaca/gagal: ' +
          failedRouters.map((f) => f.name + ' (' + f.error + ')').join(', ') +
          '. Belum bisa dipastikan terbuka penuh, coba lagi.' };
    }
    if (!foundAny && !appUnblocked) {
      return { success: true, found: false, checkedRouters, unblockedDetails,
        message: 'Target tidak ditemukan dalam daftar blokir aktif di MikroTik (semua router terbaca), atau sudah tidak diblokir.' };
    }
    return { success: true, found: true, checkedRouters, unblockedDetails, appUnblocked,
      message: 'Berhasil membuka blokir:\n' +
        [...unblockedDetails, ...(appUnblocked ? ['Portal aplikasi: blokir IP dibuka'] : [])]
          .map((d) => '• ' + d).join('\n') };
  }

  /**
   * Pindai log MikroTik untuk mendeteksi brute-force:
   * A. Hotspot login brute-force (acak user/voucher gagal berulang kali)
   * B. Admin management brute-force (Winbox, SSH, Telnet, API, Web, FTP)
   * Dan langsung eksekusi penindakan (Auto-Block) serta kirim notifikasi siaga.
   */
  async scanMikrotikLoginFailures(options = {}) {
    const isManualTrigger = Boolean(options.manual);
    const summary = {
      scannedRouters: 0,
      totalFailuresFound: 0,
      threatsDetected: [],
      blockedCount: 0
    };

    try {
      const mt = require('./mikrotikService');
      const routers = db.prepare("SELECT id, name, host FROM routers WHERE is_active = 1").all() || [];
      const autoBlockEnabled = require('../utils/backupSchedule').parseBooleanSetting(getSetting('security_auto_block_enabled', true), true); // Audit44 #2
      const hotspotThreshold = Math.max(Number(getSetting('security_hotspot_threshold', 5)) || 5, 2);
      const adminThreshold = Math.max(Number(getSetting('security_admin_threshold', 5)) || 5, 2);

      for (const r of routers) {
        summary.scannedRouters++;
        try {
          const conn = await mt.getConnection(r.id);
          if (!conn || !conn.client) continue;

          // Ambil jam router & log dari MikroTik agar hanya memproses log baru (5 menit terakhir)
          let routerClock = null;
          try {
            const clocks = await conn.client.menu('/system/clock').get();
            if (Array.isArray(clocks) && clocks.length > 0) routerClock = clocks[0];
          } catch (_) {}
          const routerNowMs = parseMikrotikClockMs(routerClock);

          const logs = await conn.client.menu('/log').get();
          if (!Array.isArray(logs) || logs.length === 0) {
            await conn.api.close().catch(() => {});
            continue;
          }

          let processedSet = processedLogIdsByRouter.get(r.id);
          if (!processedSet) {
            processedSet = new Set();
            processedLogIdsByRouter.set(r.id, processedSet);
          }

          // Filter log kegagalan login HANYA dalam jendela waktu sekarang (WINDOW_MS = 5 menit)
          const failures = [];
          for (const l of logs) {
            const logId = l['.id'] || l.id;
            if (!isManualTrigger && processedSet.has(logId)) continue;
            processedSet.add(logId);

            // Abaikan log lama dari buffer 2000+ baris MikroTik (misal setelah restart atau scan manual)
            const logAgeMs = getMikrotikLogAgeMs(l.time, routerNowMs);
            if (logAgeMs !== null && (logAgeMs > WINDOW_MS || logAgeMs < -120000)) {
              continue;
            }

            const msg = String(l.message || '');
            const lowerMsg = msg.toLowerCase();
            const topics = String(l.topics || '').toLowerCase();

            const isFail = lowerMsg.includes('login failure') || 
                           lowerMsg.includes('login failed') || 
                           (lowerMsg.includes('failure') && lowerMsg.includes('user'));

            if (isFail) {
              failures.push({ ...l, topicsRaw: topics });
            }
          }

          // Batasi ukuran set agar tidak bocor memori (pertahankan 3000 ID terakhir > ukuran buffer 2000 log)
          if (processedSet.size > 5000) {
            const arr = Array.from(processedSet);
            processedSet = new Set(arr.slice(-3000));
            processedLogIdsByRouter.set(r.id, processedSet);
          }

          if (failures.length === 0) {
            await conn.api.close().catch(() => {});
            continue;
          }

          summary.totalFailuresFound += failures.length;

          // Kelompokkan kegagalan berdasarkan IP penyerang
          const failuresByIp = new Map();

          for (const f of failures) {
            const msg = f.message || '';
            const lowerMsg = msg.toLowerCase();
            const topics = f.topicsRaw || '';

            // 1. Coba regex Admin Login Failure:
            // "login failure for user admin from 192.168.1.50 via winbox"
            const adminMatch = msg.match(/login failure for user\s+(\S+)\s+from\s+([0-9a-fA-F.:]+)(?:\s+via\s+(\S+))?/i) ||
                               msg.match(/failure.*user\s+(\S+).*from\s+([0-9a-fA-F.:]+)(?:\s+via\s+(\S+))?/i);

            if (adminMatch) {
              const targetUser = adminMatch[1] || 'unknown';
              const attackerIp = String(adminMatch[2] || '').replace(/^::ffff:/, '').trim();
              const service = adminMatch[3] || 'winbox/ssh';

              if (attackerIp && attackerIp !== '127.0.0.1' && attackerIp !== 'localhost') {
                if (!failuresByIp.has(attackerIp)) {
                  failuresByIp.set(attackerIp, {
                    type: 'admin',
                    count: 1,
                    targets: new Set([targetUser]),
                    service: service.toLowerCase(),
                    reasons: new Set(['password_salah']),
                    routerId: r.id,
                    routerName: r.name,
                    routerHost: r.host
                  });
                } else {
                  const item = failuresByIp.get(attackerIp);
                  item.count++;
                  item.targets.add(targetUser);
                }
              }
              continue;
            }

            // 2. Coba regex Hotspot Login Failure:
            // "->: 99285 (192.168.100.242): login failed: invalid username or password"
            // "yogi55 (192.168.100.88): login failed: invalid username or password"
            const isHotspotTopic = topics.includes('hotspot') || lowerMsg.includes('hotspot');

            if (isHotspotTopic || lowerMsg.includes('login failed')) {
              // 2a. ABAIKAN aktivitas normal / cache / relogin / limit sesi (BUKAN brute force):
              const isBenignHotspot = 
                lowerMsg.includes('no more sessions') ||
                lowerMsg.includes('already authorizing') ||
                lowerMsg.includes('mac-cookie') ||
                lowerMsg.includes('cookie') ||
                lowerMsg.includes('session limit') ||
                lowerMsg.includes('uptime limit') ||
                lowerMsg.includes('traffic limit') ||
                lowerMsg.includes('logged in') ||
                lowerMsg.includes('logged out');

              if (isBenignHotspot) {
                // Abaikan aktivitas normal user
                continue;
              }

              // 2b. HANYA proses jika kegagalan karena kredensial salah / user tidak ditemukan
              const isCredentialFailure = 
                lowerMsg.includes('invalid username or password') ||
                lowerMsg.includes('user not found') ||
                lowerMsg.includes('invalid password') ||
                lowerMsg.includes('cannot find user') ||
                lowerMsg.includes('wrong password') ||
                lowerMsg.includes('authentication failed') ||
                lowerMsg.includes('bad username') ||
                lowerMsg.includes('invalid user');

              if (!isCredentialFailure) {
                // Bukan kesalahan username/password, abaikan
                continue;
              }

              const hotspotMatch = msg.match(/(?:->:\s*)?(\S+)\s*\(([0-9a-fA-F.:]+)\):\s*login failed:\s*(.+)/i) ||
                                   msg.match(/login failed:\s*(?:user\s+(\S+)\s+)?(?:from\s+)?([0-9a-fA-F.:]+)?(?:\s*\((.+)\))?/i);

              let targetUser = 'voucher-hotspot';
              let attackerIp = '';
              let reason = 'invalid username or password';

              if (hotspotMatch) {
                targetUser = hotspotMatch[1] || 'voucher-hotspot';
                attackerIp = String(hotspotMatch[2] || '').replace(/^::ffff:/, '').trim();
                reason = hotspotMatch[3] || 'invalid username or password';
              } else {
                const ipInParen = msg.match(/\(([0-9a-fA-F.:]+)\)/);
                if (ipInParen) attackerIp = ipInParen[1];
              }

              // Bersihkan format username dari karakter sisa regex
              targetUser = targetUser.replace(/^[->:\s]+/, '').replace(/[:\s]+$/, '').trim();

              if (attackerIp && attackerIp !== '127.0.0.1' && attackerIp !== 'localhost') {
                if (!failuresByIp.has(attackerIp)) {
                  failuresByIp.set(attackerIp, {
                    type: 'hotspot',
                    count: 1,
                    targets: new Set([targetUser]),
                    service: 'hotspot',
                    reasons: new Set([reason]),
                    routerId: r.id,
                    routerName: r.name,
                    routerHost: r.host
                  });
                } else {
                  const item = failuresByIp.get(attackerIp);
                  item.count++;
                  item.targets.add(targetUser);
                  item.reasons.add(reason);
                }
              }
            }
          }

          // Bersihkan entri jendela waktu (rolling 5 menit) yang sudah kedaluwarsa
          const now = Date.now();
          for (const [wKey, wVal] of mikrotikFailureWindow.entries()) {
            if (now - wVal.lastAttempt > WINDOW_MS) {
              mikrotikFailureWindow.delete(wKey);
            }
          }

          // Gabungkan ke rolling window (untuk scan terjadwal) agar percobaan gagal
          // yang terpotong batas cron 2 menit tetap terakumulasi dalam jendela 5 menit
          const evaluatedFailures = new Map();
          if (isManualTrigger) {
            for (const [attackerIp, data] of failuresByIp.entries()) {
              evaluatedFailures.set(attackerIp, data);
            }
          } else {
            for (const [attackerIp, data] of failuresByIp.entries()) {
              const windowKey = `${r.id}:${data.type}:${attackerIp}`;
              let existing = mikrotikFailureWindow.get(windowKey);
              if (!existing || (now - existing.lastAttempt > WINDOW_MS)) {
                existing = {
                  type: data.type,
                  count: data.count,
                  targets: new Set(data.targets),
                  service: data.service,
                  reasons: new Set(data.reasons),
                  routerId: r.id,
                  routerName: r.name,
                  routerHost: r.host,
                  firstAttempt: now,
                  lastAttempt: now
                };
              } else {
                existing.count += data.count;
                for (const t of data.targets) existing.targets.add(t);
                for (const rs of data.reasons) existing.reasons.add(rs);
                existing.lastAttempt = now;
              }
              mikrotikFailureWindow.set(windowKey, existing);
              evaluatedFailures.set(attackerIp, existing);
            }
          }

          // Periksa setiap IP yang melampaui kriteria serangan brute force
          for (const [attackerIp, data] of evaluatedFailures.entries()) {
            let isThreat = false;
            let threatReason = '';

            if (data.type === 'admin') {
              // Serangan Admin Management (Winbox, SSH, Telnet, API, WebFig): adminThreshold gagal
              if (data.count >= adminThreshold) {
                isThreat = true;
                threatReason = `Brute force login admin (${data.service.toUpperCase()}) sebanyak ${data.count}x percobaan`;
              }
            } else if (data.type === 'hotspot') {
              // Serangan Hotspot Brute Force:
              // 1. Tebak voucher acak (minDistinctUsers berbeda & minAttempts gagal dalam 5 menit)
              // 2. Spam/brute-force 1-2 user berulang kali (>= singleUserThreshold dalam 5 menit)
              const distinctUsersCount = data.targets.size;
              const minDistinctUsers = Math.max(Number(getSetting('security_hotspot_distinct_users', 3)) || 3, 2);
              const minAttempts = hotspotThreshold;
              const singleUserThreshold = Math.max(Number(getSetting('security_hotspot_single_user_threshold', Math.max(minAttempts * 2, 10))) || 10, minAttempts);

              if (distinctUsersCount >= minDistinctUsers && data.count >= minAttempts) {
                isThreat = true;
                threatReason = `Mencoba login Hotspot acak dengan ${distinctUsersCount} user/voucher berbeda (${data.count}x gagal)`;
              } else if (data.count >= singleUserThreshold) {
                isThreat = true;
                threatReason = `Brute force login Hotspot berulang pada ${distinctUsersCount} user (${data.count}x gagal dalam 5 menit)`;
              } else {
                // Jika masih di bawah batas wajar (misal salah ketik / cache peramban beberapa kali),
                // catat di jendela waktu 5 menit dan tunggu jika terus berulang.
                logger.info(`[SecurityWatchdog] IP ${attackerIp} dipantau (${data.count}/${singleUserThreshold}x, ${distinctUsersCount} user: ${Array.from(data.targets).join(', ')}), belum mencapai ambang blokir.`);
              }
            }

            if (isThreat) {
              if (!isManualTrigger) {
                mikrotikFailureWindow.delete(`${r.id}:${data.type}:${attackerIp}`);
              }
              const cacheKey = `${r.id}:${attackerIp}`;
              const lastAlert = mikrotikAlertCache.get(cacheKey) || 0;

              // Resolusi Alamat MAC
              const macAddress = await this.resolveMacFromIp(conn, attackerIp, logs);
              const targetsStr = Array.from(data.targets).join(', ');
              const reasonsStr = Array.from(data.reasons).join('; ') || 'invalid credential';

              summary.threatsDetected.push({
                router: r.name,
                ip: attackerIp,
                mac: macAddress || '-',
                type: data.type,
                service: data.service,
                count: data.count,
                targets: targetsStr
              });

              // Eksekusi Pemblokiran Otomatis di MikroTik jika diaktifkan
              let actionResults = [];
              let isNewlyBlocked = false;
              if (autoBlockEnabled) {
                const blockRes = await this.blockMikrotikTarget({
                  conn,
                  routerId: r.id,
                  routerName: r.name,
                  ip: attackerIp,
                  mac: macAddress,
                  reason: reasonsStr,
                  count: data.count,
                  targets: data.targets,
                  service: data.service
                });
                actionResults = blockRes.actionsTaken || [];
                isNewlyBlocked = blockRes.isNewlyBlocked || false;
                if (isNewlyBlocked) summary.blockedCount++;
              }

              // DEDUKLIKASI PINTAR: Cek apakah target ini sudah pernah di-alert dalam 6 jam terakhir
              const hasRecentAlertInDb = db.prepare(`
                SELECT id FROM audit_trail 
                WHERE (ip_address = ? OR entity_id LIKE '%' || ? || '%')
                  AND action LIKE '%BRUTE_FORCE%' 
                  AND created_at >= datetime('now', '-6 hours')
                LIMIT 1
              `).get(attackerIp, attackerIp);

              const isDuplicate = !isNewlyBlocked && (hasRecentAlertInDb || (now - lastAlert <= 6 * 60 * 60 * 1000));
              if (isDuplicate) {
                logger.info(`[SecurityWatchdog] Target ${attackerIp} sudah berstatus terblokir di MikroTik dan alert sudah terkirim sebelumnya. Melewati pengiriman ulang alert Telegram.`);
                continue;
              }

              // Catat waktu alert
              if (now - lastAlert > 15 * 60 * 1000 || isNewlyBlocked) {
                mikrotikAlertCache.set(cacheKey, now);

                const ipSpoken = formatIpForSpeech(attackerIp);
                logger.warn(`[SecurityWatchdog] Terdeteksi brute-force ${data.type.toUpperCase()} di '${r.name}' dari ${attackerIp} (MAC: ${macAddress || '-'}, ${data.count}x via ${data.service})`);

                // 1. ANNOUNCEMENT VOICE VIA SOUNDBOX (SPEAKER KASIR / ADMIN)
                const attackTypeLabel = data.type === 'hotspot' ? 'hotspot voucher' : `admin ${data.service}`;
                const speechText = autoBlockEnabled && actionResults.some((a) => /dimasukkan ke|sudah berstatus blocked|sudah terdaftar/i.test(a)) && !actionResults.some((a) => /^Error /i.test(a))
                  ? `Peringatan darurat! Terdeteksi serangan brute force login ${attackTypeLabel} pada router MikroTik ${r.name} dari alamat i pe ${ipSpoken}. Sistem telah memblokir akses tersebut secara otomatis.`
                  : `Peringatan siaga! Terdeteksi aktivitas brute force login ${attackTypeLabel} pada router MikroTik ${r.name} dari alamat i pe ${ipSpoken}. Pemblokiran otomatis saat ini dinonaktifkan.`;
                
                soundboxSvc.queueSoundboxEvent({
                  type: 'security_alert',
                  title: `PERINGATAN BRUTE FORCE ${data.type.toUpperCase()}`,
                  speechText: speechText,
                  amount: 0,
                  customerName: `Router: ${r.name} | IP: ${attackerIp} | MAC: ${macAddress || '-'}`
                });
                // 2. KIRIM NOTIFIKASI SIAGA KE TELEGRAM ADMIN & WHATSAPP
                // Audit36 #13: header/tips mengikuti bukti blokir
                // nyata, bukan sekadar saklar auto-block. Error
                // IP-Binding/Firewall = belum terbukti terblokir.
                const blockProven = Boolean(autoBlockEnabled) &&
                  actionResults.some((a) => /dimasukkan ke|sudah berstatus blocked|sudah terdaftar|sudah ada di Hotspot/i.test(a)) &&
                  !actionResults.some((a) => /^Error /i.test(a));
                const actionListText = autoBlockEnabled && actionResults.length > 0
                  ? actionResults.map(a => (/^Error /i.test(a) ? `• ❌ ${a}` : `• ✅ ${a}`)).join('\n')
                  : '• ⚠️ Auto-block dinonaktifkan di pengaturan (Hanya pantau & notifikasi, target tidak diblokir).';

                const alertHeader = blockProven
                  ? `🚨 *PERINGATAN KEAMANAN (BRUTE FORCE DIBLOKIR OTOMATIS)*`
                  : autoBlockEnabled
                    ? `⚠️ *PERINGATAN KEAMANAN (BRUTE FORCE TERDETEKSI - BLOKIR BELUM TERBUKTI)*`
                    : `⚠️ *PERINGATAN KEAMANAN (BRUTE FORCE TERDETEKSI - AUTO BLOCK OFF)*`;

                const alertTip = blockProven
                  ? `_💡 Tips Admin: balas pesan WhatsApp ini ketik BUKA untuk membuka blokir._`
                  : autoBlockEnabled
                    ? `_💡 Tips Admin: blokir otomatis belum terbukti berhasil; periksa MikroTik sebelum menganggap target terblokir._`
                    : `_💡 Tips Admin: Auto-block sedang nonaktif. Jika ingin memblokirnya manual, chat bot: "Blokir IP ${attackerIp}". Untuk mengaktifkan kembali blokir otomatis, chat: "Aktifkan auto block"._`;

                const alertMessage = 
                  `${alertHeader}\n\n` +
                  `Sistem mendeteksi aktivitas mencurigakan pada Router *${r.name}* (${r.host}):\n\n` +
                  `🛡️ *Kategori Serangan:* ${data.type === 'hotspot' ? '🔥 Hotspot Login Brute Force' : '⚠️ Admin Management Brute Force'}\n` +
                  `🌐 *Alamat IP Penyerang:* \`${attackerIp}\`\n` +
                  `📱 *Alamat MAC:* \`${macAddress || '(Tidak terdeteksi)'}\`\n` +
                  `🔌 *Layanan:* ${data.service.toUpperCase()}\n` +
                  `👤 *Target User / Voucher:* \`${targetsStr.slice(0, 100)}\`\n` +
                  `📊 *Jumlah Percobaan Gagal:* *${data.count} kali*\n` +
                  `⏱️ *Waktu Deteksi:* ${new Date().toLocaleString('id-ID')}\n\n` +
                  `*Status Tindakan:*\n${actionListText}\n\n` +
                  alertTip;

                this._notifyAppCritical(
                  `login_failed:mikrotik:${r.id}:${data.type}:${data.service}:${attackerIp}:${Math.floor(now / 21600000)}`,
                  `Brute force ${data.type} ${data.service} di router ${r.name} dari IP ${attackerIp}, ${data.count} kali gagal.`,
                  alertMessage, speechText);
                await this._notifyAdmin(alertMessage, `login_failed:mikrotik:${r.id}:${data.type}:${data.service}:${attackerIp}:${Math.floor(now / 21600000)}`);

                // 3. CATAT KE AUDIT TRAIL
                this._recordAudit({
                  action: autoBlockEnabled 
                    ? (data.type === 'hotspot' ? 'HOTSPOT_BRUTE_FORCE_BLOCKED' : 'ROUTER_BRUTE_FORCE_BLOCKED')
                    : (data.type === 'hotspot' ? 'HOTSPOT_BRUTE_FORCE_DETECTED' : 'ROUTER_BRUTE_FORCE_DETECTED'),
                  entity_type: 'mikrotik_intrusion',
                  entity_id: `${r.name}:${attackerIp}:${macAddress || 'no-mac'}`,
                  details: {
                    router: r.name,
                    routerHost: r.host,
                    attackerIp,
                    macAddress,
                    attackType: data.type,
                    service: data.service,
                    count: data.count,
                    targets: Array.from(data.targets),
                    autoBlockEnabled,
                    actionsTaken: actionResults
                  },
                  ip_address: attackerIp
                });
              }
            }
          }

          await conn.api.close().catch(() => {});
        } catch (err) {
          logger.warn(`[SecurityWatchdog] Scan router ${r.name} error: ${err.message}`);
        }
      }
    } catch (e) {
      logger.error(`[SecurityWatchdog] Scan MikroTik failures fatal: ${e.message}`);
    }

    return summary;
  }

  /**
   * Ringkasan status keamanan dan daftar blokir aktif di MikroTik & Billing
   */
  async getDetailedSecurityStatus() {
    const mt = require('./mikrotikService');
    const routers = db.prepare("SELECT id, name, host FROM routers WHERE is_active = 1").all() || [];

    const mikrotikBlockedIps = [];
    const mikrotikBlockedMacs = [];
    // Audit36 #1: router gagal/tidak terbaca dicatat; daftar
    // kosong karena gagal BUKAN berarti aman/tidak ada blokir.
    const failedRouters = [];
    let checkedRouters = 0;

    for (const r of routers) {
      try {
        const conn = await mt.getConnection(r.id);
        if (!conn || !conn.client) throw new Error('koneksi MikroTik tidak tersedia');

        // Ambil IP address-list yang diblokir
        const addrListMenu = conn.client.menu('/ip/firewall/address-list');
        const addrLists = await addrListMenu.get();
        for (const a of addrLists) {
          if (['BLACKLIST_BRUTEFORCE', 'BLACKLIST_ANOMALY', 'Daftar blokir brute force'].includes(a.list)) {
            mikrotikBlockedIps.push({
              routerId: r.id,
              router: r.name,
              address: a.address,
              list: a.list,
              timeout: a.timeout || '-',
              comment: a.comment || '-'
            });
          }
        }

        // Ambil MAC IP-Binding yang diblokir
        const ipBindingMenu = conn.client.menu('/ip/hotspot/ip-binding');
        const bindings = await ipBindingMenu.get();
        for (const b of bindings) {
          if (b.type === 'blocked') {
            mikrotikBlockedMacs.push({
              routerId: r.id,
              router: r.name,
              mac: (b['mac-address'] || b.macAddress || '-').toUpperCase(),
              address: b.address || '-',
              comment: b.comment || '-'
            });
          }
        }

        checkedRouters++;
        await conn.api.close().catch(() => {});
      } catch (err) {
        failedRouters.push({ id: r.id, name: r.name,
          error: String(err.message || err).slice(0, 160) });
        logger.warn(`[SecurityWatchdog] Gagal get status blokir router ${r.name}: ${err.message}`);
      }
    }

    // App login blocked IPs
    const appBlocked = [];
    const now = Date.now();
    for (const [ip, unblockTime] of blockedIps.entries()) {
      if (now < unblockTime) {
        appBlocked.push({ ip, remainingSeconds: Math.ceil((unblockTime - now) / 1000) });
      }
    }

    // Audit trail terbaru
    let recentAlerts = [];
    try {
      recentAlerts = (db.prepare(`
        SELECT * FROM audit_trail
        WHERE action LIKE '%BRUTE_FORCE%'
        ORDER BY id DESC LIMIT 15
      `).all() || []).map((row) => {
        let detail = '';
        try {
          const parsed = JSON.parse(row.details || '{}');
          detail = parsed.message || [parsed.portal ? 'Portal ' + parsed.portal : '',
            parsed.ip_address || row.ip_address ? 'IP ' + (parsed.ip_address || row.ip_address) : '',
            parsed.count ? parsed.count + ' kali gagal' : ''].filter(Boolean).join(' • ');
        } catch (_) { detail = String(row.details || ''); }
        const raw = String(row.created_at || '');
        const instant = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(' ', 'T') + 'Z' : raw);
        const when = isNaN(instant.getTime()) ? raw : instant.toLocaleString('id-ID', {
          timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric',
          hour: '2-digit', minute: '2-digit', hour12: false }) + ' WIB';
        const action = ({ HOTSPOT_BRUTE_FORCE_BLOCKED: 'Brute force hotspot diblokir',
          ROUTER_BRUTE_FORCE_BLOCKED: 'Brute force router diblokir',
          BRUTE_FORCE_BLOCKED: 'Brute force diblokir' })[row.action] ||
          String(row.action || '').replace(/_/g, ' ').toLowerCase();
        return { ...row, created_at_label: when, action_label: action, details_label: detail };
      });
    } catch (_) {}

    const partial = failedRouters.length > 0 || routers.length === 0;
    return {
      status: (mikrotikBlockedIps.length > 0 || mikrotikBlockedMacs.length > 0 || appBlocked.length > 0)
        ? 'guarded' : partial ? 'unknown' : 'secure',
      partial, complete: !partial,
      failedRouters, checkedRouters, routersTotal: routers.length,
      policy: {
        autoBlockEnabled: require('../utils/backupSchedule').parseBooleanSetting(getSetting('security_auto_block_enabled', true), true), // Audit44 #2
        hotspotThreshold: Math.max(Number(getSetting('security_hotspot_threshold', 5)) || 5, 2),
        adminThreshold: Math.max(Number(getSetting('security_admin_threshold', 5)) || 5, 2),
        hotspotDistinctUsers: Math.max(Number(getSetting('security_hotspot_distinct_users', 3)) || 3, 2)
      },
      appBlockedIps: appBlocked,
      mikrotikBlockedIps,
      mikrotikBlockedMacs,
      recentAlerts,
      timestamp: new Date().toISOString()
    };
  }

  /** Satu notifikasi aplikasi kritis per insiden (Admin+Teknisi, kasir tersaring). */
  _notifyAppCritical(dedupeKey, body, telegramText, speechText) {
    try {
      require('./adminNotifyService').notify({
        dedupeKey, telegramDedupeKey: `brute-force:${dedupeKey}`,
        type: 'login_failed', severity: 'critical', immediate: true,
        title: '🚨 Login gagal / brute force', body,
        // Teks suara SAMA PERSIS dengan soundbox: APK mengklaim
        // suara per hash insiden, jadi admin tidak mendengar
        // peringatan brute-force yang sama dua kali.
        speech: speechText || 'Peringatan keamanan. Terdeteksi percobaan login gagal atau brute force.',
        payload: { incidentKey: dedupeKey },
        // Teks detail yang sama dengan WA/Telegram watchdog, agar
        // salinan generik tidak menang dedupe dan detail hilang.
        telegramText: telegramText || undefined
      });
    } catch (err) {
      logger.warn(`[SecurityWatchdog] Notifikasi aplikasi gagal: ${err.message}`);
    }
  }

  /**
   * Semua penerima WhatsApp peringatan keamanan: seluruh nomor admin
   * terdaftar (whatsapp_admin_numbers + legacy + admin/company phone)
   * dan seluruh teknisi aktif. Nomor sama hanya muncul sekali.
   */
  _securityAlertRecipients() {
    let technicians = [];
    try {
      technicians = db.prepare(
        "SELECT phone, is_active FROM technicians WHERE LOWER(TRIM(COALESCE(is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t') AND phone IS NOT NULL AND TRIM(phone) <> ''"
      ).all() || [];
    } catch (err) {
      logger.warn(`[SecurityWatchdog] Gagal membaca nomor teknisi aktif: ${err.message}`);
    }
    const groups = collectSecurityAlertRecipients({
      adminNumbers: getSetting('whatsapp_admin_numbers', []),
      legacyAdminNumbers: getSetting('admins', []),
      adminPhone: getSetting('admin_phone', ''),
      companyPhone: getSetting('company_phone', ''),
      technicians
    });
    // Nomor kasir aktif tidak menerima brute force, kecuali nomor yang
    // sama memang terdaftar eksplisit sebagai admin/teknisi aktif.
    try {
      const { normalizeSecurityPhone } = require('../utils/securityAlertRecipients');
      const explicit = new Set([...groups.adminRecipients, ...groups.technicianRecipients]);
      // company_phone bukan bukti admin eksplisit bila itu nomor kasir.
      const company = normalizeSecurityPhone(getSetting('company_phone', ''));
      const cashierPhones = new Set(
        (db.prepare("SELECT phone FROM cashiers WHERE is_active = 1 AND phone IS NOT NULL AND TRIM(phone) <> ''").all() || [])
          .map((c) => normalizeSecurityPhone(c.phone)).filter(Boolean));
      groups.recipients = groups.recipients.filter((phone) =>
        !(cashierPhones.has(phone) && phone === company &&
          !groups.technicianRecipients.includes(phone) &&
          !(getSetting('whatsapp_admin_numbers', []) || []).some((n) => normalizeSecurityPhone(n) === phone)));
    } catch (err) {
      logger.warn(`[SecurityWatchdog] Gagal menyaring nomor kasir: ${err.message}`);
    }
    return groups;
  }

  /**
   * Helper: Brute-force adalah pengecualian WA internal (Imam 22 Des):
   * kirim ke Telegram Admin & WhatsApp semua admin termasuk teknisi aktif. Kegagalan satu nomor tidak menghentikan
   * pengiriman ke nomor berikutnya.
   */
  async _notifyAdmin(message, dedupeKey = '') {
    const result = {
      telegramSent: false,
      whatsappRecipients: 0,
      whatsappAdminRecipients: 0,
      whatsappTechnicianRecipients: 0,
      whatsappSent: 0,
      whatsappFailed: 0
    };
    try {
      // 1. Telegram Admin Bot
      // Imam: semua notifikasi Telegram harus ada; toggle kategori
      // lama tidak menyembunyikan brute-force. WA tetap pengecualian.
      try {
        const { sendAdminMessage } = require('./telegramBot');
        if (typeof sendAdminMessage === 'function') {
          result.telegramSent = Boolean(await sendAdminMessage(message,
            { type: 'brute_force', severity: 'critical',
              dedupeKey: dedupeKey ? `brute-force:${dedupeKey}` : undefined }));
          if (result.telegramSent) logger.info('[SecurityWatchdog] Notifikasi siaga terkirim ke Telegram Admin');
        }
      } catch (err) {
        logger.warn(`[SecurityWatchdog] Gagal kirim notifikasi Telegram: ${err.message}`);
      }

      // 2. WhatsApp ke SEMUA nomor admin + teknisi aktif.
      // sendWA sendiri memilih gateway Baileys/Fonnte/Meta dan mengembalikan
      // false bila belum terhubung; jangan batasi hanya Baileys "open".
      const groups = this._securityAlertRecipients();
      result.whatsappRecipients = groups.recipients.length;
      result.whatsappAdminRecipients = groups.adminRecipients.length;
      result.whatsappTechnicianRecipients = groups.technicianRecipients.length;
      if (!groups.recipients.length) {
        logger.warn('[SecurityWatchdog] Tidak ada nomor admin/teknisi aktif untuk peringatan WhatsApp');
        return result;
      }

      const { sendWA } = await import('./whatsappBot.mjs');
      for (const phone of groups.recipients) {
        try {
          const ok = await sendWA(phone, message, { spintax: false, category: 'alert',
            recipientRole: groups.adminRecipients.includes(phone) ? 'admin' : 'teknisi' });
          if (ok) result.whatsappSent++;
          else result.whatsappFailed++;
        } catch (err) {
          result.whatsappFailed++;
          logger.warn(`[SecurityWatchdog] Gagal kirim peringatan WhatsApp ke satu penerima: ${err.message}`);
        }
      }
      logger.info(
        `[SecurityWatchdog] Peringatan WhatsApp terkirim ${result.whatsappSent}/${result.whatsappRecipients} ` +
        `penerima (${result.whatsappAdminRecipients} admin, ${result.whatsappTechnicianRecipients} teknisi aktif, anti-dobel)`
      );
    } catch (err) {
      logger.warn(`[SecurityWatchdog] Gagal kirim notifikasi siaga: ${err.message}`);
    }
    return result;
  }

  /**
   * Helper: Catat audit log
   */
  _recordAudit({ action, entity_type, entity_id, details, ip_address, user_agent }) {
    try {
      const audit = require('./auditTrailService');
      if (audit && typeof audit.logAuditTrail === 'function') {
        audit.logAuditTrail({
          action,
          entity_type,
          entity_id,
          actor_type: 'system',
          actor_id: 'security-watchdog',
          actor_name: 'AI Security Watchdog',
          details,
          ip_address,
          user_agent
        });
      }
    } catch (_) {}
  }
}

const securityWatchdogService = new SecurityWatchdogService();
module.exports = securityWatchdogService;
