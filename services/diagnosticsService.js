/**
 * Service: System Diagnostics & Troubleshooting
 * Melakukan pengecekan terhadap dependensi eksternal dan diagnosa masalah
 */
const { logger } = require('../config/logger');
const db = require('../config/database');
const mikrotikService = require('./mikrotikService');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

/**
 * Status ACS TR-069 dari SEMUA sumber yang benar-benar dikonfigurasi
 * (bawaan billing, genieacs_url, server tambahan aktif), selaras dengan
 * nocService. Dulu hanya genieacs_url yang dicek — dengan bawaan
 * http://localhost:7557 bila kosong — sehingga halaman Monitoring
 * menampilkan WARNING padahal ACS nyata (mis. GobesNet-ACS-Rust,
 * 227/227 online) sehat lewat server tambahan. Satu sumber yang
 * menjawab daftar perangkat = online; sumber basi lain tidak
 * menurunkan status menjadi warning.
 */
async function checkAcsStatus({ builtinEnabled, builtinCount, sources }) {
  const list = (Array.isArray(sources) ? sources : [])
    .filter(s => s && String(s.url || '').trim() && String(s.url).trim() !== 'local');
  if (list.length === 0) {
    if (builtinEnabled) {
      return {
        status: 'online',
        message: `ACS bawaan billing aktif (${builtinCount || 0} perangkat)`
      };
    }
    return { status: 'warning', message: 'ACS TR-069 belum dikonfigurasi' };
  }
  // ACS bawaan + eksternal sama-sama ada: yang dilaporkan adalah ACS
  // eksternal nyata (mis. 227 modem), bukan hitungan baris lokal lama
  // (mis. 4) yang membuat Monitoring tidak selaras dengan dashboard/NOC.
  const seen = new Set();
  const unique = list.filter(s => {
    const key = String(s.url).trim().replace(/\/+$/, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const probes = await Promise.all(unique.map(async (s) => {
    const baseUrl = String(s.url).trim().replace(/\/+$/, '');
    try {
      const config = {
        params: { projection: '_id' },
        timeout: 5000,
        validateStatus: () => true
      };
      if (s.username && s.password) {
        config.auth = { username: s.username, password: s.password };
      }
      const response = await axios.get(`${baseUrl}/devices`, config);
      const ok = response.status === 200 && Array.isArray(response.data);
      return {
        name: s.name || 'ACS TR-069', ok,
        count: ok ? response.data.length : 0,
        httpStatus: response.status
      };
    } catch (err) {
      return { name: s.name || 'ACS TR-069', ok: false, count: 0, error: err };
    }
  }));
  const online = probes.filter(p => p.ok);
  if (online.length > 0) {
    const total = online.reduce((sum, p) => sum + p.count, 0);
    const failed = probes.length - online.length;
    return {
      status: 'online',
      message: `ACS TR-069 terhubung (${total} perangkat)` +
        (failed > 0 ? `; ${failed} sumber lama tidak terjangkau` : '') +
        (builtinEnabled ? '; ACS bawaan juga aktif' : '')
    };
  }
  if (builtinEnabled) {
    return {
      status: 'online',
      message: `ACS bawaan billing aktif (${builtinCount || 0} perangkat); ACS eksternal tidak terjangkau`
    };
  }
  if (probes.some(p => p.httpStatus === 401 || p.httpStatus === 403)) {
    return {
      status: 'warning',
      message: 'ACS TR-069 merespons tetapi autentikasi ditolak'
    };
  }
  return { status: 'offline', message: 'ACS TR-069 tidak terjangkau' };
}

/**
 * Perform a full system dependency check
 */
async function checkDependencies() {
  const results = {
    mikrotik: [],
    genieacs: { status: 'unknown', message: '' },
    whatsapp: { status: 'unknown', message: '' },
    paymentGateways: [],
    timestamp: new Date().toISOString()
  };

  // 1. Check MikroTik Routers
  try {
    const routers = db.prepare('SELECT * FROM routers').all();
    for (const r of routers) {
      try {
        // Simple connectivity check (get identity or similar)
        const isOnline = await mikrotikService.checkConnection(r.id);
        results.mikrotik.push({
          name: r.name,
          host: r.host,
          status: isOnline ? 'online' : 'offline',
          error: isOnline ? null : 'Connection failed'
        });
      } catch (err) {
        results.mikrotik.push({
          name: r.name,
          host: r.host,
          status: 'offline',
          error: err.message
        });
      }
    }
  } catch (err) {
    logger.error(`[Diagnostics] MikroTik check failed: ${err.message}`);
  }

  // 2. Check ACS TR-069 (semua sumber terkonfigurasi, tanpa mengarang
  // localhost:7557 bila genieacs_url kosong)
  try {
    const { getSetting } = require('../config/settingsManager');
    const { isBuiltinAcsEnabled } = require('../config/genieacs');
    const builtinEnabled = isBuiltinAcsEnabled();
    let builtinCount = 0;
    if (builtinEnabled) {
      const count = db.prepare('SELECT COUNT(*) as c FROM acs_devices').get();
      builtinCount = count ? count.c : 0;
    }
    const sources = [];
    const acsUrl = String(getSetting('genieacs_url', '') || '').trim();
    if (acsUrl) {
      sources.push({
        name: 'ACS Eksternal (NBI)',
        url: acsUrl,
        username: getSetting('genieacs_username', ''),
        password: getSetting('genieacs_password', '')
      });
    }
    try {
      const extraServers = db.prepare(
        'SELECT * FROM genieacs_servers WHERE status = ?').all('active');
      for (const srv of extraServers) {
        if (srv.url && srv.url !== 'local') {
          sources.push({
            name: srv.name || 'ACS Tambahan',
            url: srv.url, username: srv.username, password: srv.password
          });
        }
      }
    } catch (_) { /* tabel server tambahan belum ada */ }
    results.genieacs = await checkAcsStatus({ builtinEnabled, builtinCount, sources });
  } catch (err) {
    results.genieacs = {
      status: 'offline',
      message: `ACS TR-069 error: ${err.message}`
    };
  }

  // 3. Check WhatsApp Gateway (using whatsappStatus from whatsappBot)
  try {
    // Import whatsappStatus dynamically to get real-time status
    const whatsappBotModule = await import('./whatsappBot.mjs');
    const waStatus = whatsappBotModule.whatsappStatus;
    
    // Check connection status
    // Possible values: 'connecting', 'qr', 'open', 'loggedOut', 'close'
    const isOnline = waStatus.connection === 'open';
    const isQR = waStatus.connection === 'qr';
    const isLoggedOut = waStatus.connection === 'loggedOut';
    
    let message = 'WhatsApp is disconnected';
    if (isOnline) {
      const phone = waStatus.user?.id ? String(waStatus.user.id).split(':')[0] : 'Unknown';
      message = `WhatsApp connected (${phone})`;
    } else if (isQR) {
      message = 'WhatsApp waiting for QR scan';
    } else if (isLoggedOut) {
      message = 'WhatsApp logged out - scan QR again';
    } else {
      message = `WhatsApp ${waStatus.connection || 'disconnected'}`;
    }
    
    results.whatsapp = {
      status: isOnline ? 'online' : 'offline',
      message: message
    };
  } catch (err) {
    results.whatsapp = {
      status: 'offline',
      message: `WhatsApp check error: ${err.message}`
    };
  }

  return results;
}

/**
 * Get recent errors from log file
 */
function getRecentErrors(limit = 10) {
  try {
    const logPath = path.join(__dirname, '../logs/error.log');
    if (!fs.existsSync(logPath)) return [];

    const content = fs.readFileSync(logPath, 'utf8');
    const lines = content.split('\n').filter(line => line.trim() !== '');
    const seen=new Map(); for(const line of lines.slice(-200).reverse()){const key=line.replace(/^\S+\s+\S+\s*/,'').replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?/g,''); if(seen.has(key))seen.get(key).n++; else seen.set(key,{line,n:1}); if(seen.size>=limit)break;} return [...seen.values()].map(x=>x.n>1?x.line+' (berulang '+x.n+'x)':x.line);
  } catch (err) {
    return [`Error reading log: ${err.message}`];
  }
}

/**
 * Comprehensive Customer Diagnostics
 */
async function diagnoseCustomer(customerId) {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!customer) throw new Error('Customer not found');

  const report = {
    customer: { name: customer.name, pppoe: customer.pppoe_username },
    billing: { status: 'clean', unpaidCount: 0 },
    mikrotik: { status: 'unknown', details: null },
    genieacs: { status: 'unknown', signal: null },
    timestamp: new Date().toISOString()
  };

  // 1. Billing Check
  const unpaid = db.prepare("SELECT COUNT(*) as count FROM invoices WHERE customer_id = ? AND status = 'unpaid'").get(customerId);
  report.billing.unpaidCount = unpaid.count;
  if (unpaid.count > 0) report.billing.status = 'warning';

  // 2. MikroTik Check
  if (customer.pppoe_username && customer.router_id) {
    try {
      const active = await mikrotikService.getPppoeActive(customer.router_id);
      const session = active.find(s => s.name === customer.pppoe_username);
      if (session) {
        report.mikrotik = {
          status: 'online',
          details: {
            uptime: session.uptime,
            address: session.address,
            caller_id: session['caller-id']
          }
        };
      } else {
        report.mikrotik.status = 'offline';
      }
    } catch (err) {
      report.mikrotik.status = 'error';
      report.mikrotik.error = err.message;
    }
  }

  return report;
}

module.exports = {
  checkDependencies,
  checkAcsStatus,
  getRecentErrors,
  diagnoseCustomer
};
