'use strict';

/**
 * Smart Outage Watchdog — hanya gangguan massal NYATA terverifikasi.
 *
 * Anti notifikasi palsu/spam:
 * - Query sesi PPPoE MikroTik gagal/basi != pelanggan offline.
 * - Pelanggan tanpa username PPPoE, status isolir/nonaktif, router
 *   penugasan belum terverifikasi, atau modem ACS masih online tidak
 *   dihitung offline.
 * - Kandidat ODP wajib >=3 pelanggan dan >=60% eligible offline,
 *   sekurang-kurangnya 3 di antaranya terbukti online <=30 menit
 *   sebelumnya, lalu tetap offline pada >=2 scan terverifikasi yang
 *   berjarak >=5 menit.
 * - Satu insiden hanya dinotifikasi sekali. Pengulangan hanya bila
 *   memburuk nyata sesudah >=2 jam. Pulih juga wajib 2 scan.
 * - Scan manual/AI bersifat baca-saja: tidak mengirim notifikasi dan
 *   tidak mengubah state kandidat/insiden.
 */

const db = require('../config/database');
const { logger } = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const moneyStatus = require('../utils/moneyStatus');

const MIN_OFFLINE = 3;
const MIN_OFFLINE_PERCENT = 60;
const BASELINE_MS = 30 * 60 * 1000;
const CONFIRM_SCANS = 2;
const CONFIRM_MS = 5 * 60 * 1000;
const RECOVERY_SCANS = 2;
const RECOVERY_MS = 3 * 60 * 1000;
const MAX_SCAN_GAP_MS = 10 * 60 * 1000;
const REPEAT_ALERT_MS = 2 * 60 * 60 * 1000;

const candidates = new Map(); // odpKey -> kandidat belum terverifikasi
const activeOutages = new Map(); // odpKey -> insiden terkonfirmasi
const recoveryCandidates = new Map();
const lastSeenOnline = new Map(); // customerId -> ts

function settingEnabled(key, fallback = true) {
  // Audit44 integrasi: 'tidak'/'nonaktif' mati, 'ya'/'aktif'
  // hidup — satu definisi boolean settings, bukan !=='false'
  // yang menghidupkan watchdog yang dimatikan admin.
  const value = getSetting(key, fallback);
  return require('../utils/backupSchedule')
    .parseBooleanSetting(value, fallback);
}

function baselineFromPresence() {
  const out = new Map(lastSeenOnline);
  try {
    const rows = db.prepare(
      'SELECT customer_id, last_seen_ts FROM tech_monitor_presence WHERE last_seen_ts > 0'
    ).all() || [];
    for (const row of rows) {
      const ts = Number(row.last_seen_ts) || 0;
      if (ts > (out.get(row.customer_id) || 0)) out.set(row.customer_id, ts);
    }
  } catch (_) {
    // Tabel presence belum dibuat: baseline hanya dari scan proses ini.
  }
  return out;
}

class OutageWatchdogService {
  async scanNetworkOutages(options = {}) {
    const isManual = Boolean(options.isManual);
    const nowMs = Number(options.now) || Date.now();
    const summary = {
      scannedOdps: 0,
      verifiedOdps: 0,
      activeIncidents: [],
      candidateIncidents: [],
      unverifiedOdps: [],
      recoveredIncidents: [],
      sourceVerified: false,
      timestamp: new Date(nowMs).toISOString()
    };

    try {
      if (!isManual && !settingEnabled('outage_watchdog_enabled', true)) {
        return summary;
      }

      const snapshot = options.snapshot || await require('./mikrotikService')
        .getVerifiedPppoeSessionsSnapshot();
      const sessions = snapshot && snapshot.sessions instanceof Map
        ? snapshot.sessions : new Map();
      const verifiedRouterIds = new Set(
        (snapshot && snapshot.verifiedRouterIds || []).map(String));
      const snapshotComplete = Boolean(snapshot && snapshot.complete);
      summary.sourceVerified = verifiedRouterIds.size > 0;
      summary.failedRouterIds = snapshot && snapshot.failedRouterIds || [];

      // ACS hanya penguat/penyaring: modem yang masih inform segar tidak
      // boleh disebut offline hanya karena sesi PPPoE tidak terlihat.
      const acsOnline = new Set();
      try {
        // Tabel local hanya bukti bila ACS bawaan aktif; saat mati
        // inform lama tidak menahan deteksi gangguan.
        const builtinOn = [true, 'true', 1, '1'].includes(getSetting('use_builtin_acs', false));
        const rows = builtinOn ? (db.prepare(
          'SELECT serial_number, last_inform FROM acs_devices'
        ).all() || []) : [];
        for (const row of rows) {
          if (!row.serial_number) continue;
          const lastMs = row.last_inform ? new Date(row.last_inform).getTime() : 0;
          if (Number.isFinite(lastMs) && nowMs - lastMs <= 15 * 60 * 1000) {
            acsOnline.add(String(row.serial_number).toUpperCase());
          }
        }
      } catch (_) {}

      const baseline = baselineFromPresence();
      const odps = db.prepare('SELECT id, name, description FROM odps').all() || [];

      // Audit 25 #2: laporan Cindy teknisi terbatas dihitung
      // HANYA dari pelanggan wilayah tugasnya. ODP tanpa
      // pelanggan wilayah itu tidak dipindai/dihitung sama
      // sekali (nama, jumlah, dan total ODP wilayah lain
      // tidak bocor). Scan notifikasi/admin tanpa areaFilter
      // tetap global persis seperti sebelumnya.
      const areaFilter = options.areaFilter &&
        options.areaFilter.isRestricted ? options.areaFilter : null;
      // Audit44 #4: wilayah hyphen=spasi sama peta/SQL.
      const normArea44 = (a) => String(a || '').trim().toLowerCase()
        .replace(/[\s_\-.\/\\\u2013\u2014]+/g, ' ').trim(); // Audit45 #6 titik/slash/dash=spasi
      const areaSet = new Set(((areaFilter && areaFilter.areas) || [])
        .map(normArea44).filter(Boolean));
      const inScope = c => !areaFilter ||
        areaSet.has(normArea44(c && c.area));
      // Insiden aktif tersimpan global: untuk laporan wilayah,
      // nama di luar wilayah dibuang dan angka dihitung ulang
      // dari pelanggan wilayah ini pada scan sekarang.
      const scopedActiveIncident = (incident, scopedTotal) => {
        if (!areaFilter) return { ...incident, verified: true };
        const offline = (incident.offlineCustomers || []).filter(c => {
          try {
            const row = db.prepare('SELECT area FROM customers WHERE id = ?')
              .get(c.id);
            return row && inScope(row);
          } catch (_) { return false; }
        });
        if (!offline.length) return null;
        const totalCount = Math.max(scopedTotal, offline.length);
        return {
          ...incident, verified: true,
          totalCount,
          offlineCount: offline.length,
          offlinePercent: totalCount
            ? Math.round((offline.length / totalCount) * 100) : 0,
          offlineCustomers: offline
        };
      };

      for (const odp of odps) {
        const odpKey = `odp_${odp.id}`;
        const allCustomers = db.prepare(`
          SELECT id, name, phone, address, area, status, router_id,
                 pppoe_username, genieacs_tag
          FROM customers
          WHERE odp_id = ? AND ${moneyStatus.customerActiveSql('status')}
        `).all(odp.id) || [];
        const customers = allCustomers.filter(inScope);
        if (areaFilter && !customers.length) continue;
        summary.scannedOdps++;

        const onlineCustomers = [];
        const offlineCustomers = [];
        const unknownCustomers = [];

        for (const customer of customers) {
          const username = String(customer.pppoe_username || '').trim().toLowerCase();
          if (!username) {
            unknownCustomers.push(customer);
            continue;
          }
          if (sessions.has(username)) {
            onlineCustomers.push(customer);
            if (!isManual) lastSeenOnline.set(customer.id, nowMs);
            continue;
          }
          const tag = String(customer.genieacs_tag || '').trim().toUpperCase();
          if (tag && acsOnline.has(tag)) {
            // Modem hidup, PPPoE tidak terlihat: belum tentu ODP putus.
            unknownCustomers.push(customer);
            continue;
          }
          const assignedVerified = customer.router_id !== null &&
            customer.router_id !== undefined && customer.router_id !== '' &&
            verifiedRouterIds.has(String(customer.router_id));
          const unassignedVerified = (customer.router_id === null ||
            customer.router_id === undefined || customer.router_id === '') &&
            snapshotComplete;
          if (assignedVerified || unassignedVerified) {
            offlineCustomers.push(customer);
          } else {
            unknownCustomers.push(customer);
          }
        }

        const totalCount = onlineCustomers.length + offlineCustomers.length;
        const offlineCount = offlineCustomers.length;
        const offlinePercent = totalCount
          ? Math.round((offlineCount / totalCount) * 100) : 0;
        const baselineOffline = offlineCustomers.filter((customer) => {
          const seen = baseline.get(customer.id) || 0;
          return seen > 0 && nowMs - seen <= BASELINE_MS;
        });
        const incident = {
          odpId: odp.id,
          odpName: odp.name,
          totalCount,
          offlineCount,
          offlinePercent,
          unknownCount: unknownCustomers.length,
          baselineOfflineCount: baselineOffline.length,
          verified: false,
          offlineCustomers: offlineCustomers.map((c) => ({
            id: c.id, name: c.name, phone: c.phone || '-'
          }))
        };

        // Ada pelanggan yang statusnya tidak bisa diverifikasi: jangan
        // simpulkan ODP putus, jangan hapus kandidat/insiden lama, dan
        // jangan kirim notifikasi apa pun dari scan ini.
        if (unknownCustomers.length > 0 || totalCount < MIN_OFFLINE) {
          if (customers.length >= MIN_OFFLINE) {
            summary.unverifiedOdps.push({
              odpId: odp.id,
              odpName: odp.name,
              totalCount,
              offlineCount,
              unknownCount: unknownCustomers.length,
              reason: unknownCustomers.length
                ? 'sebagian pelanggan/router belum terverifikasi'
                : 'pelanggan eligible kurang dari 3'
            });
          }
          const active = activeOutages.get(odpKey);
          if (active) {
            const scoped = scopedActiveIncident(active.incident, totalCount);
            if (scoped) summary.activeIncidents.push(scoped);
          }
          continue;
        }

        summary.verifiedOdps++;
        const isOutageShape = offlineCount >= MIN_OFFLINE &&
          offlinePercent >= MIN_OFFLINE_PERCENT;

        if (isManual) {
          const active = activeOutages.get(odpKey);
          if (active) {
            const scoped = scopedActiveIncident(active.incident, totalCount);
            if (scoped) summary.activeIncidents.push(scoped);
          } else if (isOutageShape) {
            summary.candidateIncidents.push(incident);
          }
          continue;
        }

        if (isOutageShape) {
          recoveryCandidates.delete(odpKey);
          const active = activeOutages.get(odpKey);
          if (active) {
            active.incident = { ...incident, verified: true };
            active.lastSeenAt = nowMs;
            summary.activeIncidents.push(active.incident);
            const worsened = offlineCount >= active.notifiedOfflineCount + 3 ||
              offlinePercent >= active.notifiedOfflinePercent + 25;
            if (worsened && nowMs - active.alertedAt >= REPEAT_ALERT_MS) {
              active.alertedAt = nowMs;
              active.notifiedOfflineCount = offlineCount;
              active.notifiedOfflinePercent = offlinePercent;
              logger.warn(`[OutageWatchdog] Gangguan ODP ${odp.name} memburuk terverifikasi: ${offlineCount}/${totalCount} offline.`);
              await this._notifyOutage(active.incident, true);
            }
            continue;
          }

          let candidate = candidates.get(odpKey);
          const offlineIds = new Set(offlineCustomers.map((c) => c.id));
          if (!candidate || nowMs - candidate.lastAt > MAX_SCAN_GAP_MS) {
            candidate = {
              firstAt: nowMs,
              lastAt: nowMs,
              scans: 1,
              baselineIds: new Set(baselineOffline.map((c) => c.id)),
              offlineIds
            };
          } else {
            candidate.scans += 1;
            candidate.lastAt = nowMs;
            candidate.offlineIds = offlineIds;
            // Baseline hanya dari awal kandidat; pelanggan yang baru
            // offline belakangan tidak mengarang bukti transisi awal.
          }
          candidates.set(odpKey, candidate);

          const coreBaselineStillOffline = [...candidate.baselineIds]
            .filter((id) => offlineIds.has(id)).length;
          incident.candidateScans = candidate.scans;
          incident.candidateSince = candidate.firstAt;
          incident.baselineOfflineCount = coreBaselineStillOffline;
          const confirmed = candidate.scans >= CONFIRM_SCANS &&
            nowMs - candidate.firstAt >= CONFIRM_MS &&
            coreBaselineStillOffline >= MIN_OFFLINE;

          if (!confirmed) {
            summary.candidateIncidents.push(incident);
            continue;
          }

          candidates.delete(odpKey);
          incident.verified = true;
          incident.detectedAt = candidate.firstAt;
          incident.confirmedAt = nowMs;
          activeOutages.set(odpKey, {
            detectedAt: candidate.firstAt,
            confirmedAt: nowMs,
            alertedAt: nowMs,
            lastSeenAt: nowMs,
            notifiedOfflineCount: offlineCount,
            notifiedOfflinePercent: offlinePercent,
            incident
          });
          summary.activeIncidents.push(incident);
          logger.warn(`[OutageWatchdog] Gangguan massal terverifikasi ODP ${odp.name}: ${offlineCount}/${totalCount} offline.`);
          await this._notifyOutage(incident, false);
          continue;
        }

        // Scan terverifikasi tidak lagi berbentuk outage: kandidat batal.
        candidates.delete(odpKey);
        const active = activeOutages.get(odpKey);
        if (!active) continue;
        const scopedActive = scopedActiveIncident(active.incident, totalCount);
        if (scopedActive) summary.activeIncidents.push(scopedActive);

        if (offlinePercent > 25) {
          recoveryCandidates.delete(odpKey);
          continue;
        }
        let recovery = recoveryCandidates.get(odpKey);
        if (!recovery || nowMs - recovery.lastAt > MAX_SCAN_GAP_MS) {
          recovery = { firstAt: nowMs, lastAt: nowMs, scans: 1 };
        } else {
          recovery.scans += 1;
          recovery.lastAt = nowMs;
        }
        recoveryCandidates.set(odpKey, recovery);
        if (recovery.scans < RECOVERY_SCANS ||
            nowMs - recovery.firstAt < RECOVERY_MS) {
          continue;
        }
        recoveryCandidates.delete(odpKey);
        activeOutages.delete(odpKey);
        // Insiden pulih tidak lagi aktif pada ringkasan scan ini.
        summary.activeIncidents = summary.activeIncidents
          .filter((item) => String(item.odpId) !== String(odp.id));
        summary.recoveredIncidents.push({
          odpId: odp.id,
          odpName: odp.name,
          totalCount,
          onlineCount: onlineCustomers.length,
          verified: true
        });
        logger.info(`[OutageWatchdog] ODP ${odp.name} pulih terverifikasi (${onlineCustomers.length}/${totalCount} online).`);
        await this._notifyRecovery(odp.name, onlineCustomers.length, totalCount);
      }
    } catch (err) {
      // Error scan = belum terverifikasi. Tidak ada notifikasi dari sini.
      logger.error(`[OutageWatchdog] Error pemindaian outage: ${err.message}`);
      summary.error = 'pemindaian belum terverifikasi';
    }

    return summary;
  }

  async _notifyOutage(inc, worsened = false) {
    try {
      const namesList = inc.offlineCustomers.slice(0, 8)
        .map((c) => `• ${c.name}`).join('\n');
      const moreStr = inc.offlineCustomers.length > 8
        ? `\n• _...dan ${inc.offlineCustomers.length - 8} pelanggan lainnya_` : '';
      const msg =
        `🚨 *GANGGUAN MASSAL TERDETEKSI TERVERIFIKASI${worsened ? ' (MEMBURUK)' : ''}*\n\n` +
        `Status sudah dikonfirmasi dari sesi PPPoE MikroTik pada scan berulang, bukan satu kali gagal baca.\n\n` +
        `📍 *Titik Distribusi:* *${inc.odpName}*\n` +
        `👥 *Pelanggan Terdampak:* *${inc.offlineCount} dari ${inc.totalCount} Pelanggan (${inc.offlinePercent}% OFFLINE)*\n` +
        `⏱️ *Waktu Konfirmasi:* ${new Date(inc.confirmedAt || Date.now()).toLocaleString('id-ID')}\n\n` +
        `📋 *Daftar Pelanggan Offline:*\n${namesList}${moreStr}\n\n` +
        `🔍 *Kemungkinan penyebab:* kabel feeder/distribusi ODP, splitter, atau pemadaman listrik lokal. Perlu cek fisik untuk memastikan penyebabnya.\n\n` +
        `_Notifikasi tidak diulang selama insiden yang sama belum memburuk nyata._`;

      // Imam: semua notifikasi Telegram harus ada; toggle kategori
      // lama tidak boleh menyembunyikan outage. Aplikasi + Telegram.
      try {
        require('./adminNotifyService').notify({
          dedupeKey: `outage:${inc.odpId}:${inc.confirmedAt || ''}:${worsened ? 'worsened' : 'detected'}`,
          telegramDedupeKey: `outage:${inc.odpId}:${inc.confirmedAt || ''}:${worsened ? 'worsened' : 'detected'}`,
          type: 'outage_mass', severity: 'critical', immediate: true,
          title: `🚨 Gangguan massal ${inc.odpName}`,
          body: `${inc.offlineCount} dari ${inc.totalCount} pelanggan offline (${inc.offlinePercent}%).`,
          speech: `Peringatan. Gangguan massal terverifikasi di area ODP ${inc.odpName}. ${inc.offlineCount} pelanggan terputus.`,
          telegramText: msg,
          payload: { odpId: inc.odpId, odpName: inc.odpName, offlineCount: inc.offlineCount, totalCount: inc.totalCount, incidentKey: `outage:${inc.odpId}:${inc.confirmedAt || ''}:${worsened ? 'worsened' : 'detected'}` }
        });
      } catch (_) {}
      try {
        const soundboxSvc = require('./soundboxService');
        soundboxSvc.queueSoundboxEvent({
          type: 'security_alert',
          title: 'Gangguan Massal Terverifikasi',
          speechText: `Peringatan. Gangguan massal terverifikasi di area ODP ${inc.odpName}. ${inc.offlineCount} pelanggan terputus.`,
          amount: 0,
          customerName: inc.odpName
        });
      } catch (_) {}
      this._recordAudit({
        action: worsened ? 'MASS_OUTAGE_WORSENED' : 'MASS_OUTAGE_DETECTED',
        entity_type: 'network_odp',
        entity_id: `ODP-${inc.odpId}`,
        details: {
          odpName: inc.odpName,
          offlineCount: inc.offlineCount,
          totalCount: inc.totalCount,
          offlinePercent: inc.offlinePercent,
          verified: true
        }
      });
    } catch (e) {
      logger.warn(`[OutageWatchdog] Gagal kirim notifikasi outage: ${e.message}`);
    }
  }

  async _notifyRecovery(odpName, onlineCount, totalCount) {
    try {
      const msg =
        `✅ *JALUR KEMBALI NORMAL (TERVERIFIKASI)*\n\n` +
        `Jalur pada *${odpName}* sudah pulih pada scan berulang.\n\n` +
        `🟢 *Status:* Normal & Terhubung Kembali\n` +
        `👥 *Pelanggan Online:* *${onlineCount} dari ${totalCount} Pelanggan*\n` +
        `⏱️ *Waktu Pulih:* ${new Date().toLocaleString('id-ID')}\n\n` +
        `_Jaringan beroperasi normal kembali._`;
      try {
        require('./adminNotifyService').notify({
          dedupeKey: `outage-recovery:${odpName}:${onlineCount}/${totalCount}:${new Date().toISOString().slice(0, 13)}`,
          telegramDedupeKey: `outage-recovery:${odpName}:${onlineCount}/${totalCount}:${new Date().toISOString().slice(0, 13)}`,
          type: 'outage_recovery', severity: 'info', immediate: true,
          title: `🟢 Jalur pulih: ${odpName}`,
          body: `${onlineCount} dari ${totalCount} pelanggan online kembali.`,
          speech: `Kabar baik. Jalur distribusi pada ODP ${odpName} telah pulih terverifikasi.`,
          telegramText: msg,
          payload: { odpName, onlineCount, totalCount }
        });
      } catch (_) {}
      try {
        const soundboxSvc = require('./soundboxService');
        soundboxSvc.queueSoundboxEvent({
          type: 'network_recovery',
          title: 'Jalur Kembali Normal',
          speechText: `Kabar baik. Jalur distribusi pada ODP ${odpName} telah pulih terverifikasi.`,
          amount: 0,
          customerName: odpName
        });
      } catch (_) {}
      this._recordAudit({
        action: 'MASS_OUTAGE_RECOVERED',
        entity_type: 'network_odp',
        entity_id: odpName,
        details: { odpName, onlineCount, totalCount, verified: true }
      });
    } catch (_) {}
  }

  async getOutageStatusReport(options = {}) {
    const scan = await this.scanNetworkOutages(
      { isManual: true, areaFilter: options.areaFilter || null });
    let out = `📡 *STATUS JARINGAN & ANALISIS GANGGUAN JALUR (ODP / KABEL):*\n\n`;
    if (options.areaFilter && options.areaFilter.isRestricted) {
      const areas = (options.areaFilter.areas || []).join(', ');
      out += `• Lingkup: *wilayah tugas Anda${areas ? ' (' + areas + ')' : ''}*\n`;
    }
    out += `• Total ODP Dipindai: *${scan.scannedOdps} ODP*\n`;
    out += `• ODP Terverifikasi: *${scan.verifiedOdps} ODP*\n`;
    if (scan.activeIncidents.length) {
      out += `• 🚨 *GANGGUAN MASSAL TERVERIFIKASI:* *${scan.activeIncidents.length} ODP*\n\n`;
      scan.activeIncidents.forEach((inc, idx) => {
        out += `${idx + 1}. *${inc.odpName}*\n`;
        out += `   - Terdampak: *${inc.offlineCount} dari ${inc.totalCount} pelanggan (${inc.offlinePercent}% offline)*\n`;
        out += `   - Status: *terkonfirmasi scan berulang, perlu cek fisik feeder/PLN*\n`;
        out += `   - Contoh Pelanggan: ${inc.offlineCustomers.slice(0, 3).map((c) => c.name).join(', ')}\n\n`;
      });
    } else if (scan.candidateIncidents.length) {
      out += `• ⚠️ *KANDIDAT GANGGUAN BELUM TERVERIFIKASI:* *${scan.candidateIncidents.length} ODP*\n`;
      out += `_Belum dikirim sebagai alarm. Sistem menunggu scan terverifikasi berikutnya agar tidak menjadi notifikasi palsu._\n\n`;
      scan.candidateIncidents.forEach((inc, idx) => {
        out += `${idx + 1}. *${inc.odpName}*: ${inc.offlineCount}/${inc.totalCount} offline (${inc.offlinePercent}%)\n`;
      });
    } else if (scan.unverifiedOdps.length) {
      out += `• ℹ️ *BELUM BISA DIVERIFIKASI:* *${scan.unverifiedOdps.length} ODP*\n`;
      out += `_Data router/pelanggan sebagian belum terbaca, jadi sistem tidak menyimpulkan ODP putus dan tidak mengirim alarm._\n`;
    } else {
      out += `• Status Gangguan Massal: *✅ AMAN (tidak ada gangguan massal terverifikasi)*\n`;
      out += `\n_💡 Jika ada pelanggan offline, itu gangguan individual atau belum memenuhi bukti gangguan massal._`;
    }
    return out;
  }

  _recordAudit(data) {
    try {
      require('./auditTrailService').logAuditTrail({
        action: data.action, entity_type: data.entity_type,
        entity_id: data.entity_id, actor_type: 'system',
        actor_name: 'Sistem', details: data.details
      });
    } catch (_) {}
  }
}

const service = new OutageWatchdogService();
service._internals = {
  candidates,
  activeOutages,
  recoveryCandidates,
  lastSeenOnline,
  reset() {
    candidates.clear();
    activeOutages.clear();
    recoveryCandidates.clear();
    lastSeenOnline.clear();
  },
  constants: {
    MIN_OFFLINE,
    MIN_OFFLINE_PERCENT,
    BASELINE_MS,
    CONFIRM_SCANS,
    CONFIRM_MS,
    RECOVERY_SCANS,
    RECOVERY_MS,
    REPEAT_ALERT_MS
  }
};
module.exports = service;
