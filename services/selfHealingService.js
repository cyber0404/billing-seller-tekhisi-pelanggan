/**
 * Service: Autonomous Self-Healing & Network Auto-Repair Engine
 * Memindai anomali dan secara otomatis memperbaiki ketidaksesuaian antara
 * Billing System, Router MikroTik, GenieACS TR-069, dan RADIUS Server.
 */
const db = require('../config/database');
const mikrotikService = require('./mikrotikService');
const billingSvc = require('./billingService');
const customerSvc = require('./customerService');
const customerDevice = require('./customerDeviceService');
const { logger } = require('../config/logger');
let auditSvc = null;
try { auditSvc = require('./auditTrailService'); } catch (_) {}
let radiusSvc = null;
try { radiusSvc = require('./radiusServerService'); } catch (_) {}

class SelfHealingService {
  /**
   * Jalankan diagnosa lengkap tanpa eksekusi perbaikan (Dry Run / Scan Mode)
   */
  async diagnose() {
    return this.run({ autoRepair: false });
  }

  /**
   * Jalankan diagnosa DAN perbaikan otomatis (Healing Mode)
   */
  async autoRepair(actorName = 'AI Self-Healing Agent') {
    return this.run({ autoRepair: true, actorName });
  }

  /**
   * Mesin Utama Pemindaian & Perbaikan
   */
  async run({ autoRepair = true, actorName = 'System' } = {}) {
    const startTime = Date.now();
    const result = {
      timestamp: new Date().toISOString(),
      mode: autoRepair ? 'repair' : 'scan_only',
      actor: actorName,
      stats: {
        customersChecked: 0,
        routersChecked: 0,
        anomaliesFound: 0,
        anomaliesRepaired: 0,
        failedRepairs: 0
      },
      repairs: [],
      issues: [],
      warnings: [],
      errors: []
    };

    try {
      // ─────────────────────────────────────────────────────────────────
      // 1. SINKRONISASI KONSISTENSI STATUS BILLING VS TAGIHAN PELANGGAN
      // ─────────────────────────────────────────────────────────────────
      await this._healBillingCustomerStatus(result, autoRepair);

      // ─────────────────────────────────────────────────────────────────
      // 2. SINKRONISASI MIKROTIK (PPPoE SECRETS, ISOLIR, FIREWALL)
      // ─────────────────────────────────────────────────────────────────
      await this._healMikrotikConsistency(result, autoRepair);

      // ─────────────────────────────────────────────────────────────────
      // 3. PEMBERSIHAN SESI RADIUS YANG STALE / KADALUARSA
      // ─────────────────────────────────────────────────────────────────
      await this._healRadiusSessions(result, autoRepair);

      // ─────────────────────────────────────────────────────────────────
      // 4. SINKRONISASI GENIEACS & TR-069 MODEM ONU
      // ─────────────────────────────────────────────────────────────────
      await this._healAcsDevices(result, autoRepair);

      result.durationMs = Date.now() - startTime;

      // Catat di Audit Trail jika ada aksi perbaikan yang dieksekusi
      if (autoRepair && result.repairs.length > 0 && auditSvc && typeof auditSvc.logAuditTrail === 'function') {
        try {
          auditSvc.logAuditTrail({
            action: 'UPDATE',
            entity_type: 'self_healing',
            entity_id: 'network_auto_repair',
            actor_type: 'system',
            actor_id: 'ai-agent',
            actor_name: actorName,
            details: {
              repairedCount: result.stats.anomaliesRepaired,
              repairs: result.repairs,
              issues: result.issues
            }
          });
        } catch (_) {}
      }

      logger.info(`[SelfHealing] Pemindaian selesai dalam ${result.durationMs}ms. Ditemukan: ${result.stats.anomaliesFound}, Diperbaiki: ${result.stats.anomaliesRepaired}`);
    } catch (err) {
      logger.error(`[SelfHealing] Fatal error during self-healing: ${err.message}`);
      result.errors.push(`Galat fatal: ${err.message}`);
    }

    return result;
  }

  /**
   * 1. Perbaiki Inkonsistensi Status Billing Pelanggan
   * - Pelanggan berstatus isolir/suspended padahal semua tagihannya sudah lunas -> Buka Isolir
   */
  async _healBillingCustomerStatus(result, autoRepair) {
    try {
      // Anomali 26 Des #4: hanya tunggakan JATUH TEMPO (periode
      // <= bulan berjalan WIB) menahan buka isolir; tagihan
      // bulan depan yang sudah digenerate tidak menahan.
      // Status invoice lain yang jatuh tempo tetap menahan
      // (belum terbaca lunas), yang periode depan tidak.
      const query = `
        SELECT c.id, c.name, c.status, c.pppoe_username, c.router_id,
               p.name as package_name,
               COUNT(CASE WHEN LOWER(TRIM(COALESCE(i.status,''))) = 'unpaid'
                 AND (i.period_year*12+i.period_month) <=
                   (CAST(strftime('%Y', NOW_LOCAL()) AS INTEGER)*12
                    +CAST(strftime('%m', NOW_LOCAL()) AS INTEGER))
                 THEN 1 END) as unpaid_count,
               COUNT(CASE WHEN i.id IS NOT NULL
                 AND LOWER(TRIM(COALESCE(i.status,''))) NOT IN ('paid','lunas','unpaid')
                 AND (i.period_year*12+i.period_month) <=
                   (CAST(strftime('%Y', NOW_LOCAL()) AS INTEGER)*12
                    +CAST(strftime('%m', NOW_LOCAL()) AS INTEGER))
                 THEN 1 END) as other_count
        FROM customers c
        LEFT JOIN packages p ON c.package_id = p.id
        LEFT JOIN invoices i ON c.id = i.customer_id
        WHERE LOWER(TRIM(COALESCE(c.status,''))) IN ('isolated', 'suspended', 'isolir')
        GROUP BY c.id
        HAVING unpaid_count = 0 AND other_count = 0
      `;
      const falseIsolated = db.prepare(query).all() || [];

      for (const cust of falseIsolated) {
        result.stats.anomaliesFound++;
        const desc = `Pelanggan #${cust.id} (${cust.name}) berstatus '${cust.status}' padahal tidak ada tunggakan jatuh tempo (tagihan bulan depan tidak menahan).`;
        result.issues.push({ type: 'false_isolation', customerId: cust.id, name: cust.name, description: desc });

        if (autoRepair) {
          try {
            // Ubah status ke active di database
            db.prepare("UPDATE customers SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(cust.id);
            // Eksekusi buka isolir di MikroTik jika terhubung
            if (cust.router_id && cust.pppoe_username) {
              await mikrotikService.ensurePppoeActive(
                cust.pppoe_username, cust.package_name || 'default',
                cust.router_id, { forceKick: true });
            }
            result.stats.anomaliesRepaired++;
            result.repairs.push(`[Billing] Buka isolir & aktifkan pelanggan #${cust.id} (${cust.name}) karena tidak ada tunggakan jatuh tempo.`);
          } catch (e) {
            result.stats.failedRepairs++;
            result.errors.push(`Gagal memulihkan status pelanggan #${cust.id}: ${e.message}`);
          }
        }
      }
    } catch (e) {
      logger.error(`[SelfHealing] Error healing billing status: ${e.message}`);
    }
  }

  /**
   * 2. Perbaiki Inkonsistensi MikroTik (Secrets, Profiles, Address-Lists)
   */
  async _healMikrotikConsistency(result, autoRepair) {
    try {
      const routers = db.prepare("SELECT * FROM routers WHERE is_active = 1").all() || [];
      result.stats.routersChecked = routers.length;

      for (const r of routers) {
        let isOnline = false;
        try {
          isOnline = await mikrotikService.checkConnection(r.id);
        } catch (_) {}

        if (!isOnline) {
          result.warnings.push(`Router "${r.name}" (${r.host}) terputus atau port API tidak merespons.`);
          continue;
        }

        // Ambil data secrets dan active sessions dari router
        let secrets = [];
        try {
          secrets = await mikrotikService.getPppoeSecrets(r.id) || [];
        } catch (e) {
          result.warnings.push(`Gagal membaca PPP Secrets dari router "${r.name}": ${e.message}`);
          continue;
        }

        const secretMap = new Map();
        for (const s of secrets) {
          if (s.name) secretMap.set(s.name.toLowerCase(), s);
        }

        // Ambil daftar pelanggan yang dialokasikan ke router ini
        const customers = db.prepare(`
          SELECT c.*, p.name as package_name, p.billing_type as package_billing_type
          FROM customers c
          LEFT JOIN packages p ON c.package_id = p.id
          WHERE c.router_id = ? AND c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
        `).all(r.id) || [];

        result.stats.customersChecked += customers.length;

        for (const cust of customers) {
          const userLower = (cust.pppoe_username || '').trim().toLowerCase();
          if (!userLower) continue;

          const sec = secretMap.get(userLower);
          const isActiveCustomer = String(cust.status || '').toLowerCase() === 'active';
          const isIsolatedCustomer = ['isolated', 'suspended', 'isolir'].includes(String(cust.status || '').trim().toLowerCase());
          const targetProfile = cust.package_name || 'default';

          // KASUS A: Pelanggan Aktif, tetapi Secret Belum Dibuat di MikroTik
          if (isActiveCustomer && !sec) {
            result.stats.anomaliesFound++;
            const desc = `Pelanggan aktif #${cust.id} (${cust.name}) belum memiliki Secret PPPoE '${cust.pppoe_username}' di router "${r.name}".`;
            result.issues.push({ type: 'missing_secret', customerId: cust.id, username: cust.pppoe_username, description: desc });

            if (autoRepair) {
              try {
                // Password database diawali @ terdeteksi pola
                // kelebihan @: jangan buat secret dengan nilai
                // belum terbukti. Admin koreksi dulu.
                if (String(cust.pppoe_password || '').startsWith('@')) {
                  result.warnings.push(`Secret '${cust.pppoe_username}' tidak dibuat otomatis: password Billing terdeteksi kelebihan @, koreksi dulu.`);
                } else {
                await mikrotikService.createPppoeSecret({
                  username: cust.pppoe_username,
                  password: cust.pppoe_password || cust.pppoe_username,
                  profile: targetProfile,
                  routerId: r.id
                });
                result.stats.anomaliesRepaired++;
                result.repairs.push(`[MikroTik] Dibuatkan Secret PPPoE baru '${cust.pppoe_username}' (Profil: ${targetProfile}) di router "${r.name}".`);
                }
              } catch (e) {
                result.stats.failedRepairs++;
                result.errors.push(`Gagal membuat secret '${cust.pppoe_username}': ${e.message}`);
              }
            }
          }

          // KASUS B: Pelanggan Aktif, tetapi Secret di MikroTik Disabled atau Masih Berprofil ISOLIR
          else if (isActiveCustomer && sec) {
            const isSecDisabled = sec.disabled === 'true' || sec.disabled === true;
            const isSecIsolirProfile = String(sec.profile || '').toUpperCase().includes('ISOLIR');

            if (isSecDisabled || isSecIsolirProfile) {
              result.stats.anomaliesFound++;
              const desc = `Pelanggan aktif #${cust.id} (${cust.name}) di MikroTik berstatus nonaktif atau profil masih '${sec.profile}'.`;
              result.issues.push({ type: 'active_but_blocked_secret', customerId: cust.id, username: cust.pppoe_username, description: desc });

              if (autoRepair) {
                try {
                  // Hanya profil/disabled (patokan AliJaya):
                  // password secret lama tidak ditimpa self-healing.
                  await mikrotikService.ensurePppoeActive(
                    cust.pppoe_username, targetProfile, r.id,
                    { forceKick: true });
                  result.stats.anomaliesRepaired++;
                  result.repairs.push(`[MikroTik] Mengaktifkan kembali Secret '${cust.pppoe_username}' ke profil '${targetProfile}' di router "${r.name}".`);
                } catch (e) {
                  result.stats.failedRepairs++;
                  result.errors.push(`Gagal memulihkan secret '${cust.pppoe_username}': ${e.message}`);
                }
              }
            }
          }

          // KASUS C: Pelanggan Terisolir di Billing, tetapi di MikroTik Masih Aktif / Profil Normal
          else if (isIsolatedCustomer && sec) {
            const isSecDisabled = sec.disabled === 'true' || sec.disabled === true;
            const isSecIsolirProfile = String(sec.profile || '').toUpperCase().includes('ISOLIR');

            if (!isSecDisabled && !isSecIsolirProfile) {
              result.stats.anomaliesFound++;
              const desc = `Pelanggan terisolir #${cust.id} (${cust.name}) di MikroTik masih aktif dengan profil normal '${sec.profile}'.`;
              result.issues.push({ type: 'isolated_not_enforced', customerId: cust.id, username: cust.pppoe_username, description: desc });

              if (autoRepair) {
                try {
                  const hookSh = await mikrotikService
                    .ensurePppProfileIsolirAddressListHook(
                      cust.isolir_profile || 'isolir', r.id);
                  if (!hookSh || hookSh.ok !== true) {
                    throw new Error('Hook profil isolir belum terpasang: ' +
                      ((hookSh && hookSh.message) || 'tidak terbaca'));
                  }
                  await mikrotikService.ensurePppoeIsolated(
                    cust.pppoe_username, cust.isolir_profile || 'isolir', r.id);
                  result.stats.anomaliesRepaired++;
                  result.repairs.push(`[MikroTik] Menerapkan isolir & putus sesi '${cust.pppoe_username}' di router "${r.name}".`);
                } catch (e) {
                  result.stats.failedRepairs++;
                  result.errors.push(`Gagal menerapkan isolir '${cust.pppoe_username}': ${e.message}`);
                }
              }
            }
          }
        }
      }
    } catch (e) {
      logger.error(`[SelfHealing] Error healing MikroTik consistency: ${e.message}`);
    }
  }

  /**
   * 3. Bersihkan Sesi RADIUS yang Menggantung (Zombie / Stale)
   */
  async _healRadiusSessions(result, autoRepair) {
    try {
      if (!radiusSvc) return;

      const onlineCountBefore = (radiusSvc.getOnlineSessions() || []).length;
      if (autoRepair && typeof radiusSvc.cleanupStaleSessions === 'function') {
        const cleaned = await radiusSvc.cleanupStaleSessions();
        if (cleaned > 0) {
          result.stats.anomaliesFound += cleaned;
          result.stats.anomaliesRepaired += cleaned;
          result.repairs.push(`[RADIUS Server] Membersihkan ${cleaned} sesi akuntansi yang menggantung (basi).`);
        }
      }
    } catch (e) {
      logger.warn(`[SelfHealing] RADIUS session check: ${e.message}`);
    }
  }

  /**
   * 4. Sinkronisasi Perangkat ACS TR-069
   */
  async _healAcsDevices(result, autoRepair) {
    // ACS bawaan mati: tabel local lama bukan anomali dan tidak
    // diperbaiki/dianggap ACS aktif.
    try {
      const { getSetting } = require('../config/settingsManager');
      if (![true, 'true', 1, '1'].includes(getSetting('use_builtin_acs', false))) return;
    } catch (_) { return; }
    try {
      const count = db.prepare("SELECT COUNT(*) as c FROM acs_devices WHERE ip_address IS NULL OR ip_address = ''").get();
      if (count && count.c > 0) {
        result.stats.anomaliesFound += count.c;
        if (autoRepair) {
          // Trigger update IP dari MikroTik active sessions
          const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap().catch(() => new Map());
          if (activeSessionsMap && activeSessionsMap.size > 0) {
            let fixed = 0;
            const devs = db.prepare("SELECT id, params FROM acs_devices WHERE ip_address IS NULL OR ip_address = ''").all() || [];
            for (const d of devs) {
              let p = {};
              try { p = JSON.parse(d.params || '{}'); } catch (_) {}
              const user = p['VirtualParameters.pppoeUsername'] || p['Device.PPP.Interface.1.Username'];
              if (user && activeSessionsMap.has(user.toLowerCase())) {
                const ip = activeSessionsMap.get(user.toLowerCase()).ip;
                if (ip) {
                  db.prepare("UPDATE acs_devices SET ip_address = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(ip, d.id);
                  fixed++;
                }
              }
            }
            if (fixed > 0) {
              result.stats.anomaliesRepaired += fixed;
              result.repairs.push(`[ACS TR-069] Memperbarui alamat IP untuk ${fixed} modem ONU dari sesi aktif MikroTik.`);
            }
          }
        }
      }
    } catch (e) {
      logger.warn(`[SelfHealing] ACS check: ${e.message}`);
    }
  }
}

const selfHealingService = new SelfHealingService();
module.exports = selfHealingService;
