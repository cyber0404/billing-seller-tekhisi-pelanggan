import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers } from '@whiskeysockets/baileys';

const require = createRequire(import.meta.url);
const QRCodeNode = require('qrcode');
const { logger } = require('../config/logger.js');
const { getSetting, getNowLocal, formatDateLocal, getCurrentDateInTimezone } = require('../config/settingsManager.js');
const db = require('../config/database.js');
const customerDevice = require('./customerDeviceService.js');
const { WaLidStore } = require('./waLidStore.js');
const billingSvc = require('./billingService.js');
const mikrotikSvc = require('./mikrotikService.js');
const customerSvc = require('./customerService.js');
const agentSvc = require('./agentService.js');
const { formatIndonesianPeriod, formatUnpaidInvoicesSummary } = require('./whatsappService.js');
const telegramAi = require('./telegramAiService.js');
const techStockReports = require('./techStockReportService.js');
const sopChecklist = require('../utils/techSopChecklist.js');
const customerTicketRatings = require('./customerTicketRatingService.js');
const ticketGreeting = require('../utils/ticketGreeting.js');
const techLocations = require('./techLocationService.js');
const waGuard = require('../utils/waGuard.js');
const moneyPolicy = require('../utils/moneyRolePolicy.js');
const { resolveVoucherCodeOptions, generateVoucherCode } = require('../utils/voucherBatchCodes.js');
const { ensureVoucherProfileFoundation } = require('../utils/voucherProfileFoundation.js');
const { resolveWaAuthFolder, waAuthFolderOrDefault, waLidMapFileOrDefault } = require('../utils/waSessionPath.js');
const { buildMikhmonVoucherComment } = require('../utils/voucherSourceSummary.js');
const { parseMikhmonOnLogin } = require('../utils/mikhmonParser.js');
const { assertVoucherPackageSellable } = require('../utils/voucherPackageSync.js');
const maskLogId = (v) => moneyPolicy.maskIdForLog(v);
// Gateway WA hanya tiga yang dikenal. Nilai lain (typo/asing) =
// gagal jujur, TIDAK diam-diam jatuh ke Baileys.
const WA_GATEWAYS = new Set(['baileys', 'fonnte', 'meta']);
function waGatewayType() {
  let gw = '';
  try { gw = String(getSetting('wa_gateway_type', 'baileys') || '').trim().toLowerCase(); } catch (_) { gw = ''; }
  return gw || 'baileys';
}
function waGatewayKnown(gw) { return WA_GATEWAYS.has(gw); }
// Bukti terkirim Baileys HANYA result.key.id yang valid. Respons
// kosong/tanpa ID bukan sukses dan tidak membakar dedupe waGuard.
function baileysMessageId(result) {
  const id = result && result.key ? String(result.key.id || '').trim() : '';
  return /^[A-Za-z0-9._-]{6,128}$/.test(id) ? id : '';
}
function assertBaileysSent(result) {
  const id = baileysMessageId(result);
  if (!id) throw new Error('Baileys tidak mengembalikan ID pesan; kiriman belum terbukti terkirim.');
  return id;
}
function recordWaChat(direction, phone, text, status, metaId, pushName) {
  try {
    if (!phone || !text) return;
    if (metaId && db.prepare('SELECT id FROM wa_chat_messages WHERE meta_message_id=? LIMIT 1').get(metaId)) return;
    const cust = db.prepare('SELECT id,name FROM customers WHERE phone LIKE ? LIMIT 1').get('%'+String(phone).slice(-10)+'%');
    db.prepare(`INSERT INTO wa_chat_messages (direction,gateway,sender_phone,recipient_phone,customer_id,customer_name,message_text,status,meta_message_id) VALUES (?,'baileys',?,?,?,?,?,?,?)`).run(direction, direction==='inbound'?phone:'baileys_bot', direction==='inbound'?'baileys_bot':phone, cust?.id||null, cust?.name||(/^(pelanggan|-|\.|null|undefined)$/i.test(String(pushName||'').trim())?'':String(pushName||'').trim()), text, status, metaId||null);
  } catch(e) { logger.error('recordWaChat: '+e.message); }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(__dirname, '..');

// Cache Store Berkinerja Tinggi untuk Baileys Signal Keys & Retries (Anti 'Waiting for this message')
class BaileysCacheStore {
  constructor(ttlMs = 600000, maxSize = 5000) {
    this.cache = new Map();
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
  }
  get(key) {
    const item = this.cache.get(key);
    if (!item) return undefined;
    if (Date.now() - item.time > this.ttlMs) {
      this.cache.delete(key);
      return undefined;
    }
    return item.val;
  }
  set(key, val) {
    if (this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
    }
    this.cache.set(key, { val, time: Date.now() });
  }
  del(key) {
    this.cache.delete(key);
  }
  flushAll() {
    this.cache.clear();
  }
}

const msgRetryCounterCache = new BaileysCacheStore(600000);
const userDevicesCache = new BaileysCacheStore(3600000);
const placeholderResendCache = new BaileysCacheStore(600000);

// Multi-Layer Message Store (Memory LRU + SQLite Fallback) untuk menangani permintaan retry dari WhatsApp
class MultiLayerMessageStore {
  constructor(maxSize = 5000) {
    this.store = new Map();
    this.maxSize = maxSize;
  }

  cache(key, message) {
    if (!key || !key.id || !message) return;
    const msgId = String(key.id);
    const remote = String(key.remoteJid || '');
    const combinedKey = `${remote}:${msgId}`;

    let protoMsg = message;
    if (message.message) protoMsg = message.message;

    this.store.set(combinedKey, protoMsg);
    this.store.set(msgId, protoMsg);

    if (this.store.size > this.maxSize * 2) {
      const keysToDelete = Array.from(this.store.keys()).slice(0, 500);
      for (const k of keysToDelete) this.store.delete(k);
    }
  }

  async get(key) {
    if (!key || !key.id) return undefined;
    const msgId = String(key.id);
    const remote = String(key.remoteJid || '');
    const combinedKey = `${remote}:${msgId}`;

    if (this.store.has(combinedKey)) {
      return this.store.get(combinedKey);
    }
    if (this.store.has(msgId)) {
      return this.store.get(msgId);
    }

    for (const [k, v] of this.store.entries()) {
      if (k.endsWith(`:${msgId}`) || k === msgId) {
        return v;
      }
    }

    // Database Fallback dari wa_chat_messages
    try {
      const row = db.prepare('SELECT message_text FROM wa_chat_messages WHERE meta_message_id = ? LIMIT 1').get(msgId);
      if (row && row.message_text) {
        return { conversation: row.message_text };
      }
    } catch (_) {}

    return undefined;
  }
}

const messageStore = new MultiLayerMessageStore(5000);
function cacheSentMessage(key, message) {
  messageStore.cache(key, message);
}

/**
 * Membersihkan file session dan pre-key usang jika terjadi Bad MAC desync
 * tanpa menghapus creds.json (tidak perlu scan QR ulang)
 */
export function cleanStaleSessionKeys(authFolder) {
  try {
    // Pagar audit20: folder tidak sah tidak disentuh sama sekali.
    const folder = resolveWaAuthFolder(projectRoot,
      authFolder || getSetting('whatsapp_auth_folder', 'auth_info_baileys'));
    if (!folder) {
      logger.warn('[WA Session Auto-Repair] Folder sesi tidak sah, pembersihan dibatalkan.');
      return 0;
    }
    if (!fs.existsSync(folder)) return 0;
    const files = fs.readdirSync(folder);
    let cleaned = 0;
    for (const f of files) {
      if (f.startsWith('session-') || f.startsWith('pre-key-') || f.startsWith('sender-key-') || f.startsWith('app-state-sync-')) {
        try {
          fs.unlinkSync(path.join(folder, f));
          cleaned++;
        } catch (_) {}
      }
    }
    logger.info(`[WA Session Auto-Repair] Membersihkan ${cleaned} session/pre-key usang (creds.json tetap dipertahankan).`);
    return cleaned;
  } catch (err) {
    logger.warn(`[WA Session Auto-Repair] Gagal membersihkan session keys: ${err.message}`);
    return 0;
  }
}

// Rate Limiting untuk WhatsApp Bot Self-Service
const rateLimitStore = new Map(); // Format: { phone: { count: 0, lastReset: timestamp } }
const MAX_COMMANDS_PER_MINUTE = 10;
const COMMAND_COOLDOWN_MS = 2000; // 2 detik cooldown antar perintah
const commandCooldownStore = new Map(); // Format: { phone: lastCommandTimestamp }
const rateWarnStore = new Map(); // phone -> ts peringatan terakhir (anti amplifikasi balasan)
// Peringatan cooldown/rate-limit hanya dibalas sekali per menit per
// nomor; pesan spam berikutnya dibuang diam-diam, bukan dibalas
// satu-satu (balasan beruntun = sinyal spam ke WhatsApp).
function shouldWarnRateLimit(phone) {
  const now = Date.now();
  const last = rateWarnStore.get(phone) || 0;
  if (now - last < 60000) return false;
  rateWarnStore.set(phone, now);
  if (rateWarnStore.size > 2000) {
    for (const [k, v] of rateWarnStore) if (now - v > 60000) rateWarnStore.delete(k);
  }
  return true;
}

function checkRateLimit(phone) {
  const now = Date.now();
  const userLimit = rateLimitStore.get(phone);

  if (!userLimit) {
    rateLimitStore.set(phone, { count: 1, lastReset: now });
    return { allowed: true, remaining: MAX_COMMANDS_PER_MINUTE - 1 };
  }

  // Reset counter setiap menit
  if (now - userLimit.lastReset >= 60000) {
    rateLimitStore.set(phone, { count: 1, lastReset: now });
    return { allowed: true, remaining: MAX_COMMANDS_PER_MINUTE - 1 };
  }

  // Cek limit
  if (userLimit.count >= MAX_COMMANDS_PER_MINUTE) {
    const resetTime = userLimit.lastReset + 60000;
    const waitTime = Math.ceil((resetTime - now) / 1000);
    return { allowed: false, waitTime };
  }

  // Increment counter
  userLimit.count++;
  return { allowed: true, remaining: MAX_COMMANDS_PER_MINUTE - userLimit.count };
}

function checkCommandCooldown(phone) {
  const now = Date.now();
  const lastCommand = commandCooldownStore.get(phone);

  if (!lastCommand) {
    commandCooldownStore.set(phone, now);
    return { allowed: true };
  }

  const elapsed = now - lastCommand;
  if (elapsed < COMMAND_COOLDOWN_MS) {
    const waitTime = Math.ceil((COMMAND_COOLDOWN_MS - elapsed) / 1000);
    return { allowed: false, waitTime };
  }

  commandCooldownStore.set(phone, now);
  return { allowed: true };
}

let authLidReverse = new Map();

export function loadAuthLidReverseMap(authFolder) {
  try {
    const folder = resolveWaAuthFolder(projectRoot,
      authFolder || getSetting('whatsapp_auth_folder', 'auth_info_baileys'));
    if (!folder || !fs.existsSync(folder)) return;
    const files = fs.readdirSync(folder);
    const next = new Map();
    for (const f of files) {
      const forward = /^lid-mapping-(\d+)\.json$/i.exec(f);
      const reverse = /^lid-mapping-(\d+)_reverse\.json$/i.exec(f);
      if (!forward && !reverse) continue;

      const raw = fs.readFileSync(path.join(folder, f), 'utf8');
      let value = null;
      try {
        value = JSON.parse(raw);
      } catch (e) {
        value = String(raw || '').trim().replace(/^"|"$/g, '');
      }

      if (forward) {
        let phoneDigits = forward[1].replace(/\D/g, '');
        if (phoneDigits.startsWith('0')) phoneDigits = '62' + phoneDigits.slice(1);
        else if (phoneDigits.startsWith('8')) phoneDigits = '62' + phoneDigits;
        const lidDigits = String(value || '').replace(/\D/g, '');
        if (!phoneDigits || !lidDigits) continue;
        next.set(lidDigits + '@lid', phoneDigits);
        next.set(lidDigits, phoneDigits);
        continue;
      }

      if (reverse) {
        const lidDigits = String(reverse[1] || '').replace(/\D/g, '');
        let phoneDigits = String(value || '').replace(/\D/g, '');
        if (phoneDigits.startsWith('0')) phoneDigits = '62' + phoneDigits.slice(1);
        else if (phoneDigits.startsWith('8')) phoneDigits = '62' + phoneDigits;
        if (!phoneDigits || !lidDigits) continue;
        next.set(lidDigits + '@lid', phoneDigits);
        next.set(lidDigits, phoneDigits);
        continue;
      }
    }
    authLidReverse = next;
    if (authLidReverse.size > 0) {
      logger.info(`[WA LID Reverse Map] Memuat ${authLidReverse.size} pemetaan LID otomatis dari folder auth.`);
    }
  } catch (e) {
    logger.warn(`[WA LID Reverse Map] Gagal memuat auth lid reverse map: ${e.message}`);
  }
}

function formatPhoneDigits62(raw) {
  let p = String(raw || '').replace(/\D/g, '');
  if (!p) return null;
  if (p.startsWith('0')) p = '62' + p.slice(1);
  else if (p.startsWith('8')) p = '62' + p;
  else if (!p.startsWith('62')) p = '62' + p;
  return p;
}

function getPhoneFromKey(key) {
  if (!key) return null;
  const remoteJid = key.remoteJid || key;
  if (!remoteJid || typeof remoteJid !== 'string') return null;

  // 1. Check remoteJidAlt / participantAlt / senderPn (standar Baileys v7 saat remoteJid memakai @lid)
  const altPnJid = [key.remoteJidAlt, key.participantAlt, key.senderPn].find(
    (j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net')
  );
  if (altPnJid) {
    const p = formatPhoneDigits62(altPnJid.split('@')[0]);
    if (p && remoteJid.endsWith('@lid')) {
      authLidReverse.set(remoteJid, p);
      authLidReverse.set(remoteJid.split('@')[0], p);
      try {
        const lidStore = getDefaultLidStore();
        if (lidStore) lidStore.set(remoteJid, p);
      } catch (_) {}
    }
    if (p) return p;
  }

  // 2. Check jika remoteJid atau senderLid adalah @lid
  if (remoteJid.endsWith('@lid') || (key.senderLid && key.senderLid.endsWith('@lid'))) {
    const lidJid = remoteJid.endsWith('@lid') ? remoteJid : key.senderLid;
    const lidUser = lidJid.split('@')[0];

    // Cek authLidReverse
    const fromAuth = authLidReverse.get(lidJid) || authLidReverse.get(lidUser);
    if (fromAuth) return fromAuth;

    // Cek lidStore
    try {
      const lidStore = getDefaultLidStore();
      if (lidStore) {
        const mapped = lidStore.get(lidJid) || lidStore.get(lidUser);
        if (mapped) {
          const p = formatPhoneDigits62(mapped);
          if (p) return p;
        }
      }
    } catch (_) {}

    // Jangan mengembalikan angka LID mentah sebagai nomor HP jika belum terpetakan
    if (remoteJid.endsWith('@lid')) return null;
  }

  // 3. Extract phone number dari JID standar (@s.whatsapp.net)
  const [user, host] = remoteJid.split('@');
  if (!user || !host) return null;

  const phone = user.replace(/\D/g, '');
  if (!phone) return null;
  if (phone.startsWith('0')) return '62' + phone.slice(1);
  if (phone.startsWith('8')) return '62' + phone;
  return phone;
}

function waBrand() {
  const companyHeader = getSetting('company_header', 'GOBESNET WEBPORTAL');
  const footerInfo = getSetting('footer_info', 'Internet Tanpa Batas');
  const sep = '─'.repeat(30);
  return { companyHeader, footerInfo, sep };
}

function waWrap(title, body) {
  const { companyHeader, footerInfo, sep } = waBrand();
  const t = String(title || '').trim();
  const b = String(body || '').trim();
  const head = t ? `${t}\n${sep}\n🏢 *${companyHeader}*\n${sep}\n` : `🏢 *${companyHeader}*\n${sep}\n`;
  const foot = footerInfo ? `\n${sep}\n${footerInfo}` : '';
  return head + b + foot;
}

function waAutoWrap(text) {
  const { sep } = waBrand();
  const t = String(text || '').trim();
  if (!t) return t;
  if (ticketGreeting.startsWithGreeting(t)) return t;
  if (t.includes(sep)) return t;
  return waWrap('', t);
}

function unwrapWaMessage(msg) {
  let cur = msg;
  for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
    const inner = cur.ephemeralMessage?.message ||
      cur.viewOnceMessage?.message || cur.viewOnceMessageV2?.message ||
      cur.deviceSentMessage?.message || cur.documentWithCaptionMessage?.message;
    if (!inner) break;
    cur = inner;
  }
  return cur || {};
}
function getMessageText(m) {
  const msg = unwrapWaMessage(m.message);
  if (msg.conversation) return msg.conversation;
  if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text;
  if (msg.imageMessage?.caption) return msg.imageMessage.caption;
  return '';
}

/** Field tambahan Baileys 6.7: senderPn = JID nomor, senderLid = JID @lid */
function normalizeKey(key) {
  if (!key) return {};
  return {
    remoteJid: key.remoteJid,
    remoteJidAlt: key.remoteJidAlt || null,
    participantAlt: key.participantAlt || null,
    senderPn: key.senderPn || null,
    senderLid: key.senderLid || null
  };
}

async function resolveCustomerTag(key, lidStore) {
  const { remoteJid, senderPn, senderLid } = normalizeKey(key);
  if (!remoteJid || remoteJid.endsWith('@g.us')) return null;

  const tryPnAndCache = async (pnJid, lidJid) => {
    const digits = customerDevice.phoneFromPnJid(pnJid);
    if (!digits) return null;

    // 1. Coba cari di Billing Database dulu
    const customer = customerSvc.findCustomerByAny(digits);
    if (customer && (customer.genieacs_tag || customer.pppoe_username)) {
      const tag = customer.genieacs_tag || customer.pppoe_username || digits;
      if (lidJid) lidStore.set(lidJid, tag);
      lidStore.set(pnJid, tag);
      return tag;
    }

    // 2. Fallback: Cari langsung di GenieACS (berdasarkan tag yang mirip nomor)
    const found = await customerDevice.findDeviceWithTagVariants(digits);
    if (!found) return null;
    if (lidJid) lidStore.set(lidJid, found.canonicalTag);
    lidStore.set(pnJid, found.canonicalTag);
    return found.canonicalTag;
  };

  if (remoteJid.endsWith('@s.whatsapp.net')) {
    const found = await tryPnAndCache(remoteJid, senderLid && senderLid.endsWith('@lid') ? senderLid : null);
    if (found) return found;
    return lidStore.get(remoteJid);
  }

  if (remoteJid.endsWith('@lid')) {
    const cached = lidStore.get(remoteJid);
    if (cached) return cached;
    if (senderPn && senderPn.endsWith('@s.whatsapp.net')) {
      return tryPnAndCache(senderPn, remoteJid);
    }
    return null;
  }

  return null;
}

async function resolveCustomerContext(key, lidStore) {
  const { remoteJid, senderPn, senderLid } = normalizeKey(key);
  if (!remoteJid || remoteJid.endsWith('@g.us')) return null;

  const pnDigits = senderPn && senderPn.endsWith('@s.whatsapp.net') ? customerDevice.phoneFromPnJid(senderPn) : null;
  const remoteDigits = remoteJid.endsWith('@s.whatsapp.net') ? customerDevice.phoneFromPnJid(remoteJid) : null;
  const digits = pnDigits || remoteDigits || null;

  const cached =
    (remoteJid.endsWith('@lid') && lidStore ? lidStore.get(remoteJid) : null) ||
    (senderLid && senderLid.endsWith('@lid') && lidStore ? lidStore.get(senderLid) : null) ||
    (senderPn && senderPn.endsWith('@s.whatsapp.net') && lidStore ? lidStore.get(senderPn) : null) ||
    (remoteJid.endsWith('@s.whatsapp.net') && lidStore ? lidStore.get(remoteJid) : null) ||
    null;

  let customer = null;
  if (digits) customer = customerSvc.findCustomerByAny(digits);
  if (!customer && cached) customer = customerSvc.findCustomerByAny(cached);

  let billingKey = digits || null;
  if (!billingKey && customer && customer.phone) billingKey = String(customer.phone);
  if (!billingKey && cached && /^\d+$/.test(String(cached))) billingKey = String(cached);

  // Kumpulkan kandidat device token dari profil customer & WA context
  const candidates = Array.from(new Set([
    customer?.pppoe_username,
    customer?.genieacs_tag,
    customer?.mac_address,
    cached,
    digits
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let resolvedDeviceKey = null;
  for (const cand of candidates) {
    try {
      const dev = await customerDevice.resolveDeviceToken(cand);
      if (dev && dev._id) {
        resolvedDeviceKey = cand;
        break;
      }
    } catch (_) {}
  }

  let deviceKey =
    resolvedDeviceKey ||
    (customer && (customer.genieacs_tag || customer.pppoe_username) ? (customer.genieacs_tag || customer.pppoe_username) : null) ||
    cached ||
    digits ||
    null;

  if (!deviceKey) return null;

  if (digits && lidStore) {
    const tagToCache = resolvedDeviceKey || (customer && (customer.genieacs_tag || customer.pppoe_username)) || deviceKey;
    const pnJid = senderPn && senderPn.endsWith('@s.whatsapp.net') ? senderPn : (remoteJid.endsWith('@s.whatsapp.net') ? remoteJid : null);
    const lidJid = remoteJid.endsWith('@lid') ? remoteJid : (senderLid && senderLid.endsWith('@lid') ? senderLid : null);
    if (pnJid) lidStore.set(pnJid, tagToCache);
    if (lidJid) lidStore.set(lidJid, tagToCache);
  }

  return { billingKey: billingKey || deviceKey, deviceKey, customer, deviceCandidates: candidates };
}

async function getCustomerBillingSummary(msgKey, currentLidStore, phone) {
  try {
    let customer = null;
    let billingKey = null;

    if (msgKey) {
      const ctx = await resolveCustomerContext(msgKey, currentLidStore);
      if (ctx) {
        billingKey = ctx.billingKey;
        customer = ctx.customer;
      }
    }

    if (!customer && phone) {
      customer = customerSvc.findCustomerByAny(phone);
      if (customer && !billingKey) billingKey = customer.phone || customer.pppoe_username || customer.name;
    }

    if (!billingKey && phone) {
      billingKey = phone;
    }

    if (!billingKey) return null;

    if (!customer) {
      customer = customerSvc.findCustomerByAny(billingKey);
    }

    const invoices = billingSvc.getInvoicesByAny(billingKey);
    if (!customer && (!invoices || invoices.length === 0)) {
      return null;
    }

    const custName = customer ? customer.name : 'Pelanggan';
    const packageName = customer ? (customer.package_name || customer.profile) : '-';
    const pppoe = customer ? customer.pppoe_username : '-';
    const status = customer ? customer.status : 'Active';
    
    const unpaid = (invoices || []).filter(i => String(i.status || '').trim().toLowerCase() === 'unpaid');
    // Basis bayar-dulu sama QR: total yang disebut untuk bayar
    // s.d. bulan depan; periode berikutnya terpisah, tidak ikut.
    const split = waBasisSplit(invoices || []);
    const outsideIds = new Set(split.outside.map((i) => Number(i.id)));
    const totalUnpaid = split.basisTotal;

    let invDetails = '';
    if (unpaid.length > 0) {
      invDetails = unpaid.map(i => {
        const periodStr = formatIndonesianPeriod(i.period_month, i.period_year);
        const label = outsideIds.has(Number(i.id))
          ? ' (belum masuk basis bayar-dulu, belum perlu dibayar sekarang)' : '';
        return `• Periode ${periodStr}: Rp ${Number(i.amount || 0).toLocaleString('id-ID')} (Invoice #${i.id}, Jatuh Tempo: ${i.due_date || '-'})${label}`;
      }).join('\n');
    }

    return {
      customerName: custName,
      pppoeUsername: pppoe,
      package: packageName,
      customerStatus: status,
      hasUnpaid: split.basis.length > 0,
      unpaidCount: split.basis.length,
      totalUnpaidAmount: totalUnpaid,
      outsideBasisCount: split.outside.length,
      outsideBasisAmount: split.outsideTotal,
      unpaidInvoices: invDetails,
      allPaid: (invoices || []).length > 0 && (invoices || []).every(i => moneyPolicy.isPaidInvoiceStatus(i.status)),
      noInvoices: !invoices || invoices.length === 0
    };
  } catch (err) {
    logger.warn('[WA AI] getCustomerBillingSummary error: ' + err.message);
    return null;
  }
}

function formatInfo(data) {
  if (!data) return waWrap('📡 *STATUS ONU*', '❌ Data perangkat tidak ditemukan di GenieACS.');

  const lines = [
    `🟢 *Status:* ${data.status}`,
    `📶 *SSID:* ${data.ssid}`,
    `⏱️ *Last Inform:* ${data.lastInform}`,
    `📡 *RX Power:* ${data.rxPower}`,
    `🌐 *PPPoE IP:* ${data.pppoeIP}`,
    `👤 *PPPoE User:* ${data.pppoeUsername}`,
    `⏳ *Uptime:* ${data.uptime}`,
    `⏳ *PPPoE Uptime:* ${data.pppoeUptime || '-'}`,
    `📱 *User WiFi (2.4G):* ${data.totalAssociations}`,
    `🔧 *Model:* ${data.model}`,
    `🏷️ *Serial Number:* ${data.serialNumber}`,
    `💾 *Firmware:* ${data.softwareVersion}`,
    `📍 *Tag:* ${data.lokasi}`
  ];
  return waWrap('📡 *STATUS ONU*', lines.join('\n'));
}

function formatCekTerhubung(data) {
  if (!data) return waWrap('👥 *PERANGKAT TERHUBUNG*', '❌ Data tidak tersedia.');
  const list = data.connectedUsers || [];

  if (list.length === 0) {
    return waWrap('👥 *PERANGKAT TERHUBUNG*', '⚠️ Tidak ada entri host/perangkat terhubung di data ONU.');
  }

  const content = `📊 *${list.length} perangkat tercatat:*\n`;
  const rows = list.slice(0, 25).map((u, i) => {
    const num = String(i + 1).padStart(2, '0');
    return `${num}. 📱 ${u.hostname}\n   🌐 ${u.ip} | ${u.status}`;
  }).join('\n\n');
  const tail = list.length > 25 ? `\n\n_…dan ${list.length - 25} perangkat lainnya_` : '';
  return waWrap('👥 *PERANGKAT TERHUBUNG*', content + rows + tail);
}

function formatBillingSummary(stats) {
  const formatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 });

  return waWrap(
    '💰 *RINGKASAN BILLING*',
    `📈 *Total Pendapatan:* ${formatter.format(stats.totalRevenue)}\n` +
    `📅 *Bulan Ini:* ${formatter.format(stats.thisMonth)}\n` +
    `⏳ *Piutang (Pending):* ${formatter.format(stats.pendingAmount)}\n` +
    `🧾 *Tagihan Belum Lunas:* ${stats.unpaidCount} invoice\n\n` +
    `💡 _Gunakan perintah lain untuk detail._`
  );
}

/**
 * Pisah tunggakan WA menurut basis bayar-dulu yang sama dengan
 * QR (tunggakan s.d. bulan depan): Februari saat basis Des+Jan
 * tidak ikut total bayar/caption QR, hanya disebut terpisah
 * sebagai periode berikutnya yang belum masuk basis.
 */
function waBasisSplit(invoices) {
  const ucs = require('./uniqueCodeService');
  const maxIdx = ucs.qrisBasisMaxIdx();
  const basis = [];
  const outside = [];
  for (const inv of invoices || []) {
    if (String(inv.status || '').trim().toLowerCase() !== 'unpaid') continue;
    const idx = ucs.periodIdxOf(inv.period_month, inv.period_year);
    if (idx !== null && idx > maxIdx) outside.push(inv);
    else basis.push(inv);
  }
  const sum = (rows) => rows.reduce((s, i) => s + Number(i.amount || 0), 0);
  return { basis, outside, basisTotal: sum(basis),
    outsideTotal: sum(outside), maxIdx };
}

function formatCustomerInvoices(invoices, name, opts = {}) {
  const title = `🧾 *STATUS TAGIHAN*\n👤 *${name}*`;
  if (!invoices || invoices.length === 0) return waWrap(title, "✅ Tidak ada data tagihan. Terima kasih!");

  const formatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 });

  const unpaid = invoices.filter(inv => String(inv.status || '').trim().toLowerCase() === 'unpaid');
  const { basis, outside, basisTotal, outsideTotal } = waBasisSplit(invoices);
  const outsideIds = new Set(outside.map((i) => Number(i.id)));

  let summaryHeader = '';
  if (basis.length > 0) {
    const summary = formatUnpaidInvoicesSummary(basis);
    summaryHeader = `⚠️ *TOTAL BAYAR-DULU (s.d. bulan depan):* *Rp ${summary.totalAmountStr}*\n📌 *Periode:* ${summary.periodText}\n\n`;
    if (Number(opts.qrisAmountUnique) > 0) {
      summaryHeader += `💳 *Nominal QRIS persis:* *${rpWa(opts.qrisAmountUnique)}* (sudah termasuk kode unik). Scan gambar QR ini dan bayar nominal persis tersebut.\n\n`;
    }
  } else if (outside.length > 0) {
    summaryHeader = `ℹ️ *STATUS:* Belum ada tagihan yang masuk basis bayar-dulu (s.d. bulan depan), jadi belum ada QRIS yang perlu dibayar sekarang.\n\n`;
  } else if (invoices.every(inv => moneyPolicy.isPaidInvoiceStatus(inv.status))) {
    summaryHeader = `🟢 *STATUS:* Semua tagihan sudah *LUNAS* ✅\n\n`;
  } else {
    summaryHeader = `ℹ️ *STATUS:* Tidak ada tunggakan tercatat; ada status tagihan yang belum terbaca, hubungi admin bila ragu.\n\n`;
  }
  if (outside.length > 0) {
    const outSummary = formatUnpaidInvoicesSummary(outside);
    summaryHeader += `🗓️ *Periode berikutnya (belum masuk basis bayar-dulu, belum perlu dibayar sekarang):* ${outSummary.periodText} — Rp ${outSummary.totalAmountStr}. Periode ini tidak ikut nominal QRIS di atas.\n\n`;
  }

  const list = invoices.map(inv => {
    const isPaid = moneyPolicy.isPaidInvoiceStatus(inv.status);
    const isOutside = outsideIds.has(Number(inv.id));
    const status = isPaid ? '✅ LUNAS' : (String(inv.status || '').trim().toLowerCase() === 'unpaid'
      ? (isOutside ? '🗓️ BELUM MASUK BASIS BAYAR-DULU' : '❌ BELUM BAYAR')
      : 'ℹ️ STATUS BELUM TERBACA');
    const periodStr = formatIndonesianPeriod(inv.period_month, inv.period_year);
    return `📅 *Periode:* ${periodStr}\n💰 *Total:* ${formatter.format(Number(inv.amount || 0))}\n📌 *Status:* ${status}\n🆔 *No. Invoice:* #${inv.id}`;
  }).join('\n\n');

  const footer = basis.length > 0
    ? `\n\n💡 _Bayar nominal QRIS persis di atas agar pembayaran terdeteksi otomatis._`
    : `\n\nTerima kasih telah setia menggunakan layanan internet kami!`;

  return waWrap(title, summaryHeader + list + footer);
}

function formatActiveMikrotik(pppoe, hotspot) {
  const { sep } = waBrand();
  const p = `👥 *PPPoE Active:* ${pppoe.length} user\n` + pppoe.slice(0, 10).map(u => `  ◦ ${u.name} (${u.address})`).join('\n') + (pppoe.length > 10 ? '\n  _...dll_' : '');
  const h = `\n\n🔥 *Hotspot Active:* ${hotspot.length} user\n` + hotspot.slice(0, 10).map(u => `  ◦ ${u.user} (${u.address})`).join('\n') + (hotspot.length > 10 ? '\n  _...dll_' : '');
  return waWrap('🌐 *MIKROTIK ACTIVE*', p + h);
}

function parseNumbers(input) {
  if (Array.isArray(input)) return input.map(x => String(x).trim()).filter(Boolean);
  if (typeof input === 'string' && input.trim()) {
    return input.split(',').map(x => x.trim()).filter(Boolean);
  }
  return [];
}

// Daftar admin AI/perintah: HANYA Owner/NOC/admin + company_phone.
// Nomor teknisi TIDAK masuk daftar ini.
function getWhatsappAdminNumbers() {
  const primary = parseNumbers(getSetting('whatsapp_admin_numbers', []));
  const owner = parseNumbers(getSetting('whatsapp_owner_numbers', []));
  const noc = parseNumbers(getSetting('whatsapp_noc_numbers', []));
  const legacy = parseNumbers(getSetting('admins', []));
  const companyPhone = parseNumbers(getSetting('company_phone', ''));
  let dbAdmin = [];
  try {
    const raw = db.getAppSetting('whatsapp_admin_numbers', null) || db.getAppSetting('admins', null);
    if (raw) dbAdmin = parseNumbers(raw);
  } catch (e) {}
  return Array.from(new Set([...owner, ...noc, ...primary, ...legacy, ...companyPhone, ...dbAdmin]));
}
function getWhatsappTechnicianNumbers() {
  try {
    const rows = db.prepare('SELECT phone FROM technicians WHERE is_active = 1').all();
    return Array.from(new Set((rows || [])
      .map((t) => String(t.phone || '').trim()).filter(Boolean)));
  } catch (e) { return []; }
}
// Daftar notifikasi operasional: admin + teknisi (terpisah dari
// daftar admin AI di atas).
function getWhatsappNotificationNumbers() {
  return Array.from(new Set([
    ...getWhatsappAdminNumbers(), ...getWhatsappTechnicianNumbers()]));
}

function loadWhatsappNumberSet(list, lidStore) {
  const set = new Set();
  for (const n of list) {
    const s = String(n).trim();
    const digits = s.replace(/\D/g, '');
    if (digits.length >= 8) {
      for (const c of customerDevice.expandTagCandidates(digits)) {
        set.add(c);
      }
    } else if (s) {
      set.add(s);
    }
  }
  if (lidStore && typeof lidStore.getAll === 'function') {
    const storeMap = lidStore.getAll() || {};
    for (const [key, val] of Object.entries(storeMap)) {
      const valDigits = String(val || '').replace(/\D/g, '');
      if (valDigits) {
        for (const c of customerDevice.expandTagCandidates(valDigits)) {
          if (set.has(c)) {
            set.add(key);
            set.add(key.split('@')[0]);
          }
        }
      }
    }
  }
  return set;
}

function loadWhatsappAdminSet(lidStore) {
  return loadWhatsappNumberSet(getWhatsappAdminNumbers(), lidStore);
}
function loadWhatsappTechSet(lidStore) {
  return loadWhatsappNumberSet(getWhatsappTechnicianNumbers(), lidStore);
}

/** Admin dikenali dari nomor WA (bukan @lid saja). Pakai senderPn atau remoteJid @s.whatsapp.net / @lid */
function isWhatsappAdminKey(key, adminSet, sock, lidStore) {
  if (sock && sock.user && sock.user.id) {
    const selfJid = sock.user.id.split(':')[0];
    const selfLid = sock.user.lid ? sock.user.lid.split('@')[0] : null;
    const nk = normalizeKey(key);
    const sender = nk.senderPn || nk.remoteJid;
    if (sender) {
      const senderUser = sender.split('@')[0];
      if (senderUser === selfJid || (selfLid && senderUser === selfLid)) {
        return true; // Pesan dari nomor bot sendiri (self-chat) selalu dianggap admin
      }
    }
  }
  if (!adminSet || adminSet.size === 0) return false;
  const nk = normalizeKey(key);
  
  // 1. Cek JID nomor HP langsung
  const pnJid = [nk.senderPn, nk.remoteJidAlt, nk.participantAlt, nk.remoteJid]
    .find((j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net')) || null;

  let digits = null;
  if (pnJid) {
    digits = customerDevice.phoneFromPnJid(pnJid);
  }

  // 2. Cek jika LID JID
  if (nk.remoteJid && nk.remoteJid.endsWith('@lid')) {
    const lidUser = nk.remoteJid.split('@')[0];
    if (adminSet.has(nk.remoteJid) || adminSet.has(lidUser)) return true;
    if (lidStore) {
      const cachedTag = lidStore.get(nk.remoteJid) || lidStore.get(lidUser);
      if (cachedTag) {
        digits = String(cachedTag).replace(/\D/g, '');
      }
    }
  }

  if (!digits) return false;
  for (const c of customerDevice.expandTagCandidates(digits)) {
    if (adminSet.has(c)) return true;
  }
  return false;
}

export function parseCommand(text, isAdmin, role = '') {
  const isTech = !isAdmin && ['teknisi', 'tech', 'technician'].includes(String(role || '').toLowerCase());
  const isStaff = Boolean(isAdmin) || isTech;
  const t = String(text || '').trim();
  if (!t) return null;
  const parts = t.split(/\s+/);
  const rawFirst = parts[0];
  const cleanFirst = rawFirst.replace(/^[\/!#]/, '');
  const cmd = cleanFirst.toLowerCase();
  const rest = t.slice(rawFirst.length).trim();

  // Mode AI WhatsApp: 'admin_only' (default/rekomendasi), true (semua), atau false (nonaktif)
  const aiMode = getSetting('whatsapp_ai_enabled', 'admin_only');
  // Audit44 integrasi: token boolean legacy sama definisi
  // settings di SEMUA jalur WA ('tidak' mati, 'ya' hidup),
  // bukan hanya jalur ai_ask (audit43).
  const aiBool44 = require('../utils/moneyStatus.js')
    .parseMoneyBoolean(aiMode);
  const isAiCompletelyOff = aiBool44 === false;
  const isCustomerAiAllowed = !isAiCompletelyOff &&
    (aiBool44 === true ||
     String(aiMode || '').trim().toLowerCase() === 'all');
  const isAdminAiAllowed = !isAiCompletelyOff;

  // Dua kata wajar pelanggan: "cek terhubung" / "cek status".
  if (!isStaff && /^cek[\s_-]+terhubung[.!?]*$/i.test(t)) return { cmd: 'cekterhubung', rest: '' };
  if (!isStaff && /^cek[\s_-]+status[.!?]*$/i.test(t)) return { cmd: 'info', rest: '' };
  if (!isStaff && /^cek[\s_-]+tagihan[.!?]*$/i.test(t)) return { cmd: 'cektagihan_qris', rest: '' };
  if (['menu', 'bantuan', 'help'].includes(cmd)) return { cmd: 'menu', rest: '' };
  if (/^(ya|iya|lanjut)[.!]?$/i.test(t)) return { cmd: 'wa_confirm', rest: '' };
  if (/^(batal|cancel)[.!]?$/i.test(t)) return { cmd: 'wa_cancel', rest: '' };

  // Deteksi ping / salam pembuka: 'p', 'p.', 'assalamualaikum', 'halo', 'hai', 'selamat pagi/siang/sore/malam' (Hanya jika salam murni tanpa pertanyaan lanjutan)
  if (/^p+\.?$/i.test(t) || /^(assalamu['\s]?alaikum|assalamualaikum|aslm|samlikum|shalom|halo|hai|selamat\s+(pagi|siang|sore|malam))[!.,\s]*$/i.test(t)) {
    return { cmd: 'greeting', raw: t };
  }

  // Perintah AI Asisten
  if (['tanya', 'ai', 'ask', 'konsultasi', 'bot'].includes(cmd)) {
    if (isAdmin && isAdminAiAllowed) {
      return { cmd: 'ai_ask', prefix: cmd, rest: rest || (parts.length >= 2 ? parts.slice(1).join(' ') : ''), isAdmin: true };
    }
    if (isTech && isAdminAiAllowed) {
      return { cmd: 'ai_ask', prefix: cmd, rest: rest || (parts.length >= 2 ? parts.slice(1).join(' ') : ''), isAdmin: false, role: 'teknisi' };
    }
    if (!isStaff && isCustomerAiAllowed) {
      return { cmd: 'ai_ask', prefix: cmd, rest: rest || (parts.length >= 2 ? parts.slice(1).join(' ') : ''), isAdmin: false };
    }
  }

  if (['saldo', 'ceksaldo', 'saldomenu', 'mysaldo'].includes(cmd)) {
    return { cmd: 'agent_saldo' };
  }

  if (isAdmin && cmd === 'bayar' && parts.length >= 3 && /^\d[\d.,]*$/.test(parts[parts.length-1])) return { cmd: 'bayaradmin', admin: true, rest };
  if (['bayar', 'bayartagihan', 'pay', 'bayartag', 'lunaskan'].includes(cmd)) {
    return { cmd: 'agent_bayar', target: rest || (parts.length >= 2 ? parts.slice(1).join(' ') : '') };
  }

  if (isStaff && ['admin', 'adminmenu', 'menuadmin'].includes(cmd)) return { cmd: 'adminmenu', rest: '' };
  if (isStaff && ['cekpelanggan','cekmodem','cekolt','cekpon','cekpppoe','cekserver','cekwa','kirimtagihan','kirimqris','aktifkan','omzet','belumbayar','laporan','backup','restartbilling','broadcast','tiket','selesaiket','cekarea','sinyallemah','offline','baru','pasang','stok','jadwal','lokasipelanggan','foto','catatan','darurat','cekups','cekuplink','harian','target'].includes(cmd)) return { cmd, admin: true, rest };
  if (isStaff && cmd === 'cekvoucher') return { cmd: 'cekvoucher_admin', admin: true, rest };
  if (isAdmin && cmd === 'isolir' && parts.length >= 2) return { cmd: 'isolir', admin: true, targetId: rest };

  if (isStaff && ['listonu', 'listdevice', 'daftarperangkat'].includes(cmd)) {
    return { cmd: 'listonu', admin: true };
  }


  if (isAdmin && ['topup', 'topupagent', 'tfagent', 'transferagent', 'depositagent'].includes(cmd) && parts.length >= 3) {
    return { cmd: 'topupagent', admin: true, agentKey: parts[1], amount: parts[2], note: parts.slice(3).join(' ') };
  }

  // Admin Mikrotik
  if (isAdmin && cmd === 'mtactive') return { cmd: 'mtactive', admin: true };
  if (isAdmin && cmd === 'kickuser' && parts.length >= 2) return { cmd: 'kickuser', admin: true, args: parts.slice(1) };
  if (isAdmin && cmd === 'addpppoe' && parts.length >= 4) return { cmd: 'addpppoe', admin: true, args: parts.slice(1) };
  if (isAdmin && cmd === 'editpppoe' && parts.length >= 3) return { cmd: 'editpppoe', admin: true, args: parts.slice(1) };
  if (isAdmin && cmd === 'delpppoe' && parts.length >= 2) return { cmd: 'delpppoe', admin: true, args: parts.slice(1) };
  if (isAdmin && cmd === 'addhotspot' && parts.length >= 4) return { cmd: 'addhotspot', admin: true, args: parts.slice(1) };
  if (isAdmin && cmd === 'vcr' && parts.length >= 3) return { cmd: 'vcr', admin: true, args: parts.slice(1) };
  if (isAdmin && cmd === 'delhotspot' && parts.length >= 2) return { cmd: 'delhotspot', admin: true, args: parts.slice(1) };

  // Agent / Hotspot Voucher (Sistem Saldo): vcr or vcr <paket>
  if (['vcr', 'voucher', 'belivoucher', 'buatvoucher'].includes(cmd)) {
    return { cmd: 'agent_voucher', pkgKey: rest || (parts.length >= 2 ? parts.slice(1).join(' ') : '') };
  }

  // Admin Billing & Pelanggan
  if (isAdmin && /^ya\s+hapus\s+(\d+)[.!]?$/i.test(t)) {
    const match = t.match(/^ya\s+hapus\s+(\d+)[.!]?$/i);
    return { cmd: 'confirm_delete_customer', customerId: parseInt(match[1], 10), admin: true };
  }
  if (isAdmin && cmd === 'ringkasan') return { cmd: 'ringkasan', admin: true };
  if (isAdmin && cmd === 'lunas' && parts.length >= 2) return { cmd: 'lunas', admin: true, targetId: rest || parts.slice(1).join(' ') };
  if (isAdmin && cmd === 'generate' && parts.length >= 3) return { cmd: 'generate', admin: true, month: parts[1], year: parts[2] };
  if (isAdmin && cmd === 'isolir' && parts.length >= 2) return { cmd: 'isolir', admin: true, targetId: parts[1] };
  if (isAdmin && cmd === 'buka' && parts.length >= 2) return { cmd: 'buka', admin: true, targetId: parts[1] };

  if (isStaff && ['info', 'cekstatus', 'cekonu', 'statusonu'].includes(cmd) && parts.length >= 2) {
    return { cmd: 'info', admin: true, targetTag: parts[1], rest: '' };
  }
  if (isStaff && cmd === 'cekterhubung' && parts.length >= 2) {
    return { cmd: 'cekterhubung', admin: true, targetTag: parts[1] };
  }
  if (isStaff && (cmd === 'reboot' || cmd === 'restartonu') && parts.length >= 2) {
    return { cmd: 'reboot', admin: true, targetTag: parts[1] };
  }
  // Deteksi Perintah Ubah SSID & Password (baik satu kata maupun dua kata terpisah)
  const isGantiOrUbah = ['ganti', 'ubah', 'set', 'rubah'].includes(cmd);
  const secondWord = parts.length >= 2 ? parts[1].toLowerCase() : '';
  const isSsidMulti = isGantiOrUbah && ['ssid', 'wifi', 'namawifi', 'wlan'].includes(secondWord);
  const isPassMulti = isGantiOrUbah && ['sandi', 'password', 'pass', 'pwd'].includes(secondWord);
  const isSsidSingle = ['gantissid', 'ubahssid', 'gantiwifi', 'ubahwifi', 'setssid', 'setwifi'].includes(cmd);
  const isPassSingle = ['gantisandi', 'ubahsandi', 'gantipassword', 'ubahpassword', 'gantipass', 'ubahpass', 'setsandi', 'setpassword'].includes(cmd);

  if (isSsidMulti || isSsidSingle) {
    if (isStaff) {
      if (isSsidMulti) {
        if (parts.length >= 4) {
          return { cmd: 'gantissid', admin: true, targetTag: parts[2], rest: parts.slice(3).join(' ') };
        } else if (parts.length === 3) {
          return { cmd: 'gantissid', admin: true, targetTag: parts[2], rest: '' };
        }
      } else {
        if (parts.length >= 3) {
          return { cmd: 'gantissid', admin: true, targetTag: parts[1], rest: parts.slice(2).join(' ') };
        } else if (parts.length === 2) {
          return { cmd: 'gantissid', admin: true, targetTag: parts[1], rest: '' };
        }
      }
    }
    const newSsid = isSsidMulti ? parts.slice(2).join(' ') : rest;
    return { cmd: 'gantissid', rest: newSsid };
  }

  if (isPassMulti || isPassSingle) {
    if (isStaff) {
      if (isPassMulti) {
        if (parts.length >= 4) {
          return { cmd: 'gantisandi', admin: true, targetTag: parts[2], rest: parts.slice(3).join(' ') };
        } else if (parts.length === 3) {
          return { cmd: 'gantisandi', admin: true, targetTag: parts[2], rest: '' };
        }
      } else {
        if (parts.length >= 3) {
          return { cmd: 'gantisandi', admin: true, targetTag: parts[1], rest: parts.slice(2).join(' ') };
        } else if (parts.length === 2) {
          return { cmd: 'gantisandi', admin: true, targetTag: parts[1], rest: '' };
        }
      }
    }
    const newPass = isPassMulti ? parts.slice(2).join(' ') : rest;
    return { cmd: 'gantisandi', rest: newPass };
  }


  if (!isStaff && cmd === 'admin') return { cmd: 'admincontact', rest: '' };
  if (cmd === 'cekvoucher') return { cmd: 'cekvoucher_cust', rest };
  if (['cekpaket','lapor','riwayatbayar','gantipaket','cekpromo','jadwalteknisi','kirimulang','pindahalamat','berhenti','cekusage','kecepatan','gangguan','jadwalbayar','referral','survei','nilai','lokasi','jamkerja','cekodp','antrean','garansi','sewa','kabelputus','lampu','restartjadwal','blokirdevice','tamu'].includes(cmd)) return { cmd, rest };
  if (cmd === 'isolir' && !isStaff) return { cmd: 'isolirinfo', rest: '' };
  if (cmd === 'daftar' && !rest) return { cmd: 'daftarinfo', rest: '' };
  // Customer Commands
  if (['cektagihan', 'tagihan', 'cek_tagihan', 'bill', 'billing', 'biling', 'invoicewa'].includes(cmd)) return { cmd: 'cektagihan_qris', rest: '' };
  if (['info', 'cekstatus', 'cekonu', 'statusonu', 'status'].includes(cmd)) return { cmd: 'info', rest: '' };
  if (cmd === 'cekterhubung') return { cmd: 'cekterhubung', rest: '' };
  if (cmd === 'daftar') return { cmd: 'daftar', rest };
  if (cmd === 'reboot' || cmd === 'restartonu') return { cmd: 'reboot', rest: '' };

  // Pertanyaan yang diakhiri tanda tanya '?' (minimal 6 karakter)
  if (t.endsWith('?') && t.length >= 6) {
    if (isAdmin && isAdminAiAllowed) {
      return { cmd: 'ai_ask', prefix: 'question', rest: t, isAdmin: true };
    }
    if (isTech && isAdminAiAllowed) {
      return { cmd: 'ai_ask', prefix: 'question', rest: t, isAdmin: false, role: 'teknisi' };
    }
    if (!isStaff && isCustomerAiAllowed) {
      return { cmd: 'ai_ask', prefix: 'question', rest: t, isAdmin: false };
    }
  }

  // Khusus Nomor Admin WhatsApp: Jika bukan perintah di atas dan AI diizinkan, teruskan chat santai ke AI
  if (isAdmin && isAdminAiAllowed) {
    return { cmd: 'ai_ask', prefix: 'admin_chat', rest: t, isAdmin: true };
  }
  if (isTech && isAdminAiAllowed) {
    return { cmd: 'ai_ask', prefix: 'teknisi_chat', rest: t, isAdmin: false, role: 'teknisi' };
  }

  // Selain admin (pelanggan): Chat biasa di luar perintah tidak direspons oleh bot agar tidak mengganggu pelanggan & CS leluasa membalas
  return null;
}

async function resolveTargetTagForAdmin(tagToken) {
  if (!tagToken) return null;

  // 1. Coba cari di database billing dulu (by name, pppoe, phone, etc)
  const cust = customerSvc.findCustomerByAny(tagToken);
  if (cust) {
    const candidates = Array.from(new Set([
      cust.pppoe_username,
      cust.genieacs_tag,
      cust.mac_address,
      cust.phone,
      tagToken
    ].map(v => String(v || '').trim()).filter(Boolean)));

    for (const cand of candidates) {
      try {
        const dev = await customerDevice.resolveDeviceToken(cand);
        if (dev && dev._id) return cand;
      } catch (_) {}
    }
    return cust.genieacs_tag || cust.pppoe_username || cust.phone || tagToken;
  }

  return tagToken;
}

function formatListOnu(devices) {
  const companyHeader = getSetting('company_header', 'GOBESNET WEBPORTAL');
  const footerInfo = getSetting('footer_info', 'Internet Tanpa Batas');

  const header = `📱 *DAFTAR ONU BER-TAG*
${'─'.repeat(30)}
📊 *${companyHeader}*
${'─'.repeat(30)}
`;
  const footer = `
${'─'.repeat(30)}
${footerInfo}`;

  if (!devices || devices.length === 0) {
    return header + `❌ Tidak ada perangkat dengan tag.` + footer;
  }

  const content = `📊 *${devices.length} perangkat ditemukan:*
`;
  const lines = devices.map((d, i) => {
    const num = String(i + 1).padStart(2, '0');
    const tags = Array.isArray(d._tags) ? d._tags.join(', ') : String(d._tags || '-');
    
    let pppoeUsername = '-';
    try {
      if (d.InternetGatewayDevice?.WANDevice) {
        for (const wanKey of Object.keys(d.InternetGatewayDevice.WANDevice)) {
          if (wanKey.startsWith('_')) continue;
          const wanDev = d.InternetGatewayDevice.WANDevice[wanKey];
          if (wanDev?.WANConnectionDevice) {
            for (const connKey of Object.keys(wanDev.WANConnectionDevice)) {
              if (connKey.startsWith('_')) continue;
              const connDev = wanDev.WANConnectionDevice[connKey];
              if (connDev?.WANPPPConnection) {
                for (const pppKey of Object.keys(connDev.WANPPPConnection)) {
                  if (pppKey.startsWith('_')) continue;
                  const pppConn = connDev.WANPPPConnection[pppKey];
                  if (pppConn?.Username?._value) {
                    pppoeUsername = pppConn.Username._value;
                    break;
                  }
                }
              }
              if (pppoeUsername !== '-') break;
            }
          }
          if (pppoeUsername !== '-') break;
        }
      }
      if (pppoeUsername === '-' && d.Device?.PPP?.Interface) {
        for (const pppKey of Object.keys(d.Device.PPP.Interface)) {
          if (pppKey.startsWith('_')) continue;
          const pppInt = d.Device.PPP.Interface[pppKey];
          if (pppInt?.Username?._value) {
            pppoeUsername = pppInt.Username._value;
            break;
          }
        }
      }
    } catch (_) {}

    const li = d._lastInform ? formatDateLocal(d._lastInform) : '-';
    return `${num}. 🏷️ *${tags}*
   👤 PPPoE: ${pppoeUsername}
   ⏱️ Last inform: ${li}`;
  }).join('\n\n');

  return header + content + lines + footer;
}

function splitWaChunks(text, maxLen = 3500) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= maxLen) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < maxLen * 0.5) cut = maxLen;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return chunks;
}

/** Kirim notifikasi ke pelanggan saat admin mengubah SSID/Password */
async function notifyCustomer(sock, lidStore, tag, message, options = {}) {
  logger.info('[WA notifyCustomer] Memulai pengiriman notifikasi pelanggan.');
  try {
    const text = waAutoWrap(message);
    const normalizeDigitsTo62 = (raw) => {
      let digits = String(raw || '').replace(/\D/g, '');
      if (!digits) return '';
      if (digits.startsWith('0')) digits = '62' + digits.slice(1);
      else if (!digits.startsWith('62')) digits = '62' + digits;
      return digits;
    };

    // 1. Coba cari data pelanggan dari database dulu untuk mendapatkan nomor HP aslinya
    const cust = customerSvc.findCustomerByAny(tag);
    let phoneNumber = '';
    if (cust && cust.phone) {
      phoneNumber = normalizeDigitsTo62(cust.phone);
    }
    logger.info('[WA notifyCustomer] Resolusi pelanggan selesai.');
    
    // Jika tag itu sendiri adalah nomor HP, gunakan sebagai fallback
    if (!phoneNumber) {
      const parsedTag = normalizeDigitsTo62(tag);
      if (parsedTag.length >= 10) {
        phoneNumber = parsedTag;
      }
    }

    if (phoneNumber) {
      // Audit 26 #1/#3: kategori dari pemanggil (payment untuk
      // bukti lunas, notification SSID, alert password) — dulu
      // tanpa kategori sehingga bukti lunas tertahan jam tenang
      // dan SSID/password tidak kena dedupe tetap.
      const sent = await sendWA(phoneNumber, text, {
        category: options.category || 'notification',
        dedupeKey: options.dedupeKey,
        recipientRole: options.recipientRole || 'customer',
        customerName: cust ? (cust.name || '') : '',
        customerContext: options.customerContext || options.context || ''
      });
      if (sent) {
        logger.info('[WA notifyCustomer] Notifikasi terkirim via gateway universal.');
        return true;
      }
      // Gagal/ditahan penjaga anti-spam: JANGAN coba jalur langsung
      // kedua ke nomor yang sama (risiko dobel/bypass dedupe).
      // Fallback LID di bawah hanya untuk tag tanpa nomor HP.
      logger.warn('[WA notifyCustomer] Kiriman gagal/ditahan, tidak dicoba jalur kedua.');
      return false;
    }

    let targetJid = null;

    // 2. Jika ada nomor HP, tanyakan ke WhatsApp server untuk JID yang benar (LID atau PN JID)
    if (phoneNumber.length >= 10) {
      const directJid = `${phoneNumber}@s.whatsapp.net`;
      logger.info('[WA notifyCustomer] Mengecek JID terdaftar via onWhatsApp...');
      try {
        const [waCheck] = await sock.onWhatsApp(directJid);
        if (waCheck && waCheck.exists) {
          targetJid = waCheck.jid || directJid || waCheck.lid;
          logger.info('[WA notifyCustomer] JID terverifikasi dari WhatsApp server.');
        } else {
          logger.info('[WA notifyCustomer] Nomor tidak terdaftar menurut onWhatsApp.');
        }
      } catch (err) {
        logger.error(`[WA notifyCustomer] Gagal onWhatsApp check: ${err.message}`);
      }
      
      // Jika onWhatsApp gagal/error, fallback ke directJid asli
      if (!targetJid) {
        logger.info('[WA notifyCustomer] Menggunakan fallback JID langsung.');
        targetJid = directJid;
      }
    }

    // 3. Fallback: Cari JID pelanggan berdasarkan tag di lidStore jika targetJid belum terisi
    if (!targetJid) {
      const customerJid = lidStore ? lidStore.getByTag(tag) : null;
      if (customerJid) {
        logger.info('[WA notifyCustomer] Menemukan JID dari lidStore.');
        targetJid = customerJid;
      }
    }

    if (targetJid) {
      logger.info('[WA notifyCustomer] Mengirim pesan ke pelanggan.');
      const greetedText = customerGreetingText(targetJid, text, {
        ...options, recipientRole: options.recipientRole || 'customer',
        customerName: cust ? (cust.name || '') : '' });
      const res = await waGuard.run({ to: targetJid, text: greetedText, category: options.category || 'notification', dedupeKey: options.dedupeKey, recipientRole: options.recipientRole || 'customer' }, async () => {
        const sent = await sock.sendMessage(targetJid, { text: greetedText });
        assertBaileysSent(sent);
        return true;
      });
      if (res !== true) return false;
      logger.info('[WA notifyCustomer] Pesan berhasil dikirim ke pelanggan.');
      return true;
    }

    logger.warn('[WA notifyCustomer] Tidak ada tujuan valid untuk notifikasi pelanggan.');
    return false;
  } catch (e) {
    logger.error('[WA notifyCustomer] Gagal mengirim notifikasi ke pelanggan: ' + (e.message || e));
    return false;
  }
}

function getMenuText() {
  const { companyHeader, footerInfo, sep } = waBrand();
  const aiMode = getSetting('whatsapp_ai_enabled', 'admin_only');
  const isCustomerAiAllowed =
    require('../utils/moneyStatus.js').parseMoneyBoolean(aiMode) === true ||
    String(aiMode || '').trim().toLowerCase() === 'all'; // Audit44 integrasi
  const aiLine = isCustomerAiAllowed ? `🤖 \`tanya\` _pertanyaan_ — Tanya Asisten AI\n` : '';

  return `📱 *MENU PELANGGAN*
${sep}
🏢 *${companyHeader}*
${sep}

📋 *Perintah Tersedia:*

🧾 \`menu\` — Tampilkan bantuan ini
📡 \`info\` / \`cekstatus\` / \`cek status\` — Status ONU Anda
💳 \`cektagihan\` — Lihat status tagihan
👥 \`cekterhubung\` / \`cek terhubung\` — Daftar host terhubung
📦 \`cekpaket\` — Paket Anda
🛠️ \`lapor\` _keluhan_ — Lapor gangguan
🧾 \`riwayatbayar\` — Riwayat pembayaran
📶 \`ganti ssid\` / \`gantissid\` _nama_ — Ubah nama WiFi
🔑 \`ganti sandi\` / \`gantisandi\` _sandi_ — Ubah password (min 8)
🔄 \`reboot\` — Restart ONU
🔗 \`daftar\` _tag/nomor_ — Bind nomor WA
${aiLine}
  ${sep}
  ${footerInfo ? footerInfo : '💡 *Contoh:* `cektagihan`'}`;
}

function getAdminMenuText() {
  const { companyHeader, footerInfo, sep } = waBrand();
  return `🛠️ *MENU ADMIN*
${sep}
🏢 *${companyHeader}*
${sep}

👥 *Agent:*
💸 \`topup\` _nama/username/id/nohp nominal_ — Transfer saldo ke agent (ringkasan dulu, balas *ya*)

📡 *MikroTik:*
🟢 \`mtactive\` — User active saat ini
✂️ \`kickuser\` _user_ — Putus session active
➕ \`addpppoe\` _user pass profile_
📝 \`editpppoe\` _user profile_
🗑️ \`delpppoe\` _user_
➕ \`addhotspot\` _user pass profile_
🎟️ \`vcr\` _kode profile_ — User=Pass + Comment
🗑️ \`delhotspot\` _user_

💰 *Billing:*
📊 \`ringkasan\` — Statistik billing
✅ \`lunas\` _ID_ — Tandai lunas ID tagihan (ringkasan dulu, balas *ya*)
💳 \`bayar\` _ID/nama nominal_ — Catat bayar pelanggan (ringkasan dulu, balas *ya*)
🧾 \`generate\` _bln thn_ — Generate tagihan (ringkasan dulu, balas *ya*)
ℹ️ Perintah uang tidak langsung jalan: periksa ringkasan target/nominal, balas *ya* untuk menjalankan atau *batal* (2 menit).

👥 *Pelanggan:*
⛔ \`isolir\` _ID_ — Suspend pelanggan
🟢 \`buka\` _ID_ — Aktifkan pelanggan

📱 *Device ONU:*
📋 \`listonu\` — Daftar semua ONU
📡 \`info\` / \`cekstatus\` _TAG_ — Status ONU
🔄 \`reboot\` _TAG_ — Restart ONU
📶 \`ganti ssid\` / \`gantissid\` _TAG_ _namaSSID_ — Ubah SSID ONU
🔑 \`ganti sandi\` / \`gantisandi\` _TAG_ _password_ — Ubah password ONU (min 8)
🤖 \`tanya\` / \`ai\` _pertanyaan_ — Tanya Asisten AI (atau kirim pertanyaan langsung)

${sep}
${footerInfo ? footerInfo : '💡 _Tanpa TAG = perintah untuk device yang terikat ke WA Anda._'}`;
}

export const whatsappStatus = {
  _connection: 'connecting',
  get connection() {
    try {
      const gw = waGatewayType();
      if (gw === 'fonnte') {
        const token = String(getSetting('fonnte_token', '') || '').trim();
        return token ? 'open' : 'close';
      }
      if (gw === 'meta') {
        const token = String(getSetting('meta_access_token', '') || '').trim();
        return (token && String(getSetting('meta_phone_number_id', '') || '').trim()) ? 'open' : 'close';
      }
      if (!waGatewayKnown(gw)) return 'close';
    } catch (_) {}
    return this._connection || 'connecting';
  },
  set connection(val) {
    this._connection = val;
  },
  _user: null,
  get user() {
    try {
      const gw = waGatewayType();
      if (gw === 'fonnte') {
        return { id: 'fonnte_gateway', name: 'Fonnte Gateway' };
      }
      if (gw === 'meta') {
        return { id: 'meta_gateway', name: 'Meta Cloud API' };
      }
    } catch (_) {}
    return this._user;
  },
  set user(val) {
    this._user = val;
  },
  _phoneNumber: null,
  get phoneNumber() {
    try {
      const gw = waGatewayType();
      if (gw === 'fonnte') return 'Fonnte Gateway';
      if (gw === 'meta') return getSetting('meta_phone_number_id', 'Meta API');
    } catch (_) {}
    return this._phoneNumber || this.user?.id?.split(':')[0] || '-';
  },
  set phoneNumber(val) {
    this._phoneNumber = val;
  },
  _pushName: null,
  get pushName() {
    try {
      const gw = waGatewayType();
      if (gw === 'fonnte') return 'Fonnte Gateway';
      if (gw === 'meta') return 'Meta Cloud API';
    } catch (_) {}
    return this._pushName || this.user?.name || '-';
  },
  set pushName(val) {
    this._pushName = val;
  },
  qr: null,
  qrImage: null,
  lastUpdate: getCurrentDateInTimezone(),
  lastOpenAt: null,
  reconnectAttempt: 0,
  nextReconnectAt: null
};

// Snapshot polos untuk JSON: getter status tidak boleh hilang/berubah
// saat res.json(), dan nomor pengirim terakhir tetap diketahui walau
// sesi sedang reconnect (UI membedakan status dari nomor terakhir).
export function getWhatsappStatusSnapshot() {
  const gateway = waGatewayType();
  const rawPhone = gateway === 'baileys'
    ? String(whatsappStatus._phoneNumber || whatsappStatus._user?.id || '')
    : String(whatsappStatus.phoneNumber || '');
  const digits = rawPhone.split('@')[0].split(':')[0].replace(/\D/g, '');
  return {
    connection: whatsappStatus.connection,
    gateway,
    enabled: (() => { try { return require('../utils/backupSchedule.js')
      .parseBooleanSetting(getSetting('whatsapp_enabled', true), true); }
      catch (_) { return true; } })(),
    user: whatsappStatus.user ? { id: whatsappStatus.user.id || null, name: whatsappStatus.user.name || null } : null,
    phoneNumber: digits.length >= 8 ? digits : null,
    senderPhone: digits.length >= 8 ? digits : null,
    pushName: whatsappStatus.pushName === '-' ? null : whatsappStatus.pushName,
    qr: whatsappStatus.qr || null,
    qrImage: whatsappStatus.qrImage || null,
    lastUpdate: whatsappStatus.lastUpdate || null,
    lastOpenAt: whatsappStatus.lastOpenAt || null,
    reconnectAttempt: whatsappStatus.reconnectAttempt || 0,
    nextReconnectAt: whatsappStatus.nextReconnectAt || null
  };
}

let currentSock = null;
let qrShownSinceStart = false;
let notifiedAdminForQr = false;
let isStarting = false;
let waSocketGeneration = 0;
let waReconnectTimer = null;
let waReconnectAttempt = 0;
function scheduleWaReconnect(delayMs) {
  if (waReconnectTimer) return;
  const delay = Math.max(500, Math.min(60000, Number(delayMs) || 3000));
  whatsappStatus.nextReconnectAt = new Date(Date.now() + delay).toISOString();
  waReconnectTimer = setTimeout(() => {
    waReconnectTimer = null;
    whatsappStatus.nextReconnectAt = null;
    startWhatsAppBot().catch(err => logger.error('WA reconnect: ' + err.message));
  }, delay);
  if (waReconnectTimer.unref) waReconnectTimer.unref();
}

export function isBotRunning() {
  return !!currentSock;
}

function loadWhatsappAdminSendList() {
  const list = getWhatsappAdminNumbers();
  const out = [];
  const seen = new Set();
  for (const n of list) {
    let digits = String(n).replace(/\D/g, '');
    if (!digits) continue;
    if (digits.startsWith('0')) digits = '62' + digits.slice(1);
    if (digits.length < 8) continue;
    if (seen.has(digits)) continue;
    seen.add(digits);
    out.push(digits);
  }
  return out;
}

/**
 * Alert monitoring (AP/ONT/PPPoE offline-pulih dsb): Telegram +
 * notifikasi aplikasi Admin/Teknisi, TIDAK PERNAH WhatsApp.
 * WA hanya daftar Imam (pembayaran wajib WA). Fungsi
 * dipertahankan agar pemanggil lama tidak bisa menghidupkan
 * spam WA monitoring lagi.
 */
export async function sendMonitoringAlert(message, priority = 'medium') {
  try {
    const crypto = require('crypto');
    const hash = crypto.createHash('sha256').update(String(message || '')).digest('hex').slice(0, 16);
    const day = new Date().toISOString().slice(0, 10);
    const created = require('./adminNotifyService').notify({
      dedupeKey: `monitoring_alert:${day}:${hash}`,
      type: 'monitoring_alert',
      severity: priority === 'high' ? 'critical' : 'warning',
      title: priority === 'high' ? '🚨 Monitoring: perlu perhatian' : '⚠️ Monitoring: perlu perhatian',
      body: String(message || '').replace(/\*/g, '').slice(0, 2000),
      speech: 'Peringatan monitoring. Mohon periksa Telegram atau aplikasi Admin/Teknisi.',
      payload: { priority }
    });
    return { success: true, appOnly: false, telegramViaAdminNotify: true,
      whatsappQueued: 0, created: Boolean(created),
      message: 'Alert monitoring masuk Telegram + notifikasi aplikasi, bukan WhatsApp.' };
  } catch (error) {
    logger.error(`[MonitoringAlert] Error notifikasi aplikasi: ${error.message}`);
    return { success: false, appOnly: false, whatsappQueued: 0, message: error.message };
  }
}

export function parseSpintax(text) {
  if (!text) return '';
  // Audit35: hanya pola spintax sah {A|B}; {nama}/kurung lain utuh.
  return require('./moneyAudit35Service').parseSpintax35(String(text));
}

// Audit38 integrasi: jalur spintax:false / tanpa kurung tetap
// memulihkan kurung fakta bertanda renderer (sentinel tidak
// boleh terkirim sebagai karakter kontrol), sama seperti
// pintu whatsappService Audit38 #9.
function restoreFactBracesBot(text) {
  return require('../utils/ticketGreeting')
    .restoreFactBraces(String(text ?? ''));
}

export async function simulateHumanTyping(sock, jid, text = '') {
  if (!sock || !jid) return;
  try {
    await sock.sendPresenceUpdate('composing', jid);
    const textLen = String(text || '').length;
    const typingDuration = Math.min(Math.max(textLen * 35, 1200), 4000);
    await new Promise(resolve => setTimeout(resolve, typingDuration));
    await sock.sendPresenceUpdate('paused', jid);
  } catch (err) {
    // Non-critical, ignore presence errors
  }
}

function waDigits62(to) {
  let digits = String(to || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (digits.startsWith('8')) digits = '62' + digits;
  return digits;
}
// Hasil kirim terstruktur: sent terbukti, provenFailed terbukti
// tidak terkirim (fallback aman), uncertain mungkin sudah sampai
// (JANGAN fallback/kirim ulang — anti pesan dobel).
function waSendResult(sent, provenFailed, extra = {}) {
  const ok = sent === true;
  const proven = !ok && provenFailed === true;
  return { sent: ok, success: ok, provenFailed: proven,
    uncertain: !ok && !proven, unknownShape: !ok && !proven, ...extra };
}
function waResultFromError(err) {
  if (err && (err.code === 'WA_SEND_UNCERTAIN' || err.uncertain === true)) {
    return waSendResult(false, false);
  }
  if (err && err.provenFailed === true) return waSendResult(false, true);
  // Error jaringan/timeout/respons hilang sesudah kirim berangkat
  // tidak membuktikan pesan gagal: uncertain.
  return waSendResult(false, false);
}
function mediaPublicUrl(options = {}) {
  const raw = String(options.url || options.imageUrl || options.documentUrl || options.mediaUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.username || u.password) return '';
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.toString() : '';
  } catch (_) { return ''; }
}
// Meta Cloud API media sungguhan: upload buffer ke /media lalu
// kirim type image/document dengan media id. Sukses hanya bila
// respons memuat messages[0].id. Kegagalan = false jujur supaya
// pemanggil bisa fallback teks; caption saja TIDAK diklaim media.
async function sendMetaMedia(to, buffer, kind, caption, filename, mimetype) {
  const phone = waDigits62(to);
  if (!/^62\d{8,13}$/.test(phone)) return waSendResult(false, true);
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!buf.length) return waSendResult(false, true);
  const phoneNumberId = String(getSetting('meta_phone_number_id', '') || '').trim();
  const accessToken = String(getSetting('meta_access_token', '') || '').trim();
  if (!phoneNumberId || !accessToken) {
    logger.error('[WA Meta media] Meta Cloud API belum dikonfigurasi; media tidak terkirim.');
    return waSendResult(false, true);
  }
  const mime = String(mimetype || (kind === 'image' ? 'image/jpeg' : 'application/pdf')).trim();
  const name = String(filename || (kind === 'image' ? 'gambar.jpg' : 'dokumen.pdf')).trim();
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([buf], { type: mime }), name);
  let up;
  try {
    up = await fetch(`https://graph.facebook.com/v18.0/${encodeURIComponent(phoneNumberId)}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      body: form
    });
  } catch (e) {
    // Upload belum menjadi pesan ke penerima: fallback teks aman.
    logger.error('[WA Meta media] Upload media gagal jaringan: ' +
      moneyPolicy.redactSensitiveText(String(e && e.message || e)).slice(0, 200));
    return waSendResult(false, true);
  }
  const upData = await up.json().catch(() => null);
  const mediaId = String(upData?.id || '').trim();
  if (!up.ok || !mediaId) {
    logger.error('[WA Meta media] Upload media gagal: ' +
      moneyPolicy.redactSensitiveText(String(upData?.error?.message || ('HTTP ' + up.status))).slice(0, 200));
    return waSendResult(false, true);
  }
  const mediaObj = kind === 'image'
    ? { id: mediaId, caption: String(caption || '') }
    : { id: mediaId, caption: String(caption || ''), filename: name };
  let res;
  try {
    res = await fetch(`https://graph.facebook.com/v18.0/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual',
        to: phone, type: kind, [kind]: mediaObj
      })
    });
  } catch (e) {
    logger.error('[WA Meta media] Kirim media uncertain: ' +
      moneyPolicy.redactSensitiveText(String(e && e.message || e)).slice(0, 200));
    return waSendResult(false, false);
  }
  const data = await res.json().catch(() => null);
  const msgId = String(data?.messages?.[0]?.id || '').trim();
  if (!res.ok || !msgId) {
    logger.error('[WA Meta media] Kirim media gagal: ' +
      moneyPolicy.redactSensitiveText(String(data?.error?.message || ('HTTP ' + res.status))).slice(0, 200));
    // HTTP ok tanpa ID pesan = uncertain; penolakan HTTP = proven.
    return waSendResult(false, !res.ok);
  }
  return waSendResult(true, false, { messageId: msgId, gateway: 'meta' });
}


/* Sapaan sopan WA pelanggan di corong Baileys/Fonnte/Meta.
 * Hanya recipientRole pelanggan/pembeli; seller/admin/teknisi
 * tidak diubah. Nama eksplisit '' = gabungan -> cukup Kak;
 * tanpa nama eksplisit dicari satu pelanggan nomor tujuan,
 * banyak pelanggan satu nomor -> nama tidak ditebak. */
// Audit43 #6: spintax:false pelanggan (termasuk role legacy)
// diabaikan sama whatsappService; admin/internal dihormati.
function spintaxAllowed43(options = {}) {
  if (options.spintax !== false) return true;
  const role = String(options.recipientRole || '').trim().toLowerCase()
    .replace(/[\s-]+/g, '_').replace(/_+/g, '_');
  return ['customer', 'payment_customer'].includes(role);
}
function customerGreetingText(to, text, options = {}) {
  const role = String(options.recipientRole || '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/_+/g, '_'); // Audit43 #6
  if (!['customer', 'payment_customer'].includes(role) ||
      /seller|agent/i.test(String(options.eventType || '')) ||
      options.noCustomerGreeting || !String(text || '').trim()) {
    return text;
  }
  let name = options.customerName !== undefined ? options.customerName
    : (options.greetingName !== undefined ? options.greetingName : undefined);
  if (name === undefined) {
    name = '';
    try {
      const suffix = String(to || '').replace(/\D/g, '').slice(-10);
      if (suffix.length >= 9) {
        const rows = db.prepare(
          'SELECT name, phone FROM customers WHERE phone LIKE ?')
          .all('%' + suffix).filter((r) =>
            String(r.phone || '').replace(/\D/g, '').slice(-10) === suffix);
        if (rows.length === 1) name = rows[0].name || '';
      }
    } catch (_) {}
  }
  return ticketGreeting.ensureCustomerMessage(text, {
    name: name || '',
    context: options.customerContext || options.context ||
      ((() => { const c = String(options.category || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
        return c === 'otp' ? 'otp' : c === 'broadcast' ? 'broadcast'
          : c === 'isolir' ? 'isolir' : c === 'payment' ? 'payment_success'
          : c === 'manual' ? 'manual' : ''; })()),
  });
}

export async function sendWA(to, text, options = {}) {
  if (!options.__waGuarded) {
    return waGuard.run({ to, text, category: options.category, allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey, eventType: options.eventType, recipientRole: options.recipientRole, onHeld: options.onHeld },
      () => sendWA(to, text, { ...options, __waGuarded: true }));
  }
  const gatewayType = waGatewayType();
  if (!waGatewayKnown(gatewayType)) {
    logger.error('[WA sendWA] Gateway WA tidak dikenal; pesan tidak dikirim.');
    return false;
  }
  // Audit37 integrasi: caption gambar melewati saringan yang
  // sama dengan teks (spintax + hint BUKA per gateway/peran);
  // dulu caption mentah lolos ke teknisi/Fonnte-Meta.
  const captionText = () => {
    let t = text;
    if (spintaxAllowed43(options) && typeof t === 'string' &&
        t.includes('{') && t.includes('}')) t = parseSpintax(t);
    else if (typeof t === 'string') t = restoreFactBracesBot(t);
    try {
      const brute36 = require('./bruteUnblockService');
      t = brute36.bruteAlertHintText(t, gatewayType,
        { isAdmin: brute36.isBukaAdminRole(options.recipientRole) });
    } catch (_) {}
    return customerGreetingText(to, t, options);
  };
  if (options && options.image) {
    const imgRes = await sendWAImageDetailed(to, options.image,
      captionText(), options);
    if (imgRes.sent) return waSendResult(true, false,
      { imageSent: true, gateway: gatewayType,
        messageId: imgRes.messageId || null });
    if (!imgRes.provenFailed) {
      // Uncertain: gambar mungkin sudah sampai; fallback teks
      // akan menjadi pesan dobel. Audit 26 #2: lempar
      // WA_SEND_UNCERTAIN (bukan false) agar waGuard mencatat
      // dedupe uncertain dan antrean tidak retry membabi buta.
      logger.warn('[WA sendWA] Status kirim gambar belum terbukti (uncertain); fallback teks dibatalkan agar tidak dobel.');
      throw waGuard.uncertainError(new Error('kirim gambar WhatsApp hasilnya tidak pasti'));
    }
    if (options.requireImage) {
      // Pemanggil wajib gambar (BC28 QRIS): fallback teks tanpa
      // QR tidak boleh ditandai terkirim; gagal terbukti ini
      // aman dicoba lagi utuh tanpa dobel teks.
      logger.warn('[WA sendWA] Kirim gambar terbukti gagal dan gambar wajib; fallback teks dibatalkan.');
      return waSendResult(false, true, { imageSent: false, gateway: gatewayType });
    }
    logger.warn('[WA sendWA] Kirim gambar terbukti gagal, mencoba fallback kirim teks biasa...');
  }

  let finalText = text;
  if (spintaxAllowed43(options) && typeof text === 'string' && text.includes('{') && text.includes('}')) {
    finalText = parseSpintax(text);
  } else if (typeof finalText === 'string') {
    finalText = restoreFactBracesBot(finalText);
  }
  // BUKA blokir: petunjuk hanya penerima admin terbukti
  // (audit36 #9); teknisi/peran tak dikenal tanpa hint dan
  // hint lama dibuang. Gateway webhook (Fonnte/Meta): arahan jujur panel admin/Baileys, bukan janji BUKA (Audit37 #3).
  try {
    const brute36 = require('./bruteUnblockService');
    finalText = brute36.bruteAlertHintText(finalText, gatewayType,
      { isAdmin: brute36.isBukaAdminRole(options.recipientRole) });
  } catch (_) {}
  finalText = customerGreetingText(to, finalText, options);

  if (gatewayType === 'fonnte') {
    try {
      const fonnteWAService = require('./fonnteWhatsappService');
      const res = await fonnteWAService.sendFonnteMessage(to, finalText, options);
      const norm = moneyPolicy.normalizeWaSendResult(res);
      if (!norm.sent && norm.uncertain) {
        throw waGuard.uncertainError(new Error('kirim Fonnte hasilnya tidak pasti'));
      }
      return norm.sent;
    } catch (err) {
      logger.error('[WA Fonnte sendWA] Gagal kirim pesan:', moneyPolicy.redactSensitiveText(err.message));
      // Gagal terbukti sebelum/saat ditolak gateway = false
      // (boleh retry); uncertain wajib naik sebagai kode.
      if (err && (err.uncertain === true || err.code === 'WA_SEND_UNCERTAIN')) {
        throw waGuard.isUncertainError(err) ? err : waGuard.uncertainError(err);
      }
      return false;
    }
  }

  if (gatewayType === 'meta') {
    try {
      const metaWAService = require('./metaWhatsappService');
      const metaRes = options.templateName
        ? await metaWAService.sendMetaTemplateMessage(
            to, options.templateName, options.langCode || 'id', options.parameters || [])
        : await metaWAService.sendMetaTextMessage(to, finalText);
      const norm = moneyPolicy.normalizeWaSendResult(metaRes);
      if (!norm.sent && norm.uncertain) {
        throw waGuard.uncertainError(new Error('kirim Meta hasilnya tidak pasti'));
      }
      return norm.sent;
    } catch (err) {
      logger.error('[WA Meta sendWA] Gagal kirim pesan:', moneyPolicy.redactSensitiveText(err.message));
      if (err && (err.uncertain === true || err.code === 'WA_SEND_UNCERTAIN')) {
        throw waGuard.isUncertainError(err) ? err : waGuard.uncertainError(err);
      }
      return false;
    }
  }

  if (!currentSock || whatsappStatus._connection !== 'open') {
    logger.warn('WhatsApp: Gagal kirim pesan, bot belum terhubung.');
    return false;
  }
  try {
    const digits = waDigits62(to);
    if (!digits) return false;
    const jid = digits + '@s.whatsapp.net';
    logger.info(`[WA sendWA] Mengirim ke ${maskLogId(jid)}`);
    const result = await currentSock.sendMessage(jid, { text: finalText });
    assertBaileysSent(result);
    if (result.message) cacheSentMessage(result.key, result.message);
    // Peta messageId peringatan -> IP/MAC untuk balas BUKA.
    try {
      const m35 = require('./bruteUnblockService');
      const parsedAlert = m35.parseBruteAlertTargets(finalText);
      if (parsedAlert.isAlert && result.key && result.key.id &&
          (parsedAlert.ips.length || parsedAlert.macs.length)) {
        m35.recordBruteAlertMessage(db, { messageId: result.key.id,
          ip: parsedAlert.ips[0] || '', mac: parsedAlert.macs[0] || '' });
      }
    } catch (_) {}
    logger.info('[WA sendWA] sendMessage sukses (ID pesan terbukti).');
    return true;
  } catch (e) {
    // Audit 26 #2: error SESUDAH sendMessage dipanggil (termasuk
    // respons tanpa ID pesan) tidak membuktikan pesan gagal —
    // mungkin sudah terkirim. Lempar WA_SEND_UNCERTAIN agar
    // waGuard mencatat dedupe uncertain dan antrean
    // (techWaNotify) menandai uncertain, bukan kirim ulang dobel.
    // Gagal terbukti SEBELUM kirim (bot putus/nomor kosong di
    // atas) tetap return false dan boleh dicoba lagi.
    logger.error('[WA sendWA] Gagal kirim WA (uncertain):', moneyPolicy.redactSensitiveText(e.message));
    throw waGuard.uncertainError(e);
  }
}

export async function sendWAImageDetailed(to, imageBuffer, caption = '', options = {}) {
  if (!options.__waGuarded) {
    const guarded = await waGuard.run({ to, text: caption, category: options.category, allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey, eventType: options.eventType, recipientRole: options.recipientRole, onHeld: options.onHeld },
      () => sendWAImageDetailed(to, imageBuffer, caption, { ...options, __waGuarded: true }));
    // Ditahan waGuard = terbukti tidak berangkat (bukan uncertain).
    return guarded && typeof guarded === 'object' ? guarded : waSendResult(false, true, { held: true });
  }
  const gatewayType = waGatewayType();
  if (!waGatewayKnown(gatewayType)) {
    logger.error('[WA sendWAImage] Gateway WA tidak dikenal; gambar tidak dikirim.');
    return waSendResult(false, true);
  }
  let finalCaption = caption;
  if (spintaxAllowed43(options) && typeof caption === 'string' && caption.includes('{') && caption.includes('}')) {
    finalCaption = parseSpintax(caption);
  } else if (typeof finalCaption === 'string') {
    finalCaption = restoreFactBracesBot(finalCaption);
  }
  finalCaption = customerGreetingText(to, finalCaption, options);

  if (gatewayType === 'fonnte') {
    // Fonnte mengirim gambar buffer lokal sebagai file multipart
    // (parameter file), message menjadi caption; URL publik
    // hanya cadangan bila buffer kosong. BC28 QRIS tidak lagi
    // mati hanya karena gateway bukan Baileys.
    const url = mediaPublicUrl(options);
    const hasBuffer = Buffer.isBuffer(imageBuffer) && imageBuffer.length > 0;
    if (!hasBuffer && !url) {
      logger.warn('[WA Fonnte sendWAImage] Gambar kosong tanpa URL publik; media tidak dikirim.');
      return waSendResult(false, true, { imageSent: false });
    }
    try {
      const fonnteWAService = require('./fonnteWhatsappService');
      const res = await fonnteWAService.sendFonnteMessage(to, finalCaption,
        { ...options, ...(hasBuffer ? { image: imageBuffer } : { url }),
          filename: options.filename || 'gambar.jpg' });
      return waSendResult(res && res.sent === true, !(res && res.sent === true) && !(res && (res.uncertain === true || res.provenFailed === false)), { messageId: res?.messageId || null, gateway: 'fonnte', imageSent: Boolean(res && res.sent === true && res.imageSent === true) });
    } catch (err) {
      logger.error('[WA Fonnte sendWAImage] Gagal kirim image:', moneyPolicy.redactSensitiveText(err.message));
      return waResultFromError(err);
    }
  }

  if (gatewayType === 'meta') {
    try {
      // Satu pintu Meta image (upload /media + caption maks
      // 1024; teks lebih panjang dikirim utuh + gambar caption
      // pendek) sama jalur whatsappService/BC28.
      const metaWAService = require('./metaWhatsappService');
      const res = await metaWAService.sendMetaImageMessage(
        to, finalCaption, imageBuffer,
        { ...options, filename: options.filename || 'gambar.jpg',
          mimetype: options.mimetype || 'image/jpeg' });
      return waSendResult(res && res.sent === true, false,
        { messageId: res?.messageId || null, gateway: 'meta',
          imageSent: Boolean(res && res.imageSent === true) });
    } catch (err) {
      logger.error('[WA Meta sendWAImage] Gagal kirim image:', moneyPolicy.redactSensitiveText(err.message));
      return waResultFromError(err);
    }
  }

  if (!currentSock || whatsappStatus._connection !== 'open') {
    logger.warn('WhatsApp: Gagal kirim pesan, bot belum terhubung.');
    return waSendResult(false, true);
  }
  try {
    const digits = waDigits62(to);
    if (!digits) return waSendResult(false, true);
    const jid = digits + '@s.whatsapp.net';
    const img = Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer || []);
    if (!img.length) return waSendResult(false, true);
    const result = await currentSock.sendMessage(jid, { image: img, caption: String(finalCaption || '') });
    assertBaileysSent(result);
    if (result.message) cacheSentMessage(result.key, result.message);
    return waSendResult(true, false, { gateway: 'baileys', imageSent: true });
  } catch (e) {
    // Audit 26 #2: sama seperti teks — error sesudah
    // sendMessage gambar = uncertain, lempar kodenya agar
    // dedupe uncertain tercatat dan fallback teks/antrean
    // tidak mengirim dobel. Gagal sebelum kirim (bot putus,
    // nomor/buffer kosong di atas) tetap provenFailed.
    logger.error('Gagal kirim WA image (uncertain):', moneyPolicy.redactSensitiveText(e.message));
    throw waGuard.uncertainError(e);
  }
}

export async function sendWADocumentDetailed(to, documentBuffer, filename = 'Invoice.pdf', caption = '', mimetype = 'application/pdf', options = {}) {
  if (!options.__waGuarded) {
    const guarded = await waGuard.run({ to, text: caption || filename, category: options.category, allowDuplicate: options.allowDuplicate, dedupeKey: options.dedupeKey, eventType: options.eventType, recipientRole: options.recipientRole, onHeld: options.onHeld },
      () => sendWADocumentDetailed(to, documentBuffer, filename, caption, mimetype, { ...options, __waGuarded: true }));
    return guarded && typeof guarded === 'object' ? guarded : waSendResult(false, true, { held: true });
  }
  const gatewayType = waGatewayType();
  if (!waGatewayKnown(gatewayType)) {
    logger.error('[WA sendWADocument] Gateway WA tidak dikenal; dokumen tidak dikirim.');
    return waSendResult(false, true);
  }
  let finalCaption = caption;
  if (spintaxAllowed43(options) && typeof caption === 'string' && caption.includes('{') && caption.includes('}')) {
    finalCaption = parseSpintax(caption);
  } else if (typeof finalCaption === 'string') {
    finalCaption = restoreFactBracesBot(finalCaption);
  }
  finalCaption = customerGreetingText(to, finalCaption, options);

  if (gatewayType === 'fonnte') {
    const url = mediaPublicUrl(options);
    if (!url) {
      logger.warn('[WA Fonnte sendWADocument] Dokumen buffer tanpa URL publik; Fonnte tidak bisa mengirim PDF ini.');
      return waSendResult(false, true);
    }
    try {
      const fonnteWAService = require('./fonnteWhatsappService');
      const res = await fonnteWAService.sendFonnteMessage(to, finalCaption,
        { ...options, url, filename: filename || options.filename || 'Invoice.pdf' });
      return waSendResult(res && res.sent === true, !(res && res.sent === true) && !(res && (res.uncertain === true || res.provenFailed === false)), { messageId: res?.messageId || null, gateway: 'fonnte' });
    } catch (err) {
      logger.error('[WA Fonnte sendWADocument] Gagal kirim dokumen:', moneyPolicy.redactSensitiveText(err.message));
      return waResultFromError(err);
    }
  }

  if (gatewayType === 'meta') {
    try {
      return await sendMetaMedia(to, documentBuffer, 'document', finalCaption,
        filename || 'Invoice.pdf', mimetype || 'application/pdf');
    } catch (err) {
      logger.error('[WA Meta sendWADocument] Gagal kirim dokumen:', moneyPolicy.redactSensitiveText(err.message));
      return waResultFromError(err);
    }
  }

  if (!currentSock || whatsappStatus._connection !== 'open') {
    logger.warn('WhatsApp: Gagal kirim dokumen, bot belum terhubung.');
    return waSendResult(false, true);
  }
  try {
    const digits = waDigits62(to);
    if (!digits) return waSendResult(false, true);
    const jid = digits + '@s.whatsapp.net';
    const doc = Buffer.isBuffer(documentBuffer) ? documentBuffer : Buffer.from(documentBuffer || []);
    if (!doc.length) return waSendResult(false, true);
    const result = await currentSock.sendMessage(jid, {
      document: doc,
      mimetype: mimetype || 'application/pdf',
      fileName: filename || 'Document.pdf',
      caption: String(finalCaption || '')
    });
    assertBaileysSent(result);
    if (result.message) cacheSentMessage(result.key, result.message);
    return waSendResult(true, false, { gateway: 'baileys', imageSent: true });
  } catch (e) {
    logger.error('Gagal kirim WA document (uncertain):', moneyPolicy.redactSensitiveText(e.message));
    throw waGuard.uncertainError(e);
  }
}
export async function sendWAImage(to, imageBuffer, caption = '', options = {}) {
  const res = await sendWAImageDetailed(to, imageBuffer, caption, options);
  return res.sent === true;
}
export async function sendWADocument(to, documentBuffer, filename = 'Invoice.pdf', caption = '', mimetype = 'application/pdf', options = {}) {
  const res = await sendWADocumentDetailed(to, documentBuffer, filename, caption, mimetype, options);
  return res.sent === true;
}
export async function restartWhatsAppBot() {
  logger.info('WhatsApp: Memulai ulang bot...');
  waSocketGeneration++;
  if (waReconnectTimer) { clearTimeout(waReconnectTimer); waReconnectTimer = null; }
  whatsappStatus.connection = 'connecting';
  whatsappStatus.nextReconnectAt = null;
  if (currentSock) {
    try { currentSock.ev.removeAllListeners(); } catch (_) {}
    try { currentSock.end(); } catch (e) {
      logger.error('WhatsApp: Gagal menghentikan socket lama:', e.message);
    }
    currentSock = null;
  }
  scheduleWaReconnect(1000);
}

let defaultLidStore = null;
export function getDefaultLidStore() {
  if (!defaultLidStore) {
    try {
      const lidMapPath = waLidMapFileOrDefault(projectRoot, getSetting('whatsapp_lid_map_file', 'data/wa-lid-map.json'));
      defaultLidStore = new WaLidStore(lidMapPath);
    } catch (e) {
      logger.warn('[WA] WaLidStore init warning: ' + e.message);
    }
  }
  return defaultLidStore;
}


/**
 * Universal WhatsApp Bot Command Processor
 * Dapat dipanggil oleh Baileys, Fonnte Webhook, maupun Meta Cloud API Webhook
 */
/**
 * Deteksi Perintah Administratif Berbahasa Alami (Natural Language Admin Commands)
 * Contoh:
 * - "tolong dong lunasin pelanggan sobirin karena sudah bayar?"
 * - "lunasin tagihan sobirin"
 * - "buka isolir sobirin karena sudah bayar"
 * - "tolong isolir pelanggan sobirin karena nunggak"
 */
export function detectAdminNaturalCommand(text) {
  if (!text || typeof text !== 'string') return null;
  // Pertanyaan ("bisa ...?", "apakah ...?") TIDAK pernah dieksekusi
  // langsung (audit16): ditandai agar pemanggil wajib ringkasan +
  // konfirmasi, sama seperti bahasa alami lain.
  const isQuestion = /\?\s*$/.test(text.trim()) ||
    /^\s*(?:apakah|bolehkah|bisa)\b/i.test(text);
  let clean = text.trim();
  // Buang tanda baca akhir seperti '?', '!', '.', ','
  clean = clean.replace(/[\?\!\.,]+$/, '').trim();
  if (clean.length < 4) return null;

  const prefix = '^(?:(?:tolong|minta tolong|mohon|apakah bisa|bisa tolong|apakah|bolehkah|boleh|bisa|dong)\\s+)*';
  const target = '(?:pelanggan\\s+|tagihan\\s+|user\\s+|akun\\s+|atas\\s+nama\\s+|si\\s+)*([a-zA-Z0-9_\\-\\.\\s]+?)';
  const suffix = '(?:\\s+(?:karena|sudah|udah|karna|nunggak|belum|yg|yang|via|sebesar|secepatnya|dong|ya|yah)\\b.*|$)';

  // 1. Cek Buka Isolir (ditaruh sebelum isolir agar tidak bentrok)
  const bukaMatch = clean.match(new RegExp(prefix + '(?:buka\\s+isolir|unisolir|buka|aktifkan(?:\\s+kembali)?)\\s+' + target + suffix, 'i'));
  if (bukaMatch && bukaMatch[1] && bukaMatch[1].trim()) {
    const t = bukaMatch[1].trim();
    if (!['tagihan', 'pelanggan', 'user', 'menu', 'info'].includes(t.toLowerCase())) {
      return { action: 'buka', target: t, raw: text, isQuestion };
    }
  }

  // 2. Cek Isolir
  const isolirMatch = clean.match(new RegExp(prefix + '(?:isolir|suspend|putus(?:\\s+sementara)?)\\s+' + target + suffix, 'i'));
  if (isolirMatch && isolirMatch[1] && isolirMatch[1].trim()) {
    const t = isolirMatch[1].trim();
    if (!['tagihan', 'pelanggan', 'user', 'menu', 'info'].includes(t.toLowerCase())) {
      return { action: 'isolir', target: t, raw: text, isQuestion };
    }
  }

  // 3. Cek Lunas
  const lunasMatch = clean.match(new RegExp(prefix + '(?:lunasin|tandai\\s+lunas|lunaskan|bayarkan|set\\s+lunas|lunas)\\s+' + target + suffix, 'i'));
  if (lunasMatch && lunasMatch[1] && lunasMatch[1].trim()) {
    const t = lunasMatch[1].trim();
    if (!['tagihan', 'pelanggan', 'user', 'menu', 'info'].includes(t.toLowerCase())) {
      return { action: 'lunas', target: t, raw: text, isQuestion };
    }
  }

  return null;
}

/**
 * Perintah eksplisit format baku tetap langsung (audit16), terutama
 * `lunas IDTAGIHAN`. Bahasa alami (tolong/bisa/lunasin/buka isolir/
 * karena .../pertanyaan) wajib ringkasan + konfirmasi dulu.
 */
export function isExplicitWaAdminCommand(text) {
  const t = String(text || '').trim();
  if (/^\/?lunas\s+\d+[.!]?$/i.test(t)) return true;
  if (/^\/?lunas\s+[A-Za-z0-9_.\-@]+[.!]?$/i.test(t)) return true;
  if (/^\/?isolir\s+[A-Za-z0-9_.\-@]+[.!]?$/i.test(t)) return true;
  if (/^\/?buka\s+(?!isolir\b)[A-Za-z0-9_.\-@]+[.!]?$/i.test(t)) return true;
  return false;
}

async function createWaAdminVoucher(code, profile, password) {
  const cleanCode = String(code || '').trim();
  if (!/^[A-Za-z0-9]{6,16}$/.test(cleanCode)) {
    throw new Error('Kode voucher manual wajib 6-16 karakter huruf/angka agar tidak mudah ditebak.');
  }
  const voucherRouter = mikrotikSvc.voucherRouterInfo
    ? mikrotikSvc.voucherRouterInfo().voucherRouter : null;
  const routerId = voucherRouter && voucherRouter.id != null ? voucherRouter.id : null;
  if (routerId == null) throw new Error('MikroTik Voucher utama belum teridentifikasi; voucher tidak dibuat agar tidak salah router.');
  // Guard bersama audit30: paket Nonaktif (atau status tak
  // terbaca) ditolak sebelum user MikroTik dibuat, sama seperti
  // Cindy/Telegram/web/API/seller.
  const pkg = assertVoucherPackageSellable(db, routerId, profile).row;
  let limit = pkg && pkg.validity ? String(pkg.validity) : '';
  const profiles = await mikrotikSvc.getHotspotUserProfiles(routerId);
  const prof = (profiles || []).find((x) => String(x.name || '') === String(profile));
  if (!prof) throw new Error(`Profil ${profile} tidak ditemukan di MikroTik Voucher; voucher tidak dibuat.`);
  if (!limit) {
    const meta = parseMikhmonOnLogin(prof.onLogin || prof['on-login']);
    if (meta && meta.validity) limit = String(meta.validity);
  }
  if (!limit) throw new Error(`Durasi paket ${profile} belum terbaca; voucher tidak dibuat tanpa limit-uptime.`);
  const cleanPass = password === undefined ? cleanCode : String(password || '').trim();
  if (cleanPass.length < 6) throw new Error('Password hotspot manual wajib minimal 6 karakter.');
  // Fondasi remc otomatis tanpa konfirmasi sebelum user dibuat.
  await ensureVoucherProfileFoundation({
    profile: prof, routerId, pkg, mikrotikService: mikrotikSvc,
    audit: ({ action, entityType, entityId, details }) =>
      require('./auditTrailService.js').logAuditTrail({
        action, entity_type: entityType,
        entity_id: String(entityId ?? ''),
        actor_type: 'admin', actor_id: 'wa-admin',
        actor_name: 'Admin WA',
        details: { ...details, via: 'wa-admin' } })
  });
  const comment = buildMikhmonVoucherComment({ batchId: 0, owner: 'AdminWA', validity: limit });
  await mikrotikSvc.addHotspotUser({
    server: 'all', name: cleanCode, password: cleanPass, profile: String(profile),
    'limit-uptime': limit, comment
  }, routerId);
  return { code: cleanCode, limit, comment };
}

/**
 * Eksekusi Perintah Admin: Melunasi Tagihan
 */
export async function executeAdminLunas(targetIdRaw, reply, currentSockInstance, currentLidStore) {
  logger.info('[WA lunas] Memulai pemrosesan lunas.');
  try {
    const keyRaw = String(targetIdRaw || '').trim();
    if (!keyRaw) {
      logger.warn(`[WA lunas] Target kosong!`);
      await reply('❌ Format: `lunas IDTAGIHAN` atau `lunas nama/nohp/pppoe/tag`');
      return true;
    }

    let targetInvId = null;
    let targetInv = null;
    const invPrefix = keyRaw.match(/^(?:INV|TAGIHAN)[-# ]?(\d+)$/i);
    const custPrefix = keyRaw.match(/^(?:PEL|PELANGGAN|CUST)[-# ]?(\d+)$/i);
    const isNumeric = /^\d+$/.test(keyRaw);
    if (invPrefix) {
      targetInvId = Number(invPrefix[1]);
      targetInv = billingSvc.getInvoiceById(targetInvId);
    } else if (isNumeric) {
      targetInvId = Number(keyRaw);
      targetInv = billingSvc.getInvoiceById(targetInvId);
      // Audit32: angka polos ambigu bila ID invoice dan ID
      // pelanggan sama-sama ada dengan tagihan berbeda.
      const custById = customerSvc.getCustomerById(Number(keyRaw));
      if (targetInv && custById && Number(targetInv.customer_id) !== Number(custById.id)) {
        const custUnpaid = billingSvc.getUnpaidInvoicesByCustomerId(custById.id) || [];
        if (custUnpaid.length) {
          await reply(`⚠️ Angka *${keyRaw}* ambigu: bisa Invoice #${targetInv.id} (${targetInv.customer_name || '-'}) atau Pelanggan ${custById.name} (tagihan #${custUnpaid[0].id}).\nKirim tegas: \`lunas INV-${targetInv.id}\` atau \`lunas PEL-${custById.id}\`. Tidak ada yang dilunasi.`);
          return true;
        }
      }
      logger.info(`[WA lunas] Pencarian invoice selesai: ditemukan=${!!targetInv}`);
    }

    // Jika belum ditemukan sebagai ID invoice langsung, cari customer & ambil tagihan tertunggaknya
    if (!targetInv) {
      let cust =
        (custPrefix ? customerSvc.getCustomerById(Number(custPrefix[1])) : null) ||
        (isNumeric ? customerSvc.getCustomerById(Number(keyRaw)) : null) ||
        (invPrefix || custPrefix ? null : customerSvc.findCustomerByAny(keyRaw));
      logger.info(`[WA lunas] Pencarian pelanggan selesai: ditemukan=${!!cust}`);

      if (!cust) {
        const candidates = customerSvc.getAllCustomers(keyRaw) || [];
        const unique = Array.from(new Map(candidates.map(c => [c.id, c])).values());
        logger.info(`[WA lunas] Ditemukan ${unique.length} kandidat unik`);
        if (unique.length === 1) {
          cust = customerSvc.getCustomerById(unique[0].id);
          logger.info('[WA lunas] Menggunakan kandidat tunggal.');
        } else if (unique.length > 1) {
          const top = unique.slice(0, 5).map(c =>
            `- ID:${c.id} • ${c.name || '-'} • ${c.phone || '-'} • PPPoE:${c.pppoe_username || '-'}`
          ).join('\n');
          await reply(`⚠️ Nama/ID tidak spesifik. Ditemukan ${unique.length} pelanggan:\n\n${top}\n\nKirim ulang: \`lunas IDPELANGGAN\` atau \`lunas NOHP/PPPOE/TAG\``);
          return true;
        }
      }

      if (cust) {
        const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(cust.id);
        logger.info(`[WA lunas] Tagihan belum dibayar: ${unpaid ? unpaid.length : 0}`);
        if (unpaid && unpaid.length > 0) {
          targetInv = unpaid[0];
          targetInvId = targetInv.id;
        } else {
          await reply(`✅ Pelanggan *${cust.name}* tidak memiliki tagihan menunggak.`);
          return true;
        }
      }
    }

    if (!targetInv) {
      logger.warn('[WA lunas] Invoice/pelanggan tidak ditemukan.');
      await reply(`❌ Tagihan atau Pelanggan *${keyRaw}* tidak ditemukan.`);
      return true;
    }
    if (targetInvId != null) {
      const enriched = billingSvc.getInvoiceById(targetInvId);
      if (enriched) targetInv = enriched;
    }
    if (targetInv && moneyPolicy.isPaidInvoiceStatus(targetInv.status)) {
      await reply(`✅ Invoice *#${targetInv.id}* sudah berstatus LUNAS sebelumnya. Tidak dibuatkan struk baru.`);
      return true;
    }

    const paidRes = billingSvc.markAsPaid(targetInvId, 'WA Bot Admin', 'Paid via WhatsApp Command', { type: 'whatsapp_admin', name: 'Admin WA Bot' });
    if (!paidRes || paidRes.changes !== 1) {
      if (paidRes && paidRes.alreadyPaid) {
        await reply(`✅ Invoice *#${targetInvId}* sudah LUNAS sebelumnya. Tidak dibuatkan struk baru.`);
      } else {
        await reply(`❌ Invoice *#${targetInvId}* tidak dilunaskan: ${paidRes?.error || 'status/nominal tidak sah'}.`);
      }
      return true;
    }

    const customer = customerSvc.getCustomerById(targetInv.customer_id);
    const formatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 });
    const customerName = String(targetInv.customer_name || customer?.name || '-');
    const notifyTag = customer?.genieacs_tag || customer?.pppoe_username || customer?.phone || targetInv.customer_phone || targetInv.genieacs_tag || '';
    const custIdDisplay = customer?.id || targetInv.customer_id || '-';
    const packageName = customer?.package_name || targetInv.package_name || '-';
    const periodStr = formatIndonesianPeriod(targetInv.period_month, targetInv.period_year);
    const totalBayarStr = formatter.format(Number(targetInv.amount || 0));

    const tz = getSetting('timezone', 'Asia/Jakarta');
    let tzSuffix = 'WIB';
    if (/Makassar|Ujung_Pandang|Bali|Pontianak|Banjarmasin|Manado|Mataram|Kupang/i.test(tz)) tzSuffix = 'WITA';
    else if (/Jayapura|Ambon|Papua|Maluku/i.test(tz)) tzSuffix = 'WIT';

    const nowTimeStr = `${formatDateLocal(new Date())} ${tzSuffix}`;

    // Ambil seluruh sisa invoice yang belum dibayar untuk pelanggan ini
    const _nowW=new Date(); const remainingUnpaid = (billingSvc.getUnpaidInvoicesByCustomerId(targetInv.customer_id) || [])
      .filter(inv => Number(inv.id) !== Number(targetInvId) && (Number(inv.period_year)<_nowW.getFullYear()||(Number(inv.period_year)===_nowW.getFullYear()&&Number(inv.period_month)<=_nowW.getMonth()+1)));
    const remainingSummary = formatUnpaidInvoicesSummary(remainingUnpaid);

    const isSuspended = customer && require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(customer.status);
    let serviceStatusText = '';
    let adminReplyNote = '';

    if (isSuspended) {
      if (remainingSummary.count === 0) {
        logger.info('[WA lunas] Mengaktifkan pelanggan...');
        const act42 = await customerSvc.activateCustomer(targetInv.customer_id);
        if (act42 && act42.activated && act42.mikrotikOk) {
          serviceStatusText = `🟢 *Status Layanan:* AKTIF KEMBALI\n_Layanan internet Anda telah otomatis diaktifkan kembali._\n\n`;
          adminReplyNote = `Pelanggan *${customerName}* otomatis diaktifkan kembali.`;
        } else {
          serviceStatusText = `⚠️ *Status Layanan:* pembayaran lunas, aktivasi MikroTik belum terbukti. Admin akan memeriksa.\n\n`;
          adminReplyNote = `⚠️ Pembayaran lunas, tetapi aktivasi *${customerName}* belum terbukti di MikroTik` +
            (act42?.maintenance ? ' karena maintenance; buka isolir sesudah maintenance selesai.' : '; periksa MikroTik/Money Review.');
        }
      } else {
        serviceStatusText = `⚠️ *Status Layanan:* TERISOLIR (Menunggu pelunasan sisa tunggakan)\n\n`;
        adminReplyNote = `(Masih ada ${remainingSummary.count} tunggakan lain, isolir tetap aktif)`;
      }
    } else {
      if (remainingSummary.count === 0) {
        serviceStatusText = `🟢 *Status Layanan:* AKTIF\n_Semua tagihan internet Anda telah lunas. Terima kasih atas kerja samanya._\n\n`;
      } else {
        serviceStatusText = `🟢 *Status Layanan:* AKTIF\n\n`;
      }
    }

    let tunggakanBlock = '';
    if (remainingSummary.count > 0) {
      tunggakanBlock = `⚠️ *SISA TUNGGAKAN LAIN:*\n` +
        `Masih terdapat *${remainingSummary.count} tagihan* yang belum dibayar:\n` +
        `${remainingSummary.breakdownText}\n` +
        `💰 *Total Sisa Tunggakan:* *Rp ${remainingSummary.totalAmountStr}*\n` +
        `_Mohon segera diselesaikan agar layanan tidak terisolir._\n\n`;
    }

    const receiptMsg = waWrap(
      '✅ *PEMBAYARAN BERHASIL*',
      `Terima kasih, pembayaran tagihan Anda telah kami terima:\n\n` +
      `🧾 *No. Invoice:* #${targetInvId}\n` +
      `👤 *Nama:* ${customerName}\n` +
      `🆔 *ID Pelanggan:* #${custIdDisplay}\n` +
      `📦 *Paket:* ${packageName}\n` +
      `📅 *Periode:* ${periodStr}\n` +
      `💰 *Total Bayar:* ${totalBayarStr}\n` +
      `💳 *Metode:* WhatsApp Admin\n` +
      `🕒 *Waktu:* ${nowTimeStr}\n` +
      `📌 *Status:* *LUNAS* ✅\n\n` +
      tunggakanBlock +
      serviceStatusText +
      `Terima kasih.`
    );

    logger.info('[WA lunas] Mengirim notifikasi lunas ke pelanggan...');
    const ok = await notifyCustomer(
      currentSockInstance,
      currentLidStore,
      notifyTag,
      receiptMsg,
      { category: 'payment', recipientRole: 'customer',
        dedupeKey: 'payment:invoice:' + targetInvId }
    );

    await reply(
      `✅ Invoice *#${targetInvId}* (Periode: *${periodStr}* a.n *${customerName}*) berhasil ditandai LUNAS.\n` +
      (adminReplyNote ? `${adminReplyNote}\n` : '') +
      (remainingSummary.count > 0 ? `⚠️ Sisa tunggakan: ${remainingSummary.count} bulan (Rp ${remainingSummary.totalAmountStr})\n` : '') +
      `📩 Notif pelanggan: ${ok ? 'terkirim' : 'gagal'}`
    );
  } catch (e) {
    logger.error('[WA lunas] Gagal update status: ' + e.message);
    await reply('❌ Gagal update status: ' + e.message);
  }
  return true;
}

/**
 * Eksekusi Perintah Admin: Isolir Pelanggan
 */
export async function executeAdminIsolir(targetIdRaw, reply) {
  try {
    const keyRaw = String(targetIdRaw || '').trim();
    if (!keyRaw) {
      await reply('❌ Format: `isolir IDPELANGGAN` atau `isolir nama/nohp/pppoe`');
      return true;
    }
    const isNumeric = /^\d+$/.test(keyRaw);
    let cust = (isNumeric ? customerSvc.getCustomerById(Number(keyRaw)) : null) || customerSvc.findCustomerByAny(keyRaw);
    if (!cust) {
      const candidates = customerSvc.getAllCustomers(keyRaw) || [];
      const unique = Array.from(new Map(candidates.map(c => [c.id, c])).values());
      if (unique.length === 1) {
        cust = customerSvc.getCustomerById(unique[0].id);
      } else if (unique.length > 1) {
        const top = unique.slice(0, 5).map(c => `- ID:${c.id} • ${c.name || '-'} • ${c.phone || '-'} • PPPoE:${c.pppoe_username || '-'}`).join('\n');
        await reply(`⚠️ Nama/ID tidak spesifik. Ditemukan ${unique.length} pelanggan:\n\n${top}\n\nKetik spesifik: \`isolir IDPELANGGAN\``);
        return true;
      }
    }
    if (!cust) return await reply(`❌ Pelanggan *${keyRaw}* tidak ditemukan.`);
    const r42 = await customerSvc.suspendCustomer(cust.id, { manual: true });
    if (r42?.skipped || r42?.maintenance) {
      await reply(`⚠️ Isolir *${cust.name}* (ID: ${cust.id}) BELUM dijalankan: ${r42.message || 'sedang maintenance'}${r42?.maintenance ? ' Ulangi sesudah maintenance selesai.' : ''}`);
    } else if (r42?.localOnly || r42?.mikrotikOk === false) {
      await reply(`⚠️ Status lokal *${cust.name}* (ID: ${cust.id}) sudah terisolir, tetapi MikroTik BELUM terbukti berubah${r42.message ? ': ' + r42.message : ''}. Periksa MikroTik/Money Review, jangan anggap pelanggan sudah terputus.`);
    } else {
      await reply(`✅ Pelanggan *${cust.name}* (ID: ${cust.id}) berhasil di-isolir.`);
    }
  } catch (e) {
    await reply('❌ Gagal isolir: ' + e.message);
  }
  return true;
}

/**
 * Eksekusi Perintah Admin: Buka Isolir Pelanggan
 */
export async function executeAdminBuka(targetIdRaw, reply) {
  try {
    const keyRaw = String(targetIdRaw || '').trim();
    if (!keyRaw) {
      await reply('❌ Format: `buka IDPELANGGAN` atau `buka nama/nohp/pppoe`');
      return true;
    }
    const isNumeric = /^\d+$/.test(keyRaw);
    let cust = (isNumeric ? customerSvc.getCustomerById(Number(keyRaw)) : null) || customerSvc.findCustomerByAny(keyRaw);
    if (!cust) {
      const candidates = customerSvc.getAllCustomers(keyRaw) || [];
      const unique = Array.from(new Map(candidates.map(c => [c.id, c])).values());
      if (unique.length === 1) {
        cust = customerSvc.getCustomerById(unique[0].id);
      } else if (unique.length > 1) {
        const top = unique.slice(0, 5).map(c => `- ID:${c.id} • ${c.name || '-'} • ${c.phone || '-'} • PPPoE:${c.pppoe_username || '-'}`).join('\n');
        await reply(`⚠️ Nama/ID tidak spesifik. Ditemukan ${unique.length} pelanggan:\n\n${top}\n\nKetik spesifik: \`buka IDPELANGGAN\``);
        return true;
      }
    }
    if (!cust) return await reply(`❌ Pelanggan *${keyRaw}* tidak ditemukan.`);
    const r42 = await customerSvc.activateCustomer(cust.id);
    if (r42?.skipped || r42?.maintenance) {
      await reply(`⚠️ Buka isolir *${cust.name}* (ID: ${cust.id}) BELUM dijalankan: ${r42.message || 'sedang maintenance'}${r42?.maintenance ? ' Ulangi sesudah maintenance selesai.' : ''}`);
    } else if (r42?.localOnly || r42?.mikrotikOk === false || !r42?.activated) {
      await reply(`⚠️ Status lokal *${cust.name}* (ID: ${cust.id}) sudah aktif, tetapi MikroTik BELUM terbukti berubah${r42?.message ? ': ' + r42.message : ''}. Periksa MikroTik/Money Review.`);
    } else {
      await reply(`✅ Pelanggan *${cust.name}* (ID: ${cust.id}) berhasil diaktifkan kembali.`);
    }
  } catch (e) {
    await reply('❌ Gagal buka isolir: ' + e.message);
  }
  return true;
}

// ===== Perintah WA tambahan GobesNet (pelanggan + Owner/NOC/Teknisi) =====
const waPendingConfirm = new Map(); // phone -> {action, data, expires}
const rpWa = n => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
const digitsWa = v => String(v || '').replace(/\D/g, '');
const suffixWa = v => digitsWa(v).slice(-10);
function waNumIn(list, phone) { const s = suffixWa(phone); return !!s && (list || []).some(n => suffixWa(n) === s); }
function waRole(phone, isAdmin, isTech = false) {
  if (!isAdmin) return isTech ? 'teknisi' : 'pelanggan';
  const owner = parseNumbers(getSetting('whatsapp_owner_numbers', []));
  const noc = parseNumbers(getSetting('whatsapp_noc_numbers', []));
  const admin = [...parseNumbers(getSetting('whatsapp_admin_numbers', [])), ...parseNumbers(getSetting('company_phone', ''))];
  if (waNumIn(owner, phone)) return 'owner';
  if (waNumIn(noc, phone)) return 'noc';
  let tech = false;
  try { tech = db.prepare('SELECT phone FROM technicians WHERE is_active=1').all().some(t => suffixWa(t.phone) === suffixWa(phone)); } catch (_) {}
  if (tech && !waNumIn(admin, phone)) return 'teknisi';
  if (waNumIn(admin, phone)) return owner.length ? 'noc' : 'owner';
  return tech ? 'teknisi' : 'noc';
}
function waCustomersByPhone(phone) {
  if (!phone) return [];
  try {
    const rows = db.prepare("SELECT c.*, p.name AS package_name, p.price AS package_price, p.speed_down, p.speed_up, p.promo_price, p.promo_cycles FROM customers c LEFT JOIN packages p ON p.id=c.package_id WHERE replace(replace(replace(c.phone,' ',''),'-',''),'+','') LIKE ?").all('%' + suffixWa(phone));
    return rows.filter(c => suffixWa(c.phone) === suffixWa(phone));
  } catch (_) { return []; }
}
function waCustomerByPhone(phone) {
  // Audit33: nomor bersama >1 pelanggan = ambigu. Nama/data
  // pribadi tidak ditebak dari pelanggan pertama; hanya tepat
  // satu pelanggan yang dikenali sebagai pemilik nomor.
  const rows = waCustomersByPhone(phone);
  return rows.length === 1 ? rows[0] : null;
}
function waInternalByPhone(phone) {
  // Kasir/kolektor/seller/teknisi internal tidak disapu sapaan
  // pelanggan walau nomornya juga tercatat di data pelanggan.
  const suffix = suffixWa(phone);
  if (!suffix) return null;
  for (const [table, role] of [['cashiers', 'kasir'], ['collectors', 'kolektor'],
    ['agents', 'seller'], ['technicians', 'teknisi']]) {
    try {
      const rows = db.prepare(`SELECT name, phone FROM ${table} WHERE COALESCE(is_active,1)=1`).all();
      const hit = rows.find(r => suffixWa(r.phone) === suffix);
      if (hit) return { role, name: hit.name || '' };
    } catch (_) {}
  }
  return null;
}
function waFindCustomer(q) {
  q = String(q || '').trim(); if (!q) return null;
  let c = null;
  try { c = customerSvc.findCustomerByAny(q); } catch (_) {}
  if (c) { try { const full = db.prepare('SELECT c.*, p.name AS package_name, p.price AS package_price, p.speed_down, p.speed_up FROM customers c LEFT JOIN packages p ON p.id=c.package_id WHERE c.id=?').get(c.id); if (full) return full; } catch (_) {} return c; }
  try { const list = db.prepare("SELECT c.*, p.name AS package_name FROM customers c LEFT JOIN packages p ON p.id=c.package_id WHERE c.name LIKE ? ORDER BY c.name LIMIT 2").all('%' + q + '%'); if (list.length === 1) return list[0]; if (list.length > 1) return { ambiguous: list }; } catch (_) {}
  return null;
}
// Pending konfirmasi WA selalu menyimpan peran+identitas pembuatnya
// (audit16): saat balas "ya", peran dicek ulang; peran berubah /
// nomor beda = pending ditolak, perintah harus diulang.
function waSetPending(phone, action, data, roleInfo = {}) {
  waPendingConfirm.set(phone, {
    action, data, expires: Date.now() + 120000,
    phone: String(phone || ''),
    role: String(roleInfo.role || ''),
    isAdmin: Boolean(roleInfo.isAdmin),
    isTech: Boolean(roleInfo.isTech),
  });
}

/* Audit42 #17: perintah uang admin WA eksplisit tidak lagi
 * langsung eksekusi. Ringkasan target/nominal/periode dulu,
 * balas ya, snapshot divalidasi ulang saat eksekusi. */
function waResolveLunas42(targetIdRaw) {
  const keyRaw = String(targetIdRaw || '').trim();
  if (!keyRaw) return { error: '❌ Format: `lunas IDTAGIHAN` atau `lunas nama/nohp/pppoe/tag`' };
  const invPrefix = keyRaw.match(/^(?:INV|TAGIHAN)[-# ]?(\d+)$/i);
  const custPrefix = keyRaw.match(/^(?:PEL|PELANGGAN|CUST)[-# ]?(\d+)$/i);
  const isNumeric = /^\d+$/.test(keyRaw);
  let inv = null;
  if (invPrefix) inv = billingSvc.getInvoiceById(Number(invPrefix[1]));
  else if (isNumeric) {
    inv = billingSvc.getInvoiceById(Number(keyRaw));
    const custById = customerSvc.getCustomerById(Number(keyRaw));
    if (inv && custById && Number(inv.customer_id) !== Number(custById.id)) {
      const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(custById.id) || [];
      if (unpaid.length) return { error: `⚠️ Angka *${keyRaw}* ambigu: bisa Invoice #${inv.id} atau Pelanggan ${custById.name}. Kirim tegas \`lunas INV-${inv.id}\` atau \`lunas PEL-${custById.id}\`. Tidak ada yang dilunasi.` };
    }
  }
  if (!inv) {
    let cust = (custPrefix ? customerSvc.getCustomerById(Number(custPrefix[1])) : null) ||
      (isNumeric ? customerSvc.getCustomerById(Number(keyRaw)) : null) ||
      (invPrefix || custPrefix ? null : customerSvc.findCustomerByAny(keyRaw));
    if (!cust) {
      const unique = Array.from(new Map((customerSvc.getAllCustomers(keyRaw) || [])
        .map(c => [c.id, c])).values());
      if (unique.length === 1) cust = customerSvc.getCustomerById(unique[0].id);
      else if (unique.length > 1) return { error: `⚠️ Nama/ID tidak spesifik (${unique.length} pelanggan). Kirim \`lunas PEL-ID\` atau nomor/PPPoE persis. Tidak ada yang dilunasi.` };
    }
    if (cust) {
      const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(cust.id) || [];
      if (!unpaid.length) return { error: `✅ Pelanggan *${cust.name}* tidak memiliki tagihan menunggak.` };
      inv = billingSvc.getInvoiceById(unpaid[0].id) || unpaid[0];
    }
  }
  if (!inv) return { error: `❌ Tagihan atau Pelanggan *${keyRaw}* tidak ditemukan.` };
  if (moneyPolicy.isPaidInvoiceStatus(inv.status))
    return { error: `✅ Invoice *#${inv.id}* sudah LUNAS sebelumnya. Tidak dibuatkan struk baru.` };
  if (String(inv.status || '').trim().toLowerCase() !== 'unpaid')
    return { error: `❌ Invoice *#${inv.id}* berstatus ${inv.status || 'tidak diketahui'}, tidak dilunasi lewat WA.` };
  return { invoice: inv };
}
async function queueAdminLunas42(phone, targetId, reply, roleInfo) {
  const r = waResolveLunas42(targetId);
  if (r.error) { await reply(r.error); return true; }
  const inv = r.invoice;
  waSetPending(phone, 'admin_lunas', { invoiceId: inv.id,
    customerId: inv.customer_id, amount: Number(inv.amount) }, roleInfo);
  await reply(`🧾 *Konfirmasi lunas*\nInvoice: *#${inv.id}*\nPelanggan: *${inv.customer_name || '-'}* (ID ${inv.customer_id})\nPeriode: ${formatIndonesianPeriod(inv.period_month, inv.period_year)}\nNominal: *${rpWa(inv.amount)}*\nStatus: belum lunas\n\nBelum dilunasi. Balas *ya* untuk melunasi, *batal* untuk batal. (2 menit)`);
  return true;
}
async function queueAdminGenerate42(phone, month, year, reply, roleInfo) {
  const m = Number(month), y = Number(year);
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2100) {
    await reply('❌ Periode generate tidak sah. Contoh: `generate 1 2027`.'); return true;
  }
  let existing = 0, active = 0;
  try {
    existing = Number(db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE period_month=? AND period_year=?').get(m, y)?.c || 0);
    active = Number(db.prepare("SELECT COUNT(*) AS c FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) IN ('active','suspended')").get()?.c || 0);
  } catch (_) {}
  waSetPending(phone, 'admin_generate', { month: m, year: y, existing }, roleInfo);
  await reply(`🧾 *Konfirmasi generate tagihan*\nPeriode: *${formatIndonesianPeriod(m, y)}*\nTagihan periode ini sudah ada: ${existing}\nPelanggan aktif/terisolir tercatat: ${active}\nGenerate hanya membuat tagihan yang belum ada untuk periode itu.\n\nBelum dijalankan. Balas *ya* untuk generate, *batal* untuk batal. (2 menit)`);
  return true;
}
function waResolveAgent42(agentKeyRaw) {
  const key0 = String(agentKeyRaw || '').trim();
  const key = key0.startsWith('@') ? key0.slice(1) : key0;
  if (!key) return { error: 'Agent username/id tidak valid' };
  const lc = key.toLowerCase();
  const digits = (v) => { let d = String(v || '').replace(/\D/g, '');
    if (d.startsWith('0')) d = '62' + d.slice(1); return d; };
  const kd = digits(key);
  const agents = agentSvc.getAllAgents() || [];
  const cand = [];
  if (/^\d+$/.test(key)) { const a = agents.find(x => Number(x.id) === Number(key)); if (a) cand.push(a); }
  const byU = agents.find(x => String(x.username || '').toLowerCase() === lc); if (byU) cand.push(byU);
  if (kd) { const a = agents.find(x => digits(x.phone) === kd); if (a) cand.push(a); }
  const byN = agents.find(x => String(x.name || '').trim().toLowerCase() === lc); if (byN) cand.push(byN);
  const uniq = [...new Map(cand.map(a => [a.id, a])).values()];
  if (uniq.length > 1) return { error: 'Kunci seller ambigu (cocok ke ' + uniq.length + ' seller berbeda); sebut username/ID persis.' };
  if (uniq.length === 1) return { agent: uniq[0] };
  const contains = agents.filter(x => String(x.name || '').trim().toLowerCase().includes(lc));
  if (contains.length === 1) return { agent: contains[0] };
  if (contains.length > 1) return { error: 'Nama agent lebih dari satu. Gunakan username/ID/nohp.' };
  return { error: 'Agent tidak ditemukan' };
}
async function queueAdminTopup42(phone, parsed, reply, roleInfo) {
  try {
    const amount = require('./moneyAudit34Service').parseStrictRupiahInput(parsed.amount) || 0;
    if (!amount) throw new Error('Nominal tidak valid');
    const r = waResolveAgent42(parsed.agentKey);
    if (r.error) throw new Error(r.error);
    const agent = r.agent;
    const note = String(parsed.note || '').trim() || 'Transfer saldo via WhatsApp';
    const before = Number(agent.balance || 0);
    waSetPending(phone, 'admin_topupagent', { agentId: agent.id,
      username: agent.username || '', amount, before, note }, roleInfo);
    await reply(`🧾 *Konfirmasi topup seller*\nSeller: *${agent.name}* (@${agent.username || '-'}, ID ${agent.id})\nNominal: *${rpWa(amount)}*\nSaldo sekarang: ${rpWa(before)} ➜ perkiraan ${rpWa(before + amount)}\nCatatan: ${note}\n\nBelum ditopup. Balas *ya* untuk topup, *batal* untuk batal. (2 menit)`);
  } catch (e) { await reply('❌ Gagal menyiapkan topup agent: ' + e.message); }
  return true;
}
/* Audit43: voucher/hotspot admin WA eksplisit sama kelas uang
 * (voucher gratis bernilai jual): ringkasan dulu, balas ya,
 * guard paket sellable/router tetap jalan saat eksekusi di
 * createWaAdminVoucher. BUKA/isolir tidak disentuh. */
async function queueAdminVoucher43(phone, parsed, reply, roleInfo) {
  const [a, b, c] = parsed.args || [];
  if (parsed.cmd === 'addhotspot') {
    waSetPending(phone, 'admin_addhotspot',
      { user: a, pass: b, profile: c }, roleInfo);
    await reply(`🎫 *Konfirmasi tambah hotspot*\nUser: *${a}*\nProfile: *${c}*\nPassword: (sesuai perintah, tidak ditampilkan ulang)\n\nBelum dibuat. Balas *ya* untuk membuat, *batal* untuk batal. (2 menit)`);
  } else {
    waSetPending(phone, 'admin_vcr', { code: a, profile: b }, roleInfo);
    await reply(`🎫 *Konfirmasi buat voucher*\nKode: *${a}*\nProfile: *${b}*\n\nBelum dibuat. Balas *ya* untuk membuat, *batal* untuk batal. (2 menit)`);
  }
  return true;
}
function waResolveNaturalCustomer(target) {
  const q = String(target || '').trim();
  if (!q) return {};
  const finish = (rows) => {
    const uniq = Array.from(new Map((rows || []).map((r) => [Number(r.id), r])).values());
    if (uniq.length === 1) return { customer: customerSvc.getCustomerById(uniq[0].id) || uniq[0] };
    if (uniq.length > 1) return { ambiguous: uniq };
    return {};
  };
  if (/^\d+$/.test(q) && Number.isSafeInteger(Number(q))) {
    const row = waSafeGet('SELECT * FROM customers WHERE id = ?', Number(q));
    if (row) return finish([row]);
  }
  const exact = [
    ...(waSafeAll("SELECT * FROM customers WHERE LOWER(TRIM(COALESCE(pppoe_username,''))) = LOWER(?)", q) || []),
    ...(waSafeAll("SELECT * FROM customers WHERE LOWER(TRIM(COALESCE(genieacs_tag,''))) = LOWER(?)", q) || []),
    ...(waSafeAll('SELECT * FROM customers WHERE LOWER(TRIM(name)) = LOWER(?)', q) || []),
  ];
  if (/^\+?[\d\s.()/-]+$/.test(q) && q.replace(/\D/g, '').length >= 9) {
    const wanted = digitsWa(q).startsWith('0') ? '62' + digitsWa(q).slice(1) : digitsWa(q);
    const rows = waSafeAll('SELECT * FROM customers WHERE phone LIKE ?', '%' + wanted.slice(-9)) || [];
    exact.push(...rows.filter((r) => {
      const d = digitsWa(r.phone);
      return (d.startsWith('0') ? '62' + d.slice(1) : d) === wanted;
    }));
  }
  if (exact.length) return finish(exact);
  const like = '%' + q.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
  const partial = waSafeAll(
    "SELECT * FROM customers WHERE name LIKE ? ESCAPE '\\' OR pppoe_username LIKE ? ESCAPE '\\' ORDER BY name, id LIMIT 6",
    like, like) || [];
  return finish(partial);
}
function waNaturalAmbiguous(target, candidates) {
  return `⚠️ Target "${target}" tidak spesifik, ditemukan ${candidates.length} pelanggan:\n` +
    candidates.slice(0, 5).map((c) =>
      `- ID:${c.id} • ${c.name || '-'} • PPPoE:${c.pppoe_username || '-'}`).join('\n') +
    '\nAksi TIDAK dijalankan. Kirim perintah eksplisit, mis. `lunas IDTAGIHAN` / `isolir IDPELANGGAN`.';
}
/**
 * Ringkasan bahasa alami admin sebelum konfirmasi (audit16):
 * target hasil resolusi + nominal/periode, pending menyimpan ID.
 */
function resolveWaNaturalCommand(cmd) {
  const target = String(cmd?.target || '').trim();
  if (cmd.action === 'lunas') {
    let inv = null;
    let cust = null;
    if (/^\d+$/.test(target) && Number.isSafeInteger(Number(target))) {
      inv = billingSvc.getInvoiceById(Number(target)) || null;
    }
    if (!inv) {
      const r = waResolveNaturalCustomer(target);
      if (r.ambiguous) return { error: waNaturalAmbiguous(target, r.ambiguous) };
      if (!r.customer) return { error: `❌ Tagihan/pelanggan "${target}" tidak ditemukan. Tidak ada yang dilunasi.` };
      cust = r.customer;
      const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(cust.id) || [];
      if (!unpaid.length) {
        return { error: `✅ Pelanggan *${cust.name}* (ID ${cust.id}) tidak memiliki tagihan menunggak.` };
      }
      inv = billingSvc.getInvoiceById(unpaid[0].id) || unpaid[0];
    }
    if (String(inv.status || '').trim().toLowerCase() !== 'unpaid') {
      return { error: `✅ Invoice #${inv.id} periode ${formatIndonesianPeriod(inv.period_month, inv.period_year)} statusnya ${inv.status || '-'}, bukan belum bayar. Tidak dilunasi ulang.` };
    }
    if (!cust) cust = customerSvc.getCustomerById(inv.customer_id);
    return {
      data: { invoiceId: Number(inv.id), customerId: Number(inv.customer_id),
        amount: Number(inv.amount) },
      summary: `🧾 *Konfirmasi pelunasan*\n` +
        `Invoice: #${inv.id} • Periode: ${formatIndonesianPeriod(inv.period_month, inv.period_year)}\n` +
        `Pelanggan: ${cust?.name || '-'} (ID ${inv.customer_id} • PPPoE ${cust?.pppoe_username || '-'})\n` +
        `Nominal: ${rpWa(inv.amount)}`,
    };
  }
  const r = waResolveNaturalCustomer(target);
  if (r.ambiguous) return { error: waNaturalAmbiguous(target, r.ambiguous) };
  if (!r.customer) return { error: `❌ Pelanggan "${target}" tidak ditemukan. Aksi tidak dijalankan.` };
  const cust = r.customer;
  const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(cust.id) || [];
  const unpaidText = unpaid.length
    ? `${unpaid.length} tagihan (${unpaid.map((i) =>
        `${formatIndonesianPeriod(i.period_month, i.period_year)} ${rpWa(i.amount)}`).join(', ')})`
    : 'tidak ada tunggakan';
  return {
    data: { customerId: Number(cust.id), status: String(cust.status || '') },
    summary: `${cmd.action === 'isolir' ? '⛔ *Konfirmasi isolir*' : '🟢 *Konfirmasi buka isolir*'}\n` +
      `Pelanggan: ${cust.name || '-'} (ID ${cust.id} • PPPoE ${cust.pppoe_username || '-'})\n` +
      `Status sekarang: ${cust.status || '-'} • Tunggakan: ${unpaidText}`,
  };
}
function waSafeAll(sql, ...a) { try { return db.prepare(sql).all(...a); } catch (_) { return null; } }
function waSafeGet(sql, ...a) { try { return db.prepare(sql).get(...a); } catch (_) { return null; } }
function waTicket(cust, subject, message) {
  const r = db.prepare("INSERT INTO tickets (customer_id, subject, message, status, created_at, updated_at) VALUES (?, ?, ?, 'open', (NOW_LOCAL()), (NOW_LOCAL()))").run(cust.id, subject, message);
  const ticketId = Number(r.lastInsertRowid);
  // Tiket baru dari bot WA (Imam 23 Des): WA admin + Telegram +
  // aplikasi. Pelanggan/pencatat sudah dibalas langsung bot,
  // jadi WA konfirmasi pelanggan tidak didobel (notifyCustomer
  // false); dedupe ticket_new mencegah scanner mengulang.
  try {
    require('./adminNotifyService.js').notify({
      dedupeKey: `ticket_new:${ticketId}`, type: 'ticket_new',
      severity: 'warning', immediate: true,
      title: `🎫 Tiket gangguan baru #${ticketId}`,
      body: `${cust.name || 'Pelanggan'}: ${subject} ${message}`.trim(),
      speech: `Tiket gangguan baru. Pelanggan ${cust.name || 'tanpa nama'}. ${subject}`,
      payload: { ticketId },
      telegramText: `🎫 *TIKET KELUHAN BARU (WhatsApp)*\n\n👤 *Pelanggan:* ${cust.name || '-'}\n📞 *WhatsApp:* ${cust.phone || '-'}\n📝 *Subjek:* ${subject}\n💬 *Pesan:* ${message}\n\nSilakan cek di panel Admin/Teknisi untuk menindaklanjuti.`
    });
    require('./techWaNotifyService.js').notifyTicketNew({
      ticketId, source: 'WhatsApp', notifyCustomer: false });
  } catch (e) { logger.warn('[WA Bot] notifikasi tiket baru: ' + e.message); }
  return ticketId;
}
/**
 * Kirim QRIS tagihan WA (cektagihan/kirimqris): SATU basis
 * bayar-dulu s.d. bulan depan lewat basisPayableSummary +
 * ensureInvoiceQrisUnique yang sudah ada. Caption dibangun di
 * sini dari basis yang sama (nominal QRIS persis = total basis
 * + kode unik), Februari di luar basis hanya disebut terpisah
 * dan tidak ikut nominal. Ensure/payload/gambar gagal atau
 * hanya ada tagihan di luar basis = TIDAK ada QR polos tanpa
 * kode unik; pemanggil mengirim fallbackText jujur tanpa QR
 * salah. Caption dari pemanggil sengaja tidak dipakai agar
 * tidak ada dua definisi nominal.
 */
async function waSendQris(phone, cust) {
  const invoices = () => billingSvc.getInvoicesByCustomerId(cust.id) || [];
  try {
    const summary = require('./uniqueCodeService')
      .basisPayableSummary(cust.id, { ensure: true });
    const fallbackText = formatCustomerInvoices(invoices(), cust.name) +
      '\n\n💳 QRIS belum bisa diterbitkan saat ini, jadi gambar QR tidak dikirim agar nominalnya tidak salah. Bayar lewat portal pelanggan atau hubungi admin.';
    if (!summary.basisIds.length || summary.basisTotal === null) {
      return waSendResult(false, true, {
        fallbackText: formatCustomerInvoices(invoices(), cust.name),
        basisIds: summary.basisIds, basisTotal: summary.basisTotal,
        outsideIds: summary.outsideIds,
        qrisReason: summary.qrisReason });
    }
    if (!summary.qrisAvailable || !(summary.qrisAmountUnique > 0)) {
      logger.warn('[WA QRIS] ensure basis gagal: ' +
        (summary.qrisError || summary.qrisReason || 'tidak diketahui'));
      return waSendResult(false, true, { fallbackText,
        basisIds: summary.basisIds, basisTotal: summary.basisTotal,
        outsideIds: summary.outsideIds,
        qrisReason: summary.qrisReason });
    }
    const payload = String(getSetting('qris_static_payload', '') || '').trim();
    const en = require('../utils/backupSchedule.js').parseBooleanSetting(
      getSetting('qris_static_enabled', true), true); // Audit44 #2
    if (!payload || !en) {
      return waSendResult(false, true, { fallbackText,
        basisIds: summary.basisIds, basisTotal: summary.basisTotal,
        outsideIds: summary.outsideIds,
        qrisReason: 'qris_belum_dikonfigurasi' });
    }
    const amt = summary.qrisAmountUnique;
    const qrisUtil = require('../utils/qrisUtil');
    if (typeof qrisUtil.buildDynamicQrisJpgBuffer !== 'function') {
      return waSendResult(false, true, { fallbackText,
        basisIds: summary.basisIds, basisTotal: summary.basisTotal,
        outsideIds: summary.outsideIds,
        qrisReason: 'qris_gambar_tidak_tersedia' });
    }
    const img = await qrisUtil.buildDynamicQrisJpgBuffer(payload, amt, { customerName: cust.name, packageName: cust.package_name || '-' });
    if (!img) {
      return waSendResult(false, true, { fallbackText,
        basisIds: summary.basisIds, basisTotal: summary.basisTotal,
        outsideIds: summary.outsideIds,
        qrisReason: 'qris_gambar_gagal_dibuat' });
    }
    const caption = formatCustomerInvoices(invoices(), cust.name,
      { qrisAmountUnique: amt });
    const sent = await sendWAImageDetailed(phone, img, caption, { category: 'manual', recipientRole: 'customer', customerName: cust.name || '', customerContext: 'billing' });
    return { ...sent, fallbackText, caption,
      amountUnique: amt, uniqueCode: summary.uniqueCode,
      basisIds: summary.basisIds, basisTotal: summary.basisTotal,
      outsideIds: summary.outsideIds };
  } catch (e) { logger.warn('[WA QRIS] ' + e.message); return waResultFromError(e); }
}
function waCustMenu() {
  return waWrap('📱 *MENU PELANGGAN*', [
    '`menu` bantuan • `cekstatus`/`info` status modem • `cekterhubung` device terhubung',
    '`cektagihan` tagihan+QRIS • `cekpaket` paket • `riwayatbayar` pembayaran',
    '`reboot` restart modem (konfirmasi) • `gantissid Nama` • `gantipassword SandiBaru`',
    '`lapor keluhan` buat tiket • `jadwalteknisi` status tiket • `admin` kontak admin',
    '`cekvoucher` voucher • `gantipaket nama` • `cekpromo` • `isolir` alasan isolir',
    '`kirimulang` bukti bayar • `pindahalamat alamat` • `berhenti alasan`',
    '`cekusage` pemakaian • `kecepatan` • `gangguan` • `jadwalbayar`',
    '`referral` • `nilai 1-5 komentar` • `lokasi` • `jamkerja` • `daftar` info pasang baru',
    '`cekodp area` • `antrean` • `garansi` • `sewa` • `kabelputus` • `lampu`',
    '`restartjadwal` • `blokirdevice` • `tamu`'
  ].join('\n'));
}
function waAdminMenu(role) {
  return waWrap('🛠️ *MENU ' + role.toUpperCase() + '*', [
    '`cekpelanggan nama` `cekmodem nama` `cekarea area` `lokasipelanggan nama`',
    '`cekolt` `cekpon 1` `sinyallemah` `offline` `cekpppoe` `cekvoucher`',
    '`cekserver` `cekwa` `cekups` `cekuplink` `stok` `jadwal` `tiket`',
    '`reboot nama` `gantissid nama SSID` `gantipassword nama sandi`',
    '`catatan nama isi` `foto nama` `pasang nama` `baru`',
    (role !== 'teknisi' ? '`isolir nama` `aktifkan nama` `kirimtagihan nama` `kirimqris nama` `selesaiket ID` `broadcast pesan` `darurat area pesan`' : ''),
    (role === 'owner' ? '`omzet` `belumbayar` `bayar nama nominal` `laporan` `harian` `target` `backup` `restartbilling`' : ''),
    // Audit37 #3: BUKA hanya terbukti di Baileys; gateway
    // webhook diarahkan panel admin, bukan dijanjikan BUKA.
    (role !== 'teknisi'
      ? (waGatewayType() === 'baileys'
        ? '`BUKA` balas peringatan brute-force untuk buka blokir • `BUKA` saja = daftar blokir • `BUKA 1` buka nomor 1'
        : 'Buka blokir brute-force: dari panel admin (gateway webhook tidak bisa BUKA)')
      : ''),
    '`admin` menu ini • `menu` menu pelanggan'
  ].filter(Boolean).join('\n'));
}
async function handleExtendedWaCommand({ parsed, phone, reply, isAdmin, isTech = false, msgKey, currentLidStore, currentSockInstance }) {
  const role = waRole(phone, isAdmin, isTech);
  const cmd = parsed.cmd, rest = String(parsed.rest || '').trim();
  // Konfirmasi pending (reboot/broadcast/darurat/restartbilling/
  // bahasa alami lunas/isolir/buka). Peran+identitas pembuat pending
  // dicek ulang di sini (audit16): peran berubah = tolak, ulangi.
  if (cmd === 'wa_confirm' || cmd === 'wa_cancel') {
    const p = waPendingConfirm.get(phone);
    if (!p || p.expires < Date.now()) { waPendingConfirm.delete(phone); return false; }
    waPendingConfirm.delete(phone);
    if (cmd === 'wa_cancel') { await reply('Dibatalkan.'); return true; }
    if (!p.role || p.phone !== String(phone || '') || p.role !== role ||
        Boolean(p.isAdmin) !== Boolean(isAdmin) ||
        Boolean(p.isTech) !== Boolean(isTech)) {
      await reply('❌ Peran/identitas nomor ini sudah berubah sejak konfirmasi dibuat, jadi aksi TIDAK dijalankan. Ulangi perintahnya.');
      return true;
    }
    const adminOnlyPending = ['broadcast', 'darurat', 'restartbilling',
      'natural_lunas', 'natural_isolir', 'natural_buka',
      'admin_lunas', 'admin_generate', 'admin_topupagent', 'admin_bayar',
      'admin_vcr', 'admin_addhotspot'];
    if (adminOnlyPending.includes(p.action) && !isAdmin) {
      await reply('❌ Konfirmasi ini khusus admin resmi. Aksi tidak dijalankan.');
      return true;
    }
    if (p.action === 'natural_lunas') {
      const inv = billingSvc.getInvoiceById(p.data.invoiceId);
      if (!inv || Number(inv.customer_id) !== Number(p.data.customerId) ||
          Number(inv.amount) !== Number(p.data.amount) ||
          String(inv.status || '').trim().toLowerCase() !== 'unpaid') {
        await reply('❌ Tagihan sudah berubah sejak ringkasan dibuat, jadi tidak dilunasi. Ulangi perintahnya.');
        return true;
      }
      return await executeAdminLunas('INV-' + String(p.data.invoiceId), reply, currentSockInstance, currentLidStore);
    }
    if (['admin_lunas','admin_generate','admin_topupagent','admin_bayar','admin_vcr','admin_addhotspot'].includes(p.action)) {
      try { require('./moneyAudit34Service').assertNotMaintenance(db, 'perintah uang WA'); }
      catch (e) { await reply('⚠️ ' + e.message + ' Aksi tidak dijalankan; ulangi perintah sesudah maintenance selesai.'); return true; }
    }
    if (p.action === 'admin_lunas') {
      const inv = billingSvc.getInvoiceById(p.data.invoiceId);
      if (!inv || Number(inv.customer_id) !== Number(p.data.customerId) ||
          Number(inv.amount) !== Number(p.data.amount) ||
          String(inv.status || '').trim().toLowerCase() !== 'unpaid') {
        await reply('❌ Tagihan sudah berubah sejak ringkasan dibuat, jadi tidak dilunasi. Ulangi perintahnya.');
        return true;
      }
      return await executeAdminLunas('INV-' + String(p.data.invoiceId), reply, currentSockInstance, currentLidStore);
    }
    if (p.action === 'admin_generate') {
      try {
        const count = billingSvc.generateMonthlyInvoices(p.data.month, p.data.year);
        await reply(`✅ Berhasil generate *${count}* tagihan untuk periode ${formatIndonesianPeriod(p.data.month, p.data.year)}.`);
      } catch (e) { await reply('❌ Gagal generate: ' + e.message); }
      return true;
    }
    if (p.action === 'admin_topupagent') {
      const agent = (agentSvc.getAllAgents() || []).find(a => Number(a.id) === Number(p.data.agentId));
      if (!agent || String(agent.username || '') !== String(p.data.username || '') ||
          Number(agent.balance || 0) !== Number(p.data.before)) {
        await reply('❌ Seller/saldo sudah berubah sejak ringkasan dibuat, jadi topup tidak dijalankan. Ulangi perintahnya.');
        return true;
      }
      try {
        const r = agentSvc.topupAgent(agent.id, p.data.amount, p.data.note,
          phone ? `Admin WA (${phone})` : 'Admin WA');
        await reply(`✅ *TOPUP AGENT BERHASIL*\n\n👤 Agent: *${agent.name}* (@${agent.username})\n💸 Nominal: ${rpWa(p.data.amount)}\n💳 Saldo: ${rpWa(r.before)} ➜ ${rpWa(r.after)}\n📝 Catatan: ${p.data.note}`);
      } catch (e) { await reply('❌ Gagal topup agent: ' + e.message); }
      return true;
    }
    if (p.action === 'admin_bayar') {
      const unpaidNow = billingSvc.getUnpaidInvoicesByCustomerId(p.data.customerId) || [];
      const snap = (p.data.invoices || []).map(i => i.id + ':' + i.amount).join(',');
      const nowSnap = unpaidNow.slice(0, (p.data.invoices || []).length)
        .map(i => i.id + ':' + i.amount).join(',');
      if (!snap || snap !== nowSnap) {
        await reply('❌ Tagihan pelanggan sudah berubah sejak ringkasan dibuat, jadi pembayaran tidak dicatat. Ulangi perintahnya.');
        return true;
      }
      try {
        const settled = billingSvc.withDeferredPaidEffects(() =>
          require('./moneyAudit35Service').settleWaPayAtomic(db, {
            customerId: p.data.customerId, invoices: p.data.invoices,
            nominal: p.data.nominal, excess: 0,
            markPaid: (inv) => billingSvc.markAsPaid(inv.id, 'WA Bot Admin',
              'Paid via WhatsApp Command (nominal ' + p.data.nominal + ')',
              { type: 'whatsapp_admin', name: 'Admin WA Bot',
                expectedCustomerId: p.data.customerId,
                expectedAmount: inv.amount }) }));
        await reply('✅ *' + p.data.customerName + '* lunas ' + settled.changes +
          ' tagihan (' + p.data.invoices.map(i => '#' + i.id).join(', ') +
          ') sebesar ' + rpWa(p.data.nominal) + '.' +
          (p.data.remainingCount ? ' Masih ada ' + p.data.remainingCount +
            ' tagihan belum lunas ' + rpWa(p.data.remainingTotal) + '.' : ''));
      } catch (e) { await reply('❌ Pembayaran tidak dicatat: ' + e.message); }
      return true;
    }
    if (p.action === 'admin_vcr' || p.action === 'admin_addhotspot') {
      try {
        if (p.action === 'admin_addhotspot') {
          await createWaAdminVoucher(p.data.user, p.data.profile, p.data.pass);
          await reply(`✅ Hotspot User *${p.data.user}* berhasil ditambahkan.`);
        } else {
          const made = await createWaAdminVoucher(p.data.code, p.data.profile);
          await reply(`✅ Voucher Hotspot *${made.code}* berhasil dibuat.\n\n👤 User: *${made.code}*\n🔑 Pass: *${made.code}*\n🏷️ Profile: *${p.data.profile}*\n⏳ Limit: ${made.limit}\n📝 Comment: *${made.comment}*`);
        }
      } catch (e) { await reply('❌ Gagal membuat voucher/hotspot: ' + e.message); }
      return true;
    }
    if (p.action === 'natural_isolir' || p.action === 'natural_buka') {
      const cust = customerSvc.getCustomerById(p.data.customerId);
      if (!cust || String(cust.status || '') !== String(p.data.status || '')) {
        await reply('❌ Status pelanggan sudah berubah sejak ringkasan dibuat, jadi aksi tidak dijalankan. Ulangi perintahnya.');
        return true;
      }
      return p.action === 'natural_isolir'
        ? await executeAdminIsolir(String(p.data.customerId), reply)
        : await executeAdminBuka(String(p.data.customerId), reply);
    }
    if (p.action === 'reboot') {
      if (p.data.adminTarget && !(isAdmin || isTech)) {
        await reply('❌ Konfirmasi reboot ini khusus Owner/NOC/Teknisi. Aksi tidak dijalankan.');
        return true;
      }
      if (!p.data.adminTarget && p.data.customerId) {
        const custNow = waCustomerByPhone(phone);
        if (!custNow || Number(custNow.id) !== Number(p.data.customerId)) {
          await reply('❌ Nomor ini sudah tidak cocok dengan pelanggan yang sama, jadi reboot tidak dijalankan.');
          return true;
        }
      }
      const r = await customerDevice.requestReboot(p.data.tag);
      await reply(`🔄 Reboot *${p.data.label}*\n${r?.message || 'Perintah reboot dikirim.'}`);
    } else if (p.action === 'broadcast' || p.action === 'darurat') {
      // Audit44 integrasi: wilayah broadcast hyphen=spasi sama
      // teknisi/kolektor; status aktif alias 'aktif' ikut.
      const bcAreaSvc44 = require('./techService.js');
      const rawRows = waSafeAll("SELECT id, name, phone FROM customers WHERE phone<>'' AND (LOWER(TRIM(COALESCE(status,''))) IN ('active','aktif') OR status IS NULL)" + (p.data.area ? ` AND ${bcAreaSvc44.areaSql('area')} = ?` : ''), ...(p.data.area ? [bcAreaSvc44.normalizeAreaName(p.data.area)] : [])) || [];
      const byBcPhone = new Map();
      for (const r of rawRows) {
        const d = waGuard.normalizePhone(r.phone);
        if (d.length < 10) continue;
        if (!byBcPhone.has(d)) byBcPhone.set(d, { phone: r.phone, names: [], ids: [] });
        if (r.name) byBcPhone.get(d).names.push(r.name);
        if (r.id) byBcPhone.get(d).ids.push(r.id);
      }
      const rows = [...byBcPhone.values()];
      await reply(`📣 Broadcast ${p.data.area ? 'area ' + p.data.area + ' ' : ''}dimulai ke ${rows.length} nomor.`);
      // Audit35 S17: campaign+claim persisten per pelanggan/nomor;
      // crash/retry tidak dobel, held/gagal terbukti melepas claim.
      // Audit36 #10: unik per perintah terkonfirmasi; teks
      // sama jam sama tidak hilang diam-diam.
      const campaign35 = require('./moneyAudit35Service').broadcastBotCampaignKey({
        action: p.action, text: p.data.text, area: p.data.area || '', phone,
        instanceId: p.data.campaignInstanceId || p.campaignInstanceId ||
          require('crypto').randomUUID() });
      (async () => { let ok = 0; for (const r of rows) {
        const m35 = require('./moneyAudit35Service');
        const claims = (r.ids.length ? r.ids : ['']).map((cid) =>
          m35.claimBroadcastCampaignRecipient(db, { campaign: campaign35, customerId: cid, phone: r.phone }));
        if (!claims.some((c) => c.claimed)) continue;
        try {
          const sent = await sendWA(r.phone, p.data.text, { category: 'broadcast', recipientRole: 'customer', customerName: r.names.length === 1 ? r.names[0] : '', customerContext: p.action === 'darurat' ? 'gangguan' : 'broadcast', dedupeKey: campaign35 + ':' + r.phone });
          if (sent) { ok++; for (const c of claims) if (c.claimed) m35.settleBroadcastCampaignClaim(db, c.key, 'sent'); }
          else for (const c of claims) if (c.claimed) m35.settleBroadcastCampaignClaim(db, c.key, 'proven_failed');
        } catch (e) {
          const held = /WA_GUARD_HELD/.test(String(e.message || ''));
          const uncertain = !held && /uncertain|timeout/i.test(String(e.message || ''));
          if (!uncertain) for (const c of claims) if (c.claimed) m35.settleBroadcastCampaignClaim(db, c.key, 'proven_failed');
          if (held) break;
        }
        await new Promise(x => setTimeout(x, 1200));
      } logger.info(`[WA broadcast] terkirim ${ok}/${rows.length}`); })();
    } else if (p.action === 'restartbilling') {
      await reply('♻️ Billing direstart sekarang.');
      setTimeout(() => process.exit(0), 800); // PM2 menghidupkan lagi
    }
    return true;
  }
  // Teknisi tidak boleh perintah keuangan/sistem lama
  if (role === 'teknisi' && ['lunas','generate','isolir','buka','ringkasan','topupagent','confirm_delete_customer','addpppoe','editpppoe','delpppoe','addhotspot','delhotspot','vcr','kickuser'].includes(cmd)) {
    await reply('❌ Perintah ini khusus Owner/NOC.'); return true;
  }
  if (cmd === 'menu') { await reply((isAdmin || isTech) ? waCustMenu() + '\n\n' + waAdminMenu(role) : waCustMenu()); return true; }
  if (cmd === 'adminmenu') { await reply(waAdminMenu(role)); return true; }
  // Reboot selalu konfirmasi (pelanggan: modem sendiri; admin: target)
  if (cmd === 'reboot') {
    let tag, label, rebootCustomerId = null, rebootAdminTarget = false;
    if (parsed.admin && parsed.targetTag) { const c = waFindCustomer(parsed.targetTag); tag = await resolveTargetTagForAdmin(parsed.targetTag); label = c?.name || parsed.targetTag; rebootCustomerId = c && !c.ambiguous ? c.id : null; rebootAdminTarget = true; }
    else {
      const cust = waCustomerByPhone(phone);
      if (!cust && !isAdmin) { await reply('❌ Nomor WA ini belum cocok dengan data pelanggan. Hubungi admin.'); return true; }
      tag = cust?.genieacs_tag || cust?.pppoe_username || phone; label = cust?.name || 'modem Anda';
      rebootCustomerId = cust?.id || null;
    }
    waSetPending(phone, 'reboot',
      { tag, label, customerId: rebootCustomerId, adminTarget: rebootAdminTarget },
      { role, isAdmin, isTech });
    await reply(`🔄 Reboot modem *${label}*? Internet putus ±2-5 menit.\nBalas *ya* untuk lanjut, *batal* untuk batal.`); return true;
  }
  const custCmds = ['cekpaket','lapor','admincontact','riwayatbayar','cekvoucher_cust','gantipaket','cekpromo','jadwalteknisi','isolirinfo','kirimulang','pindahalamat','berhenti','cekusage','kecepatan','gangguan','jadwalbayar','referral','survei','nilai','lokasi','jamkerja','daftarinfo','cekodp','antrean','garansi','sewa','kabelputus','lampu','restartjadwal','blokirdevice','tamu','cektagihan_qris'];
  if (custCmds.includes(cmd)) {
    const cust = waCustomerByPhone(phone);
    const needCust = !['lokasi','jamkerja','daftarinfo','cekodp','kabelputus','lampu','gangguan','cekpromo'].includes(cmd);
    if (needCust && !cust) { await reply('❌ Nomor WA ini belum cocok dengan data pelanggan, jadi data pribadi tidak bisa ditampilkan. Hubungi admin bila nomor berubah.'); return true; }
    if (cmd === 'cektagihan_qris') {
      const qrisRes = await waSendQris(phone, cust);
      if (!qrisRes.sent && qrisRes.provenFailed) await reply(qrisRes.fallbackText || formatCustomerInvoices(billingSvc.getInvoicesByCustomerId(cust.id) || [], cust.name));
      else if (!qrisRes.sent) await reply('Status kirim QRIS belum terbukti; periksa chat di atas sebelum meminta kirim ulang agar tidak dobel.');
      return true;
    }
    if (cmd === 'admincontact') { const n = getWhatsappAdminNumbers()[0] || getSetting('company_phone',''); await reply(n ? `📞 Admin: https://wa.me/${digitsWa(n)}` : 'Nomor admin belum diatur di sistem.'); return true; }
    if (cmd === 'lokasi') { const a = getSetting('company_address',''); await reply(a ? `📍 ${a}` : 'Alamat kantor belum diatur di sistem.'); return true; }
    if (cmd === 'jamkerja') { const j = getSetting('company_hours','') || getSetting('jam_kerja',''); await reply(j ? `🕒 Jam kerja: ${j}` : 'Jam kerja belum diatur di sistem. Gangguan darurat tetap bisa `lapor`.'); return true; }
    if (cmd === 'daftarinfo') { const pkgs = waSafeAll("SELECT name,price,speed_down FROM packages WHERE is_active=1 ORDER BY price LIMIT 10") || []; await reply('📝 *Pasang baru*\n' + (pkgs.length ? pkgs.map(p=>`• ${p.name} ${p.speed_down||''}Mbps ${rpWa(p.price)}/bln`).join('\n') : 'Paket belum tersedia.') + '\nKirim nama + alamat lengkap ke admin untuk dicek area/ODP.'); return true; }
    if (cmd === 'kabelputus') { await reply('🔌 Cek kabel fiber: jangan tekuk/tarik, konektor hijau harus klik, lampu LOS merah = sinyal hilang. Bila LOS menyala ketik `lapor LOS merah`.'); return true; }
    if (cmd === 'lampu') { await reply('💡 LOS merah: sinyal fiber hilang. PON kedip: modem belum terdaftar/terhubung OLT. Internet mati tapi PON normal: cek tagihan/isolir. WLAN mati: WiFi nonaktif.'); return true; }
    if (cmd === 'gangguan') { const info = getSetting('gangguan_info','') || getSetting('announcement',''); const t = waSafeGet("SELECT COUNT(*) c FROM tickets WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') IN ('open','in_progress','pending')"); await reply(info ? `⚠️ ${info}` : `Belum ada info gangguan area yang dicatat di sistem. Tiket aktif saat ini: ${t?.c ?? 'belum terbaca'}. Bila internet Anda bermasalah ketik \`lapor keluhan\`.`); return true; }
    if (cmd === 'cekpromo') { const pkgs = waSafeAll("SELECT name,price,promo_price,promo_cycles FROM packages WHERE is_active=1 AND promo_cycles>0 AND promo_price IS NOT NULL") || []; const slides = waSafeAll("SELECT title FROM promo_slides WHERE is_active=1 ORDER BY sort_order LIMIT 5") || []; await reply(pkgs.length || slides.length ? '🎁 *Promo*\n' + [...pkgs.map(p=>`• ${p.name}: ${rpWa(p.promo_price)} x ${p.promo_cycles} bln (reguler ${rpWa(p.price)})`), ...slides.map(s=>'• '+s.title)].join('\n') : 'Belum ada promo aktif yang tercatat di sistem.'); return true; }
    if (cmd === 'cekodp') { if (!rest) { await reply('Format: `cekodp nama area`'); return true; } const rows = waSafeAll("SELECT o.name,o.pon_port,o.port_capacity,(SELECT COUNT(*) FROM customers c WHERE c.odp_id=o.id) used FROM odps o WHERE o.name LIKE ? OR o.description LIKE ? LIMIT 10", '%'+rest+'%', '%'+rest+'%'); await reply(rows === null ? 'Data ODP belum tersedia.' : rows.length ? rows.map(o=>`• ${o.name} PON ${o.pon_port||'-'}: terpakai ${o.used}/${o.port_capacity}`).join('\n') : `ODP area *${rest}* tidak ditemukan di data.`); return true; }
    if (cmd === 'cekpaket') { await reply(`📦 *${cust.name}*\nPaket: ${cust.package_name||'belum tercatat'}\nHarga: ${cust.package_price!=null?rpWa(cust.package_price):'belum tercatat'}\nKecepatan: ${cust.speed_down||'-'}/${cust.speed_up||'-'} Mbps\nStatus: ${cust.status||'-'}\nMasa aktif: ${cust.expired_at||'mengikuti tagihan bulanan'}`); return true; }
    if (cmd === 'riwayatbayar' || cmd === 'kirimulang') { const rows = waSafeAll("SELECT * FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') ORDER BY paid_at DESC LIMIT 5", cust.id) || []; await reply(rows.length ? (cmd==='kirimulang'?'🧾 *Bukti pembayaran terakhir*\n':'🧾 *Riwayat pembayaran*\n') + rows.map(i=>`• ${formatIndonesianPeriod(i.period_month,i.period_year)} ${rpWa(i.amount)} LUNAS ${i.paid_at||''} (#${i.id})`).join('\n') : 'Belum ada pembayaran lunas tercatat.'); return true; }
    if (cmd === 'cekvoucher_cust') { const pkgs = waSafeAll("SELECT profile_name,price,validity FROM voucher_packages WHERE is_active=1 ORDER BY price LIMIT 10") || waSafeAll("SELECT DISTINCT profile_name,price,validity FROM voucher_batches ORDER BY price LIMIT 10") || []; const orders = waSafeAll("SELECT profile_name,status,created_at FROM public_voucher_orders WHERE buyer_phone LIKE ? ORDER BY id DESC LIMIT 3", '%'+suffixWa(phone)) || []; await reply('🎟️ *Voucher hotspot*\n' + (pkgs.length?pkgs.map(p=>`• ${p.profile_name} ${rpWa(p.price)} ${p.validity||''}`).join('\n'):'Paket voucher belum tersedia.') + (orders.length?'\n\nPesanan Anda:\n'+orders.map(o=>`• ${o.profile_name} ${o.status} ${o.created_at}`).join('\n'):'') + '\nBeli lewat portal/admin.'); return true; }
    if (cmd === 'lapor' || cmd === 'gantipaket' || cmd === 'pindahalamat' || cmd === 'berhenti') {
      if (!rest) { await reply(`Format: \`${cmd} isi keterangan\``); return true; }
      const subj = { lapor:'Laporan gangguan WA', gantipaket:'Pengajuan ganti paket', pindahalamat:'Pengajuan pindah alamat', berhenti:'Pengajuan berhenti berlangganan' }[cmd];
      const id = waTicket(cust, subj, rest);
      const storedTpl = (() => { try { return db.getAppSetting('whatsapp_ticket_new_message', '') || ''; } catch (_) { return ''; } })();
      await reply(ticketGreeting.ensureApology(ticketGreeting.renderTicketTemplate(
        String(storedTpl).trim() ? storedTpl
          : ticketGreeting.DEFAULT_TICKET_TEMPLATES.whatsapp_ticket_new_message,
        { nama: cust.name || '', tiket: id, subjek: subj,
          status: ticketGreeting.customerStatusLabel('open'), teknisi: 'menunggu penugasan admin' })));
      return true;
    }
    if (cmd === 'jadwalteknisi' || cmd === 'antrean') { const rows = waSafeAll("SELECT t.id,t.subject,t.status,t.created_at,tech.name tech FROM tickets t LEFT JOIN technicians tech ON tech.id=t.technician_id WHERE t.customer_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_') IN ('open','in_progress','pending') ORDER BY t.id", cust.id) || []; let etaByTicket = {}; try { etaByTicket = techLocations.etaForCustomerTickets(cust.id) || {}; } catch (_) {} await reply(ticketGreeting.sapaanPelanggan(cust.name || '') + '\n\n' + (rows.length ? rows.map(t=>{ const eta = etaByTicket[Number(t.id)]; const etaText = eta?.eta_text ? `\n  🛵 ${eta.state === 'en_route' ? 'Perkiraan tiba: ' + eta.eta_text + ' (perkiraan dari GPS teknisi, bisa berubah di jalan)' : eta.eta_text}` : ''; return `• Tiket #${t.id} ${t.subject} — ${t.status}${t.tech?', teknisi '+t.tech:''} (${t.created_at})${etaText}`; }).join('\n') : 'Tidak ada tiket/antrean aktif untuk Anda.')); return true; }
    if (cmd === 'isolirinfo') { const split = waBasisSplit(billingSvc.getUnpaidInvoicesByCustomerId(cust.id) || []); await reply(`Status layanan: *${cust.status||'-'}*\nTagihan basis bayar-dulu belum bayar: ${split.basis.length} (${rpWa(split.basisTotal)})${split.outside.length ? `\nPeriode berikutnya belum masuk basis: ${split.outside.length} (${rpWa(split.outsideTotal)}), belum perlu dibayar sekarang` : ''}\n${String(cust.status).toLowerCase().includes('suspend')||String(cust.status).toLowerCase().includes('isolir')?'Layanan terisolir, aktif lagi sesudah tagihan basis lunas. Ketik `cektagihan`.':'Tidak tercatat terisolir.'}`); return true; }
    if (cmd === 'jadwalbayar') { await reply(`📅 Jatuh tempo/isolir Anda: tanggal *${cust.isolate_day || getSetting('isolir_day','belum diatur')}* tiap bulan. Ketik \`cektagihan\` untuk nominal.`); return true; }
    if (cmd === 'cekusage') { const now = getCurrentDateInTimezone(); const u = waSafeGet('SELECT * FROM customer_usage WHERE customer_id=? AND period_month=? AND period_year=?', cust.id, now.getMonth()+1, now.getFullYear()); const gb = b => (Number(b||0)/1073741824).toFixed(2)+' GB'; await reply(u ? `📊 Pemakaian bulan ini\nDownload: ${gb(u.bytes_in)}\nUpload: ${gb(u.bytes_out)}\nTerakhir: ${u.updated_at||'-'}` : 'Data pemakaian bulan ini belum tersedia di sistem.'); return true; }
    if (cmd === 'kecepatan') { await reply(`🚀 Paket Anda ${cust.speed_down||'-'}/${cust.speed_up||'-'} Mbps. Tes di speedtest.net dekat modem pakai WiFi 5GHz/kabel, kirim hasilnya lewat \`lapor hasil speedtest ...\` bila jauh di bawah paket.`); return true; }
    if (cmd === 'referral') { const bonus = getSetting('referral_bonus',''); await reply(`🤝 Kode referral Anda: *GBS-${cust.id}*\n${bonus?'Bonus: '+bonus:'Bonus referral belum diatur di sistem, tanyakan admin sebelum menjanjikan bonus ke tetangga.'}`); return true; }
    if (cmd === 'survei' || cmd === 'nilai') {
      // Format: nilai 5 komentar  |  nilai #123 5 komentar
      // Tanpa nomor tiket: tiket selesai terbaru milik pelanggan yang belum dinilai.
      const m = String(rest || '').trim().match(/^(?:#?(\d+)\s+)?([1-5])(?:\s+([\s\S]+))?$/);
      if (!m) { await reply('Format penilaian sesudah tiket selesai: `nilai 5 komentar` atau `nilai #123 5 komentar`. Bintang 1-5; nilai 1-2 wajib alasan.'); return true; }
      try {
        const ticketId = m[1] ? Number(m[1]) : customerTicketRatings.latestRateableTicket(cust.id)?.id;
        if (!ticketId) { await reply('Belum ada tiket selesai yang menunggu penilaian untuk akun Anda.'); return true; }
        const result = customerTicketRatings.submitCustomerRating({
          customerId: cust.id, ticketId, stars: Number(m[2]),
          comment: m[3] || '', source: 'customer_whatsapp'
        });
        if (!result.duplicate) {
          try {
            require('./adminNotifyService.js').notify({
              dedupeKey: `ticket_rating:${result.ticket.id}`,
              type: result.needsFollowUp ? 'ticket_rating_low' : 'ticket_rating',
              severity: result.needsFollowUp ? 'warning' : 'info',
              title: result.needsFollowUp
                ? `⭐ Penilaian rendah ${result.rating.stars}/5 tiket #${result.ticket.id}`
                : `⭐ Penilaian pelanggan ${result.rating.stars}/5 tiket #${result.ticket.id}`,
              body: `${result.ticket.customer_name || cust.name || 'Pelanggan'} menilai teknisi ${result.ticket.technician_name || '-'} ${result.rating.stars}/5 untuk "${result.ticket.subject || 'tiket'}".` +
                (result.rating.comment ? ` Komentar: ${result.rating.comment}` : '') +
                (result.needsFollowUp ? ' Mohon admin tindak lanjuti.' : ''),
              speech: result.needsFollowUp
                ? `Penilaian rendah ${result.rating.stars} dari 5 untuk tiket ${result.ticket.id}. Mohon admin tindak lanjuti.`
                : `Penilaian pelanggan ${result.rating.stars} dari 5 untuk tiket ${result.ticket.id}.`,
              payload: { ticketId: result.ticket.id, technicianId: result.ticket.technician_id || null, stars: result.rating.stars }
            });
          } catch (_) {}
        }
        await reply(result.duplicate
          ? `Penilaian tiket #${result.ticket.id} sudah tercatat sebelumnya: ${result.rating.stars}/5. Terima kasih.`
          : `⭐ Terima kasih, penilaian ${result.rating.stars}/5 untuk tiket #${result.ticket.id} sudah tercatat.${result.needsFollowUp ? ' Admin akan menindaklanjuti masukan Anda.' : ''}`);
      } catch (e) { await reply('⚠️ ' + e.message); }
      return true;
    }
    if (cmd === 'garansi') { await reply(cust.install_date ? `Tanggal pasang tercatat: ${cust.install_date}. Masa garansi perangkat belum tercatat di sistem, admin yang memastikan.` : 'Tanggal pasang/garansi belum tercatat di sistem.'); return true; }
    if (cmd === 'sewa') { await reply('Status modem sewa/milik sendiri belum tercatat di sistem. Admin yang memastikan dari data pemasangan.'); return true; }
    if (cmd === 'restartjadwal') { await reply('Reboot otomatis terjadwal belum tersedia di sistem. Ketik `reboot` untuk restart sekarang.'); return true; }
    if (cmd === 'blokirdevice') { await reply('Blokir device dari WA belum tersedia. Ketik `cekterhubung` untuk lihat device, lalu `gantipassword SandiBaru` untuk mengeluarkan device asing.'); return true; }
    if (cmd === 'tamu') { await reply('WiFi tamu sementara dari WA belum tersedia di sistem. Admin/teknisi bisa bantu aktifkan SSID tamu di modem.'); return true; }
  }
  const adminCmds = ['cekpelanggan','cekmodem','cekolt','cekpon','cekpppoe','cekvoucher_admin','cekserver','cekwa','kirimtagihan','kirimqris','aktifkan','omzet','belumbayar','bayaradmin','laporan','backup','restartbilling','broadcast','tiket','selesaiket','cekarea','sinyallemah','offline','baru','pasang','stok','jadwal','lokasipelanggan','foto','catatan','darurat','cekups','cekuplink','harian','target'];
  if (!adminCmds.includes(cmd)) return false;
  if (!isAdmin && !isTech) { await reply('❌ Perintah ini khusus Owner/NOC/Teknisi terdaftar.'); return true; }
  const ownerOnly = ['omzet','belumbayar','bayaradmin','laporan','harian','target'];
  const nocUp = ['kirimtagihan','kirimqris','aktifkan','backup','restartbilling','broadcast','darurat','selesaiket'];
  if (ownerOnly.includes(cmd) && role !== 'owner') { await reply('❌ Khusus Owner.'); return true; }
  if (nocUp.includes(cmd) && role === 'teknisi') { await reply('❌ Khusus Owner/NOC.'); return true; }
  const targetCust = () => { const c = waFindCustomer(rest); if (!c) return null; if (c.ambiguous) return c; return c; };
  const needTarget = async () => { const c = targetCust(); if (!c) { await reply(`Pelanggan *${rest||'-'}* tidak ditemukan. Format: \`${cmd} nama/id/nohp\``); return null; } if (c.ambiguous) { await reply('Nama tidak spesifik:\n' + c.ambiguous.map(x=>`• #${x.id} ${x.name}`).join('\n')); return null; } return c; };
  if (['cekpelanggan','lokasipelanggan','foto','pasang'].includes(cmd)) { const c = await needTarget(); if (!c) return true;
    if (cmd === 'lokasipelanggan') await reply(`📍 *${c.name}*\n${c.address||'Alamat belum tercatat'}\nArea: ${c.area||'-'}${c.lat&&c.lng?`\nhttps://maps.google.com/?q=${c.lat},${c.lng}`:'\nKoordinat belum tercatat.'}`);
    else if (cmd === 'foto') { const t = waSafeAll("SELECT id,subject,photos,customer_photos FROM tickets WHERE customer_id=? AND (photos<>'' OR customer_photos<>'') ORDER BY id DESC LIMIT 3", c.id) || []; await reply(t.length ? t.map(x=>`Tiket #${x.id} ${x.subject}: foto tercatat di panel admin.`).join('\n') : `Belum ada foto pemasangan/tiket untuk *${c.name}* di sistem.`); }
    else if (cmd === 'pasang') await reply(`🔧 *${c.name}*\nTanggal pasang: ${c.install_date||'belum tercatat'}\nPaket: ${c.package_name||'-'} • PPPoE: ${c.pppoe_username||'-'}\nArea/ODP: ${c.area||'-'}/${c.odp_id||'-'} PON ${c.pon_port||'-'}`);
    else if (role === 'teknisi') { await reply(`👤 *${c.name}* (#${c.id})\nHP: ${c.phone||'-'} • Area: ${c.area||'-'}\nPaket: ${c.package_name||'-'} • Status: ${c.status||'-'}\nPPPoE: ${c.pppoe_username||'-'} • Tag: ${c.genieacs_tag||'-'}`); }
    else { const split = waBasisSplit(billingSvc.getUnpaidInvoicesByCustomerId(c.id)||[]); await reply(`👤 *${c.name}* (#${c.id})\nHP: ${c.phone||'-'} • Area: ${c.area||'-'}\nPaket: ${c.package_name||'-'} • Status: ${c.status||'-'}\nPPPoE: ${c.pppoe_username||'-'} • Tag: ${c.genieacs_tag||'-'}\nBelum bayar basis bayar-dulu: ${split.basis.length} (${rpWa(split.basisTotal)})${split.outside.length ? `\nPeriode berikutnya belum masuk basis: ${split.outside.length} (${rpWa(split.outsideTotal)})` : ''}`); }
    return true; }
  if (cmd === 'cekmodem') { const c = await needTarget(); if (!c) return true; const tag = await resolveTargetTagForAdmin(c.genieacs_tag||c.pppoe_username||rest); const data = await customerDevice.getCustomerDeviceData(tag); await reply(formatInfo(data)); return true; }
  if (cmd === 'catatan') { const m = rest.match(/^(\S+)\s+([\s\S]+)$/); if (!m) { await reply('Format: `catatan nama/id isi catatan`'); return true; } const c = waFindCustomer(m[1]); if (!c || c.ambiguous) { await reply('Pelanggan tidak ditemukan/tidak spesifik.'); return true; } const id = waTicket(c, 'Catatan '+role, m[2]); await reply(`✅ Catatan tercatat sebagai tiket #${id} untuk *${c.name}*.`); return true; }
  if (cmd === 'cekarea') { const cekAreaSvc44 = require('./techService.js'); const rows = waSafeAll(`SELECT area,COUNT(*) total,SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('active','aktif') THEN 1 ELSE 0 END) aktif FROM customers WHERE ${cekAreaSvc44.areaSql('area')} LIKE ? GROUP BY area ORDER BY total DESC LIMIT 15`, '%'+cekAreaSvc44.normalizeAreaName(rest)+'%') || []; /* Audit44 integrasi wilayah */ await reply(rows.length ? rows.map(r=>`• ${r.area||'(tanpa area)'}: ${r.aktif}/${r.total} aktif`).join('\n') : 'Area tidak ditemukan di data pelanggan.'); return true; }
  if (cmd === 'baru') { const rows = waSafeAll("SELECT id,name,area,created_at FROM customers ORDER BY id DESC LIMIT 10") || []; await reply('🆕 Pelanggan terbaru\n' + rows.map(c=>`• #${c.id} ${c.name} (${c.area||'-'}) ${c.created_at||''}`).join('\n')); return true; }
  if (cmd === 'stok') { const rows = waSafeAll("SELECT i.name,i.unit,i.min_stock,COALESCE(SUM(s.quantity),0) qty FROM inventory_items i LEFT JOIN inventory_stock s ON s.item_id=i.id AND s.status='available' GROUP BY i.id ORDER BY qty ASC LIMIT 20"); await reply(rows===null||!rows.length ? 'Data stok belum tersedia/kosong di sistem.' : '📦 *Stok*\n'+rows.map(r=>`• ${r.name}: ${r.qty} ${r.unit}${r.qty<=r.min_stock?' ⚠️ menipis':''}`).join('\n')); return true; }
  if (cmd === 'jadwal' || cmd === 'tiket') { const rows = waSafeAll("SELECT t.id,t.subject,t.status,t.created_at,c.name cust,tech.name tech FROM tickets t LEFT JOIN customers c ON c.id=t.customer_id LEFT JOIN technicians tech ON tech.id=t.technician_id WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_') IN ('open','in_progress','pending') ORDER BY t.id LIMIT 15") || []; await reply(rows.length ? rows.map(t=>`• #${t.id} ${t.cust||'Umum'} — ${t.subject} (${t.status}${t.tech?', '+t.tech:''})`).join('\n') : 'Tidak ada tiket aktif.'); return true; }
  if (cmd === 'selesaiket') { const id = parseInt(rest,10); if (!id) { await reply('Format: `selesaiket ID`'); return true; } const r = waSafeGet('SELECT id,status,technician_id,stock_usage_status,checklist_json FROM tickets WHERE id=?', id); if (!r) { await reply('Tiket tidak ditemukan.'); return true; } const hasStockReport = techStockReports.validTicketStockReport(id); const st43 = String(r.status||'').trim().toLowerCase().replace(/[\s-]+/g,'_'); const done43 = ['resolved','closed','done','completed','selesai','ditutup'].includes(st43); if (done43) { await reply(`ℹ️ Tiket #${id} sudah selesai; tidak diselesaikan/dinotifikasi ulang.`); return true; } if (['cancelled','canceled','batal','dibatalkan'].includes(st43)) { await reply(`⚠️ Tiket #${id} sudah dibatalkan; tidak diubah jadi selesai.`); return true; } if (!['open','in_progress','pending'].includes(st43)) { await reply(`⚠️ Status tiket #${id} belum terbaca aktif; periksa di panel sebelum menyelesaikan.`); return true; } if (r.technician_id && !hasStockReport) { await reply(`⚠️ Tiket #${id} belum bisa diselesaikan. Teknisi wajib mengirim konfirmasi barang/laporan stok dulu: daftar barang diterima atau tidak ada barang (noGoods), beserta bahan terpakai atau tidak pakai bahan. Foto tidak wajib.`); return true; } /* Keputusan Imam: tanpa take foto tugas; screenshot RX/speedtest tidak mengunci, konfirmasi barang/laporan stok sah + checklist yang wajib. */ const sopResult = sopChecklist.savedSopChecklist(r.checklist_json, sopChecklist.configuredExtraLabels()); if (r.technician_id && !sopResult.ok) { await reply(`⚠️ Tiket #${id} belum bisa diselesaikan. ` + sopChecklist.sopChecklistError(sopResult.missing)); return true; } db.prepare("UPDATE tickets SET status='resolved', completed_at=COALESCE(completed_at,(NOW_LOCAL())), updated_at=(NOW_LOCAL()) WHERE id=?").run(id); try { require('./techWaNotifyService.js').notifyTicketCompleted({ ticket: { id }, techName: 'Admin' }); } catch (e) { logger.warn('[WA Bot] laporan selesai: ' + e.message); } await reply(`✅ Tiket #${id} selesai.`); return true; }
  if (cmd === 'cekserver') { const os = require('os'); await reply(`🖥️ Beban: ${os.loadavg().map(x=>x.toFixed(2)).join(' ')}\nRAM bebas: ${(os.freemem()/1073741824).toFixed(2)}/${(os.totalmem()/1073741824).toFixed(2)} GB\nUptime server: ${(os.uptime()/3600).toFixed(1)} jam`); return true; }
  if (cmd === 'cekwa') { await reply(`💬 WhatsApp bot: ${whatsappStatus.connection}\nNomor: ${whatsappStatus.phoneNumber||'-'}`); return true; }
  if (cmd === 'cekups') { await reply('Data UPS belum tersedia di sistem (belum ada sensor/monitoring UPS).'); return true; }
  if (cmd === 'cekuplink') { try { const pp = await mikrotikSvc.getPppoeActive(); await reply(`🌐 MikroTik merespons, PPPoE aktif: ${pp.length}. Traffic uplink belum terbaca dari perintah ini.`); } catch (e) { await reply('Uplink/MikroTik belum terbaca: ' + e.message); } return true; }
  if (cmd === 'cekpppoe') { try { const p = await mikrotikSvc.getPppoeActive(); const h = await mikrotikSvc.getHotspotActive(); await reply(formatActiveMikrotik(Array.isArray(p)?p:[], Array.isArray(h)?h:[])); } catch (e) { await reply('Data PPPoE belum terbaca: ' + e.message); } return true; }
  if (cmd === 'cekvoucher_admin') { const s = waSafeGet("SELECT COUNT(*) total,SUM(CASE WHEN status='used' THEN 1 ELSE 0 END) used FROM vouchers"); const o = waSafeGet("SELECT COUNT(*) c FROM public_voucher_orders WHERE date(created_at)=date(NOW_LOCAL())"); await reply(`🎟️ Voucher tercatat: ${s?.total??'belum terbaca'}, terpakai: ${s?.used??'-'}\nPesanan voucher hari ini: ${o?.c??'-'}`); return true; }
  if (['cekolt','cekpon','sinyallemah','offline'].includes(cmd)) {
    try {
      const oltSvc = require('./oltService'); const olts = oltSvc.getActiveOlts ? oltSvc.getActiveOlts() : [];
      if (!olts.length) { await reply('OLT aktif belum tercatat.'); return true; }
      let out = [];
      for (const o of olts) { const st = await oltSvc.getOltStats(o.id, cmd!=='cekolt'); if (!st || st.error) { out.push(`• ${o.name}: belum terbaca${st?.error?' ('+st.error+')':''}`); continue; }
        if (cmd === 'cekolt') out.push(`• ${o.name}: ONU ${st.onus_online??'-'}/${st.onus_total??'-'} online, offline ${st.onus_offline??'-'}, sinyal lemah ${st.onus_weak??'-'}`);
        else { let onus = st.onus||[]; if (cmd==='cekpon') onus = onus.filter(u=>String(u.pon_port??u.port??u.pon??'')===String(rest)); if (cmd==='offline') onus = onus.filter(u=>!/online|up|active/i.test(String(u.status||''))); if (cmd==='sinyallemah') onus = onus.filter(u=>Number(u.rx_power??u.rxPower??u.rx)<-25).sort((a,b)=>Number(a.rx_power??a.rx)-Number(b.rx_power??b.rx));
          out.push(`• ${o.name} (${onus.length}):\n` + (onus.slice(0,15).map(u=>`  - ${u.name||u.customer_name||u.mac||u.serial||'-'} PON ${u.pon_port??u.port??'-'} RX ${u.rx_power??u.rxPower??u.rx??'-'} ${u.status||''}`).join('\n') || '  tidak ada')); } }
      await reply(out.join('\n'));
    } catch (e) { await reply('Data OLT belum terbaca: ' + e.message); }
    return true; }
  if (cmd === 'kirimtagihan' || cmd === 'kirimqris') { const c = await needTarget(); if (!c) return true; if (!c.phone) { await reply('Nomor HP pelanggan kosong.'); return true; } const inv = billingSvc.getInvoicesByCustomerId(c.id) || []; let text = formatCustomerInvoices(inv, c.name); let ok = false; let uncertain = false; if (cmd==='kirimqris') { const qr = await waSendQris(c.phone, c); ok = qr.sent; uncertain = !qr.sent && !qr.provenFailed; if (!ok && qr.fallbackText) text = qr.fallbackText; } if (!ok && !uncertain) { try { ok = await sendWA(c.phone, text, { category: 'manual', recipientRole: 'customer', customerName: c.name || '', customerContext: 'billing' }); } catch (e) { uncertain = waGuard.isUncertainError(e); ok = false; } } await reply(ok ? `✅ Tagihan terkirim ke *${c.name}*.` : uncertain ? '⚠️ Status kirim QRIS belum terbukti; jangan kirim ulang dulu agar tidak dobel.' : '❌ Gagal kirim, cek koneksi WhatsApp.'); return true; }
  if (cmd === 'aktifkan') { const c = await needTarget(); if (!c) return true; return await executeAdminBuka(String(c.id), reply); }
  if (cmd === 'omzet' || cmd === 'laporan' || cmd === 'harian') { const s = billingSvc.getDashboardStats(); const today = billingSvc.getTodayRevenue ? billingSvc.getTodayRevenue() : null; await reply(`💰 Hari ini: ${rpWa(today?.total||0)} (${today?.count||0} pembayaran)\nBulan ini: ${rpWa(s.thisMonth)}\nTotal lunas: ${rpWa(s.totalRevenue)}\nPiutang: ${rpWa(s.pendingAmount)} (${s.unpaidCount} tagihan)`); return true; }
  if (cmd === 'belumbayar') { const rows = billingSvc.getTopUnpaid ? billingSvc.getTopUnpaid(15) : []; await reply(rows.length ? '⏳ *Belum bayar terbesar*\n'+rows.map(r=>`• ${r.customer_name||r.name||'-'} ${rpWa(r.total_unpaid||r.amount||0)}`).join('\n') : 'Tidak ada tunggakan tercatat.'); return true; }
  if (cmd === 'target') { const t = Number(getSetting('monthly_revenue_target',0))||0; const s = billingSvc.getDashboardStats(); await reply(t ? `🎯 Target bulan ini ${rpWa(t)}, tercapai ${rpWa(s.thisMonth)} (${Math.round(s.thisMonth/t*100)}%)` : `Target omzet belum diatur di sistem. Omzet bulan ini: ${rpWa(s.thisMonth)}`); return true; }
  if (cmd === 'bayaradmin') {
    // Audit36 #16: nominal rupiah utuh ketat (desimal ditolak,
    // pemisah ribuan sah) + rencana multi-tagihan tertua dulu.
    const m = rest.match(/^([\s\S]+)\s+(\d[\d.,]*)$/);
    if (!m) { await reply('Format: `bayar nama nominal` (nominal rupiah utuh, contoh 150000 atau 150.000)'); return true; }
    const c = waFindCustomer(m[1]);
    if (!c || c.ambiguous) { await reply('Pelanggan tidak ditemukan/tidak spesifik.'); return true; }
    const nominal = require('./moneyAudit34Service').parseStrictRupiahInput(m[2]);
    if (nominal === null) { await reply('❌ Nominal tidak sah: tulis rupiah utuh tanpa desimal, contoh `bayar ' + c.name + ' 150000` atau `150.000`. Tidak ada yang dicatat.'); return true; }
    const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(c.id) || [];
    if (!unpaid.length) { await reply(`✅ *${c.name}* tidak ada tunggakan.`); return true; }
    const plan36 = require('./moneyAudit35Service').waBayarAdminPlan(unpaid, nominal);
    if (!plan36.ok && !plan36.needsConfirm) { await reply(plan36.message); return true; }
    if (plan36.needsConfirm) {
      waSetPending(phone, 'bayar_excess', { customerId: c.id, customerName: c.name,
        invoiceId: plan36.invoices[0].id, invoices: plan36.invoices,
        nominal, excess: plan36.excess }, { role, isAdmin, isTech });
      await reply('🧾 *Konfirmasi pembayaran*\nPelanggan: *' + c.name + '* (ID ' + c.id + ')\nNominal dibayar: *' + rpWa(nominal) + '*\n' + plan36.message + '\n\nBalas *SALDO* untuk kelebihan masuk saldo pelanggan, atau *KEMBALIAN* untuk kembalian tunai tercatat. Tagihan belum dilunasi sebelum pilihan ini.');
      return true;
    }
    waSetPending(phone, 'admin_bayar', { customerId: c.id, customerName: c.name,
      invoices: plan36.invoices, nominal,
      remainingCount: plan36.remaining.length,
      remainingTotal: plan36.remainingTotal }, { role, isAdmin, isTech });
    await reply('🧾 *Konfirmasi pembayaran*\nPelanggan: *' + c.name + '* (ID ' + c.id + ')' +
      '\nTagihan tertua yang akan lunas: ' + plan36.invoices.map(i => '#' + i.id + ' ' + rpWa(i.amount)).join(', ') +
      '\nNominal dibayar: *' + rpWa(nominal) + '*' +
      (plan36.remaining.length ? '\nSisa sesudah ini: ' + plan36.remaining.length + ' tagihan ' + rpWa(plan36.remainingTotal) : '\nSesudah ini tidak ada sisa tunggakan.') +
      '\n\nBelum dicatat. Balas *ya* untuk mencatat lunas, *batal* untuk batal. (2 menit)');
    return true;
  }
  if (cmd === 'backup') { try { const r = await require('./backupService').backupAll(); await reply(r.success ? `✅ Backup selesai: ${r.fileName}` : '❌ Backup gagal: ' + (r.error||'tidak diketahui')); } catch (e) { await reply('❌ Backup gagal: ' + e.message); } return true; }
  if (cmd === 'restartbilling') { waSetPending(phone,'restartbilling',{},{role,isAdmin,isTech}); await reply('♻️ Restart Billing sekarang? Balas *ya* / *batal*.'); return true; }
  if (cmd === 'broadcast') { if (!rest) { await reply('Format: `broadcast isi pesan`'); return true; } waSetPending(phone,'broadcast',{text:rest,campaignInstanceId:require('crypto').randomUUID()},{role,isAdmin,isTech}); await reply(`📣 Broadcast ke semua pelanggan aktif:\n${rest}\nBalas *ya* / *batal*.`); return true; }
  if (cmd === 'darurat') { const m = rest.match(/^(\S+)\s+([\s\S]+)$/); if (!m) { await reply('Format: `darurat area isi pesan`'); return true; } waSetPending(phone,'darurat',{area:m[1],text:'🚨 *INFO DARURAT*\n'+m[2],campaignInstanceId:require('crypto').randomUUID()},{role,isAdmin,isTech}); await reply(`🚨 Broadcast darurat area *${m[1]}*:\n${m[2]}\nBalas *ya* / *batal*.`); return true; }
  return false;
}

export async function processIncomingCommand({
  senderPhone,
  text,
  reply,
  senderName = '',
  key = null,
  sock = null,
  lidStore = null,
  isFromWebhook = false,
  quoted = null,
  fromMeOwner = false
}) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  let phone = String(senderPhone || '').replace(/\D/g, '');
  if (phone.startsWith('0')) {
    phone = '62' + phone.slice(1);
  }

  const msgKey = key || {
    remoteJid: phone ? `${phone}@s.whatsapp.net` : null,
    senderPn: phone ? `${phone}@s.whatsapp.net` : null
  };

  const currentLidStore = lidStore || getDefaultLidStore();
  const currentSockInstance = sock || currentSock;

  logger.info(`[WA] Pesan masuk dari ${maskLogId(msgKey.remoteJid || phone)}`);
  const adminSet = loadWhatsappAdminSet(currentLidStore);
  const techSet = loadWhatsappTechSet(currentLidStore);
  // Security Guard: Webhooks can be spoofed by HTTP POST, so webhook requests MUST NEVER be granted admin privileges!
  const isAdmin = !isFromWebhook && (fromMeOwner === true || (phone && adminSet.has(phone)) || isWhatsappAdminKey(msgKey, adminSet, currentSockInstance, currentLidStore));
  const isTech = !isAdmin && !isFromWebhook &&
    ((phone && techSet.has(phone)) || isWhatsappAdminKey(msgKey, techSet, currentSockInstance, currentLidStore));
  const senderRole = waRole(phone, isAdmin, isTech);
  logger.info(`[WA] Sender: ${maskLogId(msgKey.remoteJid || phone)}, isAdmin=${isAdmin}, isTech=${isTech}`);
  // Sapaan sopan semua balasan bot ke pelanggan (termasuk
  // penolakan BUKA/SALDO di bawah, menu, cek
  // tagihan, lapor, AI/Cindy WA, dll). Admin/teknisi dan seller
  // terdaftar (internal) tidak diubah. Nama hanya dari data
  // pelanggan; tidak dikenal cukup "Kak".
  const rawReply = reply;
  const isSellerSender = !isAdmin && !isTech && (() => {
    try { return Boolean(agentSvc.getAgentByPhone(phone)); }
    catch (_) { return false; }
  })();
  const internalSender = (!isAdmin && !isTech) ? waInternalByPhone(phone) : null;
  if (!isAdmin && !isTech && !isSellerSender && !internalSender) {
    const botCustomer = waCustomerByPhone(phone); // tepat satu saja
    const salamInput = /^\s*(assalamu'?alaikum|aslm|samlikum)/i.test(text);
    reply = async (msg, options = {}) => {
      const raw = String(msg || '');
      let out;
      if (/^\s*(وَعَلَيْكُمُ|wa'?alaikum)/i.test(raw)) {
        out = raw; // jawaban salam sudah di depan, jangan ditimpa sapaan
      } else {
        out = ticketGreeting.ensureCustomerMessage(raw, {
          name: botCustomer ? (botCustomer.name || '') : '',
          context: 'bot',
        });
        if (salamInput) {
          // Balasan salam didahulukan Waalaikumsalam.
          out = out.replace(/^assalamu'?alaikum[^\n]*\n*/i, '');
          out = 'Wa\'alaikumussalam warahmatullahi wabarakatuh.\n\n' + out.trim();
        }
        // Penutup tidak di tiap balasan pendek.
        if (raw.trim().length < 160 && !/salam,?\s*\n\s*(tim gobes net|admin)/i.test(raw)) {
          out = out.replace(/\n\nSalam,\nTim Gobes Net\s*$/i, '');
        }
      }
      return rawReply(out, { ...options, raw: true });
    };
  }
  // BUKA blokir brute-force: balas peringatan ketik BUKA (admin
  // persis saja; teknisi/seller/bukan admin ditolak tanpa eksekusi).
  try {
    const m35 = require('./bruteUnblockService');
    if (m35.parseBukaCommand(text)) {
      const q = m35.extractQuotedAlert(quoted || {});
      const watchdog = require('./securityWatchdogService');
      const out = await m35.handleBukaBlokir(db, {
        text, phone, isAdmin: Boolean(isAdmin) && !isFromWebhook,
        fromWebhook: Boolean(isFromWebhook),
        messageId: String(msgKey?.id || ''),
        quotedId: q.quotedId, quotedText: q.quotedText,
        maintenance: m35.bruteMaintenanceActive(db),
        // Pause darurat guard (DB) sama ditahan seperti
        // wa_send_paused; satu definisi boolean waGuard
        // (Audit akhir: 'ya'/'aktif'/'on' juga pause, dulu
        // BUKA tetap jalan karena hanya 1/'true' yang dibaca).
        waPaused: Boolean(waGuard.manualPauseReason()),
        listBlocks: async () => {
          const st = await watchdog.getDetailedSecurityStatus();
          const rows = [];
          for (const b of (st.mikrotikBlockedIps || []))
            rows.push({ ip: b.address, mac: '', routerId: b.routerId, label: b.router });
          for (const b of (st.mikrotikBlockedMacs || []))
            rows.push({ ip: b.address && b.address !== '-' ? b.address : '',
              mac: b.mac, routerId: b.routerId, label: b.router });
          for (const b of (st.appBlockedIps || []))
            rows.push({ ip: b.ip, mac: '', label: 'aplikasi' });
          // Audit36 #1: daftar sebagian diteruskan apa adanya;
          // handler menahan daftar/sasaran tak ditemukan.
          return { items: rows, partial: st.partial === true,
            failedRouters: st.failedRouters || [] };
        },
        unblock: async ({ ip, mac, routerId }) => {
          const r = await watchdog.unblockMikrotikTarget({
            target: ip || mac, routerId: routerId || null });
          return { success: Boolean(r && r.success === true),
            found: r ? r.found : undefined,
            partial: Boolean(r && r.partial),
            message: r?.message || '' };
        },
      });
      // Balasan BUKA adalah jawaban perintah admin yang baru saja
      // diketik (daftar blokir/sukses/gagal bisa identik dengan
      // balasan <30 detik sebelumnya): dedupe balasan bot 30 detik
      // tidak boleh menahannya, Imam mengira BUKA tidak merespons.
      // Batas 20 balasan/menit/nomor waGuard tetap berlaku.
      if (out.handled) { await reply(out.reply, { raw: true, allowDuplicate: true }); return true; }
    }
  } catch (e) {
    logger.warn('[WA BUKA] ' + moneyPolicy.redactSensitiveText(e.message || e));
    await reply('⚠️ Buka blokir belum dijalankan karena pengaman belum terbaca. Kirim BUKA lagi sesudah beberapa saat.', { raw: true, allowDuplicate: true });
    return true;
  }
  // Pilihan kelebihan bayar WA (S12): SALDO / KEMBALIAN.
  // Audit36 #7/#16: snapshot nominal+tagihan, lunas+kelebihan
  // satu transaksi; berubah/gagal = semua batal.
  if (/^(saldo|kembalian)$/i.test(trimmed)) {
    const p35 = waPendingConfirm.get(phone);
    if (p35 && p35.action === 'bayar_excess' && p35.expires >= Date.now()) {
      waPendingConfirm.delete(phone);
      if (!isAdmin || p35.phone !== String(phone || '') ||
          Boolean(p35.isAdmin) !== Boolean(isAdmin)) { await reply('❌ Pilihan kelebihan bayar khusus admin yang sama. Tidak dijalankan.', { raw: true }); return true; }
      try { require('./moneyAudit34Service').assertNotMaintenance(db, 'perintah uang WA'); }
      catch (e) { await reply('⚠️ ' + e.message + ' Pembayaran tidak dicatat; ulangi perintah sesudah maintenance selesai.', { raw: true }); return true; }
      const choice = trimmed.toLowerCase();
      const invoices36 = Array.isArray(p35.data.invoices) && p35.data.invoices.length
        ? p35.data.invoices
        : [{ id: p35.data.invoiceId,
            amount: Number(p35.data.nominal) - Number(p35.data.excess) }];
      try {
        const settled36 = billingSvc.withDeferredPaidEffects(() =>
          require('./moneyAudit35Service').settleWaPayAtomic(db, {
            customerId: p35.data.customerId, invoices: invoices36,
            nominal: p35.data.nominal, excess: p35.data.excess, choice,
            markPaid: (inv) => billingSvc.markAsPaid(inv.id, 'WA Bot Admin',
              'Paid via WhatsApp Command (nominal ' + p35.data.nominal + ')',
              { type: 'whatsapp_admin', name: 'Admin WA Bot',
                expectedCustomerId: p35.data.customerId,
                expectedAmount: inv.amount }) }));
        await reply('✅ ' + settled36.changes + ' tagihan *' + p35.data.customerName +
          '* lunas. Kelebihan ' + rpWa(p35.data.excess) + (choice === 'saldo'
            ? ' tercatat masuk saldo pelanggan.'
            : ' kembalian tunai tercatat; berikan ke pembayar.'), { raw: true });
      } catch (e) {
        await reply('❌ Pembayaran tidak dicatat: ' + e.message +
          ' Kelebihan tidak dicatat terpisah. Ulangi perintah bayar.', { raw: true });
      }
      return true;
    }
  }
// Deteksi Perintah Administratif Bahasa Alami (misal: "tolong dong lunasin pelanggan sobirin karena sudah bayar?")
  const naturalAdminCmd = detectAdminNaturalCommand(text);
  // Perintah eksplisit format baku (terutama `lunas ID`) tetap
  // langsung lewat parseCommand di bawah. Bahasa alami + pertanyaan
  // wajib ringkasan target/nominal/periode + konfirmasi "ya" dulu,
  // tidak pernah eksekusi langsung (audit16).
  if (naturalAdminCmd && !isExplicitWaAdminCommand(text)) {
    logger.info(`[WA Natural Admin Command] action=${naturalAdminCmd.action}, isAdmin=${isAdmin}, question=${Boolean(naturalAdminCmd.isQuestion)}`);
    if (!isAdmin) {
      logger.warn(`[WA Admin Command Rejected] Nomor bukan admin (${maskLogId(phone)}) mencoba perintah administratif.`);
      await reply('❌ *Akses Ditolak*\n\nMaaf, perintah administratif (melunasi tagihan, isolir, atau buka isolir) hanya dapat dieksekusi oleh nomor Admin resmi yang terdaftar.');
      return true;
    }
    const resolvedNatural = resolveWaNaturalCommand(naturalAdminCmd);
    if (resolvedNatural.error) {
      await reply(resolvedNatural.error);
      return true;
    }
    waSetPending(phone, 'natural_' + naturalAdminCmd.action,
      resolvedNatural.data, { role: senderRole, isAdmin, isTech });
    await reply(
      (naturalAdminCmd.isQuestion
        ? 'Pertanyaan itu belum saya eksekusi. Bila maksudnya aksi berikut, konfirmasi dulu:\n\n'
        : '') +
      resolvedNatural.summary +
      '\n\nBalas *ya* untuk menjalankan, *batal* untuk batal. (berlaku 2 menit)');
    return true;
  }
  const parsed = parseCommand(text, isAdmin, senderRole);
        logger.info(`[WA] Parsed command: ${parsed ? parsed.cmd : 'null'}`);
        if (!parsed) return false;
        // Audit34 F2: dedupe perintah uang diklaim SESUDAH rate-limit
        // lolos (di bawah), agar pesan kena rate-limit tidak terbakar.
        const waMoneyCmds34 = ['lunas','topupagent','vcr','agent_voucher','bayaradmin','agent_bayar','generate'];
        // Rate Limiting Check
        /* phone already defined */
        if (phone) {
          // Cek command cooldown (2 detik)
          const cooldownCheck = checkCommandCooldown(phone);
          if (!cooldownCheck.allowed) {
            if (shouldWarnRateLimit(phone)) await reply(`⏳ Mohon tunggu *${cooldownCheck.waitTime} detik* sebelum mengirim perintah lagi.`);
            logger.warn(`[WhatsApp Bot] Rate limit cooldown untuk ${maskLogId(phone)}`);
            return true;
          }

          // Cek rate limit per menit (10 perintah)
          const rateLimitCheck = checkRateLimit(phone);
          if (!rateLimitCheck.allowed) {
            if (shouldWarnRateLimit(phone)) await reply(`⚠️ Anda telah mencapai batas perintah. Tunggu *${rateLimitCheck.waitTime} detik* sebelum mencoba lagi.`);
            logger.warn(`[WhatsApp Bot] Rate limit terlampaui untuk ${maskLogId(phone)}`);
            return true;
          }

          // Log rate limit info
          if (rateLimitCheck.remaining <= 3) {
            logger.info(`[WhatsApp Bot] Rate limit warning untuk ${maskLogId(phone)}: sisa ${rateLimitCheck.remaining}`);
          }
        }

        if (waMoneyCmds34.includes(parsed.cmd)) {
          try { require('./moneyAudit34Service').assertNotMaintenance(db, 'perintah uang WA'); }
          catch (maintErr) { await reply('⚠️ ' + maintErr.message); return true; }
          const messageId = String(msgKey?.id || '').trim();
          let claim34;
          try {
            claim34 = require('./moneyAudit34Service').claimWaMoneyCommand(db, {
              phone, chatId: phone, messageId, command: parsed.cmd, rateLimitPassed: true });
          } catch (dedupeErr) {
            try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
              kind: 'wa_money_dedupe_failed', entityType: parsed.cmd, entityId: phone,
              reason: 'Dedupe perintah uang WA gagal; perintah ditahan agar tidak dobel.',
              dedupeKey: 'wa-money-dedupe-failed:' + messageId }); } catch (_) {}
            await reply('⚠️ Perintah uang ditahan: pengaman anti-dobel belum terbaca. Tidak dijalankan agar tidak dobel; hubungi admin.');
            return true;
          }
          if (!claim34.claimed) {
            await reply(claim34.message || 'Pesan perintah ini sudah pernah diproses; tidak dijalankan ulang agar tidak dobel.');
            return true;
          }
        }

        if (await handleExtendedWaCommand({ parsed, phone, reply, isAdmin, isTech, msgKey, currentLidStore, currentSockInstance })) return true;
        if (parsed.cmd === 'greeting') {
          const { companyHeader } = waBrand();
          const customerContext = await getCustomerBillingSummary(msgKey, currentLidStore, phone);
          const greetingName = customerContext?.customerName || senderName || '';
          const nameStr = greetingName ? ` *${greetingName}*` : '';

          const isP = /^p+\.?$/i.test(parsed.raw);
          const isSalam = /assalamu/i.test(parsed.raw) || /aslm/i.test(parsed.raw) || /samlikum/i.test(parsed.raw);

          const sapaanWaktu = ticketGreeting.sapaanPelanggan(greetingName || '');
          let salamHeader = '';
          if (isSalam) {
            salamHeader = `وَعَلَيْكُمُ السَّلاَمُ وَرَحْمَةُ اللهِ وَبَرَكَاتُهُ\n\n${sapaanWaktu}\n\nSelamat datang di layanan pelanggan *${companyHeader}*.`;
          } else if (isP) {
            salamHeader = `${sapaanWaktu}\n\nAda yang bisa kami bantu seputar layanan internet *${companyHeader}*?`;
          } else {
            salamHeader = `${sapaanWaktu}\n\nSelamat datang di layanan pelanggan *${companyHeader}*.`;
          }

          const replyMsg = `${salamHeader}\n\n` +
            `Ada yang bisa kami bantu seputar layanan internet Anda hari ini?\n\n` +
            `💡 *Panduan Perintah:*\n` +
            `• *Cek Tagihan:* Ketik \`cektagihan\` atau \`billing\`\n` +
            `• *Info Modem:* Ketik \`info\`\n` +
            `• *Ubah WiFi:* Ketik \`ganti ssid\` atau \`ganti sandi\`\n` +
            `• *Menu Lengkap:* Ketik \`menu\`\n` +
            `• *Bantuan CS:* Silakan sampaikan pesan/kendala Anda, admin kami akan segera merespons.`;

          await reply(replyMsg);
          return true;
        }

        if (parsed.cmd === 'ai_ask') {
          const aiMode = getSetting('whatsapp_ai_enabled', 'admin_only');
          // Audit43 integrasi: token boolean legacy sama definisi
          // settings ('tidak' mati, 'ya'/'aktif' hidup untuk semua).
          const aiBool43 = require('../utils/moneyStatus.js')
            .parseMoneyBoolean(aiMode);
          const isAiCompletelyOff = aiBool43 === false;
          const isCustomerAiAllowed = !isAiCompletelyOff &&
            (aiBool43 === true ||
             String(aiMode || '').trim().toLowerCase() === 'all');

          if (isAiCompletelyOff) {
            if (isAdmin) {
              await reply('ℹ️ Fitur Asisten AI WhatsApp sedang dinonaktifkan di pengaturan.');
            }
            return false;
          }

          if (!isAdmin && !isTech && !isCustomerAiAllowed) {
            logger.info('[WA AI] AI ask diabaikan untuk non-admin/non-teknisi.');
            return false;
          }

          const q = parsed.rest;
          if (!q) {
            await reply('💡 Silakan tulis pertanyaan setelah kata kunci *tanya* atau *ai*.\n\nContoh:\n• *tanya status server*\n• *ai berapa pelanggan yang belum bayar?*');
            return true;
          }
          try {
            let customerContext = null;
            if (!isAdmin && !isTech) {
              customerContext = await getCustomerBillingSummary(msgKey, currentLidStore, phone);
            }

            const aiReply = await telegramAi.askAi({
              question: q,
              senderName: senderName || (isAdmin ? 'Admin' : isTech ? 'Teknisi' : 'Pelanggan'),
              customerContext: customerContext,
              isAdmin: Boolean(isAdmin),
              extraContext: { reply: (m) => reply(m, { raw: true }), sock: currentSockInstance, lidStore: currentLidStore, phone, role: senderRole, contextSource: isAdmin ? 'whatsapp_admin' : isTech ? 'whatsapp_teknisi' : 'whatsapp_customer' }
            });
            await reply(aiReply, { raw: true });
          } catch (err) {
            logger.error('[WA AI] Error: ' + err.message);
            await reply('❌ Maaf, sedang terjadi kendala memproses jawaban AI.');
          }
          return true;
        }

        if (parsed.cmd === 'confirm_delete_customer' && parsed.admin) {
          if (!isAdmin) {
            await reply('❌ Perintah ini khusus nomor admin.');
            return true;
          }
          const custId = parsed.customerId;
          const cust = customerSvc.getCustomerById(custId);
          if (!cust) {
            await reply(`❌ Pelanggan dengan ID #${custId} tidak ditemukan.`);
            return true;
          }
          try {
            // Audit43 #3 + integrasi: sama web/APK/Telegram =
            // nonaktifkan, bukan hapus baris; pagar maintenance +
            // audit trail atomik. Hasil dibaca ulang sebelum
            // dinyatakan.
            require('./moneyAudit34Service.js')
              .assertNotMaintenance(db, 'nonaktifkan pelanggan');
            const apply43wa = () => {
              const out43wa = customerSvc.deactivateCustomer(custId);
              const ok43wa = require('./auditTrailService.js')
                .logAuditTrail({
                  action: 'PERSON_DEACTIVATE', entity_type: 'customer',
                  entity_id: String(custId), actor_type: 'admin',
                  actor_id: maskLogId(phone || ''),
                  actor_name: senderName || 'Admin WhatsApp',
                  details: { name: out43wa.row?.name || '',
                    status: out43wa.row?.status || null,
                    alreadyInactive: Boolean(out43wa.alreadyInactive),
                    historyPreserved: true, table: 'customers',
                    via: 'whatsapp' } });
              if (ok43wa === false)
                throw new Error('Audit nonaktifkan pelanggan gagal dicatat; perubahan dibatalkan.');
            };
            if (typeof db.transaction === 'function') db.transaction(apply43wa)();
            else apply43wa();
            const fresh43 = customerSvc.getCustomerById(custId);
            if (!fresh43 || String(fresh43.status || '').trim().toLowerCase() !== 'inactive')
              throw new Error('Status pelanggan belum terbaca nonaktif; periksa ulang sebelum mengulang.');
            await reply(`⏸️ *PELANGGAN DINONAKTIFKAN*\n\nPelanggan *${cust.name}* (ID: #${custId}) kini nonaktif. Saldo, tagihan, dan riwayat tetap utuh dan dapat diaktifkan lagi.`);
          } catch (err) {
            logger.error(`[WA Bot] Gagal menonaktifkan pelanggan #${custId}: ${err.message}`);
            await reply(`❌ Gagal menonaktifkan pelanggan #${custId}: ${err.message}`);
          }
          return true;
        }

        if (parsed.cmd === 'menu') {
          let body = getMenuText();
          if (isAdmin || isTech) body += '\n\n_Anda staf — ketik `admin` untuk menu operasional._';
          /* phone already defined */
          const agent = phone ? agentSvc.getAgentByPhone(phone) : null;
          if (agent) {
            body +=
              `\n\n📱 *MENU AGENT (@${agent.username || agent.name})*\n` +
              '💳 `saldo` — Cek sisa saldo & komisi agent\n' +
              '💰 `bayar <nama/nohp/id>` — Bayar tagihan pelanggan (potong saldo)\n' +
              '🎟️ `vcr` / `vcr <paket>` — Buat voucher hotspot (potong saldo)\n' +
              '🎟️ Voucher dan pembayaran tagihan tersedia dari menu Agent.';
          }
          await reply(body);
          return true;
        }

        if (parsed.cmd === 'adminmenu') {
          if (!isAdmin && !isTech) {
            await reply('❌ Perintah ini khusus nomor admin (pengaturan whatsapp_admin_numbers).');
            return true;
          }
          await reply(getAdminMenuText());
          return true;
        }

        if (parsed.cmd === 'listonu' && parsed.admin) {
          if (!isAdmin && !isTech) {
            await reply('❌ Akses ditolak. Perintah ini khusus admin.');
            return true;
          }
          let res = await customerDevice.listDevicesWithTags(300);
          if (!res.ok || !res.devices || res.devices.length === 0) {
            res = await customerDevice.listAllDevices(300);
          }
          if (!res.ok) {
            await reply('❌ ' + (res.message || 'Gagal mengambil daftar.'));
            return true;
          }
          const body = formatListOnu(res.devices || []);
          const chunks = splitWaChunks(body);
          for (const ch of chunks) {
            await reply(ch);
          }
          return true;
        }

        // Admin MikroTik Logic
        if (parsed.admin && parsed.cmd === 'mtactive') {
          try {
            const pppoe = await mikrotikSvc.getPppoeActive();
            const hotspot = await mikrotikSvc.getHotspotActive();
            await reply(formatActiveMikrotik(pppoe, hotspot));
          } catch (e) {
            await reply('❌ Gagal mengambil data aktif: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'kickuser') {
          try {
            const [user] = parsed.args;
            const pk = await mikrotikSvc.kickPppoeUser(user);
            const hk = await mikrotikSvc.kickHotspotUser(user);
            if (pk || hk) await reply(`✅ Session user *${user}* berhasil diputus.`);
            else await reply(`❌ User *${user}* tidak ditemukan di session aktif.`);
          } catch (e) {
            await reply('❌ Gagal kick user: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'addpppoe') {
          try {
            const [user, pass, profile] = parsed.args;
            await mikrotikSvc.addPppoeSecret({ name: user, password: pass, profile, service: 'pppoe' });
            await reply(`✅ PPPoE Secret *${user}* berhasil ditambahkan.`);
          } catch (e) {
            await reply('❌ Gagal tambah PPPoE: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'editpppoe') {
          try {
            const [user, profile] = parsed.args;
            await mikrotikSvc.setPppoeProfile(user, profile);
            await reply(`✅ Profile PPPoE *${user}* berhasil diubah ke *${profile}* dan session aktif telah diputus.`);
          } catch (e) {
            await reply('❌ Gagal edit PPPoE: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'delpppoe') {
          try {
            const [user] = parsed.args;
            const secrets = await mikrotikSvc.getPppoeSecrets();
            const found = secrets.find(s => s.name === user);
            if (!found) return await reply(`❌ User *${user}* tidak ditemukan.`);
            await mikrotikSvc.deletePppoeSecret(found['.id'] || found.id);
            await mikrotikSvc.kickPppoeUser(user);
            await reply(`✅ PPPoE Secret *${user}* berhasil dihapus dan session aktif diputus.`);
          } catch (e) {
            await reply('❌ Gagal hapus PPPoE: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'addhotspot') {
          return await queueAdminVoucher43(phone, parsed, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.admin && parsed.cmd === 'vcr') {
          return await queueAdminVoucher43(phone, parsed, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.admin && parsed.cmd === 'delhotspot') {
          try {
            const [user] = parsed.args;
            const users = await mikrotikSvc.getHotspotUsers();
            const found = users.find(u => u.name === user);
            if (!found) return await reply(`❌ User Hotspot *${user}* tidak ditemukan.`);
            await mikrotikSvc.deleteHotspotUser(found['.id'] || found.id);
            await mikrotikSvc.kickHotspotUser(user);
            await reply(`✅ Hotspot User *${user}* berhasil dihapus dan session aktif diputus.`);
          } catch (e) {
            await reply('❌ Gagal hapus Hotspot: ' + e.message);
          }
          return true;
        }

        // Admin Billing Logic
        if (parsed.admin && parsed.cmd === 'ringkasan') {
          const stats = billingSvc.getDashboardStats();
          await reply(formatBillingSummary(stats));
          return true;
        }

        if (parsed.admin && parsed.cmd === 'lunas') {
          return await queueAdminLunas42(phone, parsed.targetId, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.admin && parsed.cmd === 'isolir') {
          return await executeAdminIsolir(parsed.targetId, reply);
        }

        if (parsed.admin && parsed.cmd === 'buka') {
          return await executeAdminBuka(parsed.targetId, reply);
        }

        if (parsed.admin && parsed.cmd === 'generate') {
          return await queueAdminGenerate42(phone, parsed.month, parsed.year, reply, { role: senderRole, isAdmin, isTech });
        }


        if (parsed.admin && parsed.cmd === 'topupagent') {
          if (!isAdmin) { await reply('❌ Akses ditolak. Perintah ini khusus admin.'); return true; }
          return await queueAdminTopup42(phone, parsed, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.cmd === 'agent_saldo') {
          try {
            const agent = phone ? agentSvc.getAgentByPhone(phone) : null;
            if (!agent) {
              if (isAdmin) { await reply('Nomor ini admin. Untuk cek saldo agent, daftarkan nomor ini di Menu Agent.'); return true; }
              await reply('❌ Nomor WhatsApp ini belum terdaftar sebagai Agent aktif.');
              return true;
            }

            const fresh = agentSvc.getAgentById(agent.id);
            const balance = Number(fresh?.balance || 0);
            const fee = Number(fresh?.billing_fee || 0);
            const { sep } = waBrand();

            const msg =
              `💳 *SALDO AGENT*\n` +
              `${sep}\n` +
              `👤 *Nama:* ${fresh.name} (@${fresh.username})\n` +
              `💰 *Saldo Utama:* Rp ${balance.toLocaleString('id-ID')}\n` +
              `🏷️ *Komisi Tagihan:* Rp ${fee.toLocaleString('id-ID')}/transaksi\n` +
              `${sep}\n` +
              `💡 _Untuk bayar tagihan pelanggan, ketik:_ \`bayar <nama/nohp/id>\``;

            await reply(msg);
          } catch (e) {
            await reply('❌ Gagal cek saldo: ' + e.message);
          }
          return true;
        }

        if (parsed.cmd === 'menu') {
          let body = getMenuText();
          if (isAdmin || isTech) body += '\n\n_Anda staf — ketik `admin` untuk menu operasional._';
          /* phone already defined */
          const agent = phone ? agentSvc.getAgentByPhone(phone) : null;
          if (agent) {
            body +=
              `\n\n📱 *MENU AGENT (@${agent.username || agent.name})*\n` +
              '💳 `saldo` — Cek sisa saldo & komisi agent\n' +
              '💰 `bayar <nama/nohp/id>` — Bayar tagihan pelanggan (potong saldo)\n' +
              '🎟️ `vcr` / `vcr <paket>` — Buat voucher hotspot (potong saldo)\n' +
              '🎟️ Voucher dan pembayaran tagihan tersedia dari menu Agent.';
          }
          await reply(body);
          return true;
        }

        if (parsed.cmd === 'adminmenu') {
          if (!isAdmin && !isTech) {
            await reply('❌ Perintah ini khusus nomor admin (pengaturan whatsapp_admin_numbers).');
            return true;
          }
          await reply(getAdminMenuText());
          return true;
        }

        if (parsed.cmd === 'listonu' && parsed.admin) {
          if (!isAdmin && !isTech) {
            await reply('❌ Akses ditolak. Perintah ini khusus admin.');
            return true;
          }
          let res = await customerDevice.listDevicesWithTags(300);
          if (!res.ok || !res.devices || res.devices.length === 0) {
            res = await customerDevice.listAllDevices(300);
          }
          if (!res.ok) {
            await reply('❌ ' + (res.message || 'Gagal mengambil daftar.'));
            return true;
          }
          const body = formatListOnu(res.devices || []);
          const chunks = splitWaChunks(body);
          for (const ch of chunks) {
            await reply(ch);
          }
          return true;
        }

        // Admin MikroTik Logic
        if (parsed.admin && parsed.cmd === 'mtactive') {
          try {
            const pppoe = await mikrotikSvc.getPppoeActive();
            const hotspot = await mikrotikSvc.getHotspotActive();
            await reply(formatActiveMikrotik(pppoe, hotspot));
          } catch (e) {
            await reply('❌ Gagal mengambil data aktif: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'kickuser') {
          try {
            const [user] = parsed.args;
            const pk = await mikrotikSvc.kickPppoeUser(user);
            const hk = await mikrotikSvc.kickHotspotUser(user);
            if (pk || hk) await reply(`✅ Session user *${user}* berhasil diputus.`);
            else await reply(`❌ User *${user}* tidak ditemukan di session aktif.`);
          } catch (e) {
            await reply('❌ Gagal kick user: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'addpppoe') {
          try {
            const [user, pass, profile] = parsed.args;
            await mikrotikSvc.addPppoeSecret({ name: user, password: pass, profile, service: 'pppoe' });
            await reply(`✅ PPPoE Secret *${user}* berhasil ditambahkan.`);
          } catch (e) {
            await reply('❌ Gagal tambah PPPoE: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'editpppoe') {
          try {
            const [user, profile] = parsed.args;
            await mikrotikSvc.setPppoeProfile(user, profile);
            await reply(`✅ Profile PPPoE *${user}* berhasil diubah ke *${profile}* dan session aktif telah diputus.`);
          } catch (e) {
            await reply('❌ Gagal edit PPPoE: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'delpppoe') {
          try {
            const [user] = parsed.args;
            const secrets = await mikrotikSvc.getPppoeSecrets();
            const found = secrets.find(s => s.name === user);
            if (!found) return await reply(`❌ User *${user}* tidak ditemukan.`);
            await mikrotikSvc.deletePppoeSecret(found['.id'] || found.id);
            await mikrotikSvc.kickPppoeUser(user);
            await reply(`✅ PPPoE Secret *${user}* berhasil dihapus dan session aktif diputus.`);
          } catch (e) {
            await reply('❌ Gagal hapus PPPoE: ' + e.message);
          }
          return true;
        }

        if (parsed.admin && parsed.cmd === 'addhotspot') {
          return await queueAdminVoucher43(phone, parsed, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.admin && parsed.cmd === 'vcr') {
          return await queueAdminVoucher43(phone, parsed, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.admin && parsed.cmd === 'delhotspot') {
          try {
            const [user] = parsed.args;
            const users = await mikrotikSvc.getHotspotUsers();
            const found = users.find(u => u.name === user);
            if (!found) return await reply(`❌ User Hotspot *${user}* tidak ditemukan.`);
            await mikrotikSvc.deleteHotspotUser(found['.id'] || found.id);
            await mikrotikSvc.kickHotspotUser(user);
            await reply(`✅ Hotspot User *${user}* berhasil dihapus dan session aktif diputus.`);
          } catch (e) {
            await reply('❌ Gagal hapus Hotspot: ' + e.message);
          }
          return true;
        }

        // Admin Billing Logic
        if (parsed.admin && parsed.cmd === 'ringkasan') {
          const stats = billingSvc.getDashboardStats();
          await reply(formatBillingSummary(stats));
          return true;
        }

        if (parsed.admin && parsed.cmd === 'lunas') {
          return await queueAdminLunas42(phone, parsed.targetId, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.admin && parsed.cmd === 'isolir') {
          return await executeAdminIsolir(parsed.targetId, reply);
        }

        if (parsed.admin && parsed.cmd === 'buka') {
          return await executeAdminBuka(parsed.targetId, reply);
        }

        if (parsed.admin && parsed.cmd === 'generate') {
          return await queueAdminGenerate42(phone, parsed.month, parsed.year, reply, { role: senderRole, isAdmin, isTech });
        }


        if (parsed.admin && parsed.cmd === 'topupagent') {
          if (!isAdmin) { await reply('❌ Akses ditolak. Perintah ini khusus admin.'); return true; }
          return await queueAdminTopup42(phone, parsed, reply, { role: senderRole, isAdmin, isTech });
        }

        if (parsed.cmd === 'agent_saldo') {
          try {
            const agent = phone ? agentSvc.getAgentByPhone(phone) : null;
            if (!agent) {
              if (isAdmin) { await reply('Nomor ini admin. Untuk cek saldo agent, daftarkan nomor ini di Menu Agent.'); return true; }
              await reply('❌ Nomor WhatsApp ini belum terdaftar sebagai Agent aktif.');
              return true;
            }

            const fresh = agentSvc.getAgentById(agent.id);
            const balance = Number(fresh?.balance || 0);
            const fee = Number(fresh?.billing_fee || 0);
            const { sep } = waBrand();

            const msg =
              `💳 *SALDO AGENT*\n` +
              `${sep}\n` +
              `👤 Agent: *${fresh.name}* (@${fresh.username})\n` +
              `📞 No HP: *${fresh.phone || '-'}*\n` +
              `💰 *Sisa Saldo: Rp ${balance.toLocaleString('id-ID')}*\n` +
              `🎁 Komisi Tagihan: *Rp ${fee.toLocaleString('id-ID')} / transaksi*\n` +
              `${sep}\n` +
              `📋 *Perintah Transaksi:*\n` +
              `• \`bayar <nama/nohp/id>\` — Bayar tagihan pelanggan\n` +
              `• \`vcr\` — Lihat daftar paket voucher hotspot\n` +
              `• \`vcr <paket>\` — Buat voucher hotspot\n` +

            await reply(msg);
          } catch (e) {
            await reply('❌ Gagal cek saldo agent: ' + e.message);
          }
          return true;
        }

        if (parsed.cmd === 'agent_bayar') {
          try {
            const agent = phone ? agentSvc.getAgentByPhone(phone) : null;
            if (!agent) {
              await reply('❌ Fitur pembayaran tagihan via saldo hanya untuk nomor WhatsApp yang terdaftar sebagai Agent.');
              return true;
            }

            const keyRaw = String(parsed.target || '').trim();
            if (!keyRaw) {
              await reply(
                '❌ *Format Perintah:*\n' +
                '`bayar <nama/nohp/pppoe/id_pelanggan/id_tagihan>`\n\n' +
                '💡 *Contoh:*\n' +
                '• `bayar Budi`\n' +
                '• `bayar 081234567890`\n' +
                '• `bayar 105`'
              );
              return true;
            }

            const isNumeric = /^\d+$/.test(keyRaw);
            let targetInv = null;
            // Audit34 T6: angka ambigu invoice vs pelanggan ditolak.
            if (isNumeric || /^(inv|invoice|pelanggan|customer|cust)[-\s#]?\d+$/i.test(keyRaw)) {
              const resolved34 = require('./moneyAudit34Service').resolveSellerPayTarget(db, keyRaw);
              if (!resolved34.ok) { await reply('⚠️ ' + resolved34.message); return true; }
              if (resolved34.kind === 'invoice') targetInv = billingSvc.getInvoiceById(resolved34.invoice.id);
            }
            if (isNumeric && !targetInv) {
              targetInv = billingSvc.getInvoiceById(Number(keyRaw));
            }

            // 2. Jika bukan ID invoice atau tidak ketemu, cari pelanggan
            if (!targetInv) {
              let cust =
                (isNumeric ? customerSvc.getCustomerById(Number(keyRaw)) : null) ||
                customerSvc.findCustomerByAny(keyRaw);

              if (!cust) {
                const candidates = customerSvc.getAllCustomers(keyRaw) || [];
                const unique = Array.from(new Map(candidates.map(c => [c.id, c])).values());
                if (unique.length === 1) {
                  cust = customerSvc.getCustomerById(unique[0].id);
                } else if (unique.length > 1) {
                  const top = unique.slice(0, 5).map(c =>
                    `- ID:${c.id} • ${c.name || '-'} • ${c.phone || '-'} • PPPoE:${c.pppoe_username || '-'}`
                  ).join('\n');
                  await reply(`⚠️ Ditemukan ${unique.length} pelanggan bernama serupa:\n\n${top}\n\nKetik lebih spesifik: \`bayar IDPELANGGAN\` atau \`bayar NOHP\``);
                  return true;
                }
              }

              if (cust) {
                const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(cust.id);
                if (unpaid && unpaid.length > 0) {
                  targetInv = unpaid[0];
                } else {
                  await reply(`✅ Pelanggan *${cust.name}* (ID: ${cust.id}) tidak memiliki tagihan menunggak.`);
                  return true;
                }
              }
            }

            if (!targetInv) {
              await reply(`❌ Data tagihan atau pelanggan "*${keyRaw}*" tidak ditemukan.`);
              return true;
            }

            if (moneyPolicy.isPaidInvoiceStatus(targetInv.status)) {
              await reply(`✅ Invoice *#${targetInv.id}* sudah berstatus LUNAS sebelumnya.`);
              return true;
            }

            // Hitung pemotongan saldo: tagihan dikurangi komisi
            const fee = Math.max(0, Number(agent.billing_fee || 0) || 0);
            const invoiceAmount = Number(targetInv.amount || 0);
            const cost = Math.max(0, invoiceAmount - fee);

            const freshAgent = agentSvc.getAgentById(agent.id);
            const currentBalance = Number(freshAgent?.balance || 0);

            if (currentBalance < cost) {
              await reply(
                `❌ *SALDO AGENT TIDAK MENCUKUPI*\n\n` +
                `🧾 Tagihan: Rp ${invoiceAmount.toLocaleString('id-ID')}\n` +
                `🎁 Komisi Agent: Rp ${fee.toLocaleString('id-ID')}\n` +
                `💰 Potong Saldo: *Rp ${cost.toLocaleString('id-ID')}*\n` +
                `💳 Sisa Saldo Anda: *Rp ${currentBalance.toLocaleString('id-ID')}*\n\n` +
                `Silakan hubungi Admin untuk top up saldo agent.`
              );
              return true;
            }

            const result = await agentSvc.payInvoiceAsAgent(agent.id, targetInv.id, 'Via WhatsApp Bot');
            const customer = customerSvc.getCustomerById(targetInv.customer_id);
            const customerName = String(targetInv.customer_name || customer?.name || '-');
            const remainingBalance = Number(result?.agent?.balance ?? result?.tx?.after ?? (currentBalance - cost));

            const { sep } = waBrand();
            const periodStr = formatIndonesianPeriod(targetInv.period_month, targetInv.period_year);
            const receiptMsg =
              `✅ *PEMBAYARAN TAGIHAN BERHASIL*\n` +
              `${sep}\n` +
              `👤 Pelanggan: *${customerName}* (ID: ${targetInv.customer_id})\n` +
              `🧾 No. Invoice: *#${targetInv.id}*\n` +
              `📦 Paket: *${targetInv.package_name || customer?.package_name || '-'}*\n` +
              `📅 Periode: *${periodStr}*\n` +
              `💵 Total Tagihan: Rp ${invoiceAmount.toLocaleString('id-ID')}\n` +
              `🎁 Komisi Agent: Rp ${fee.toLocaleString('id-ID')}\n` +
              `${sep}\n` +
              `💰 *Potong Saldo:* Rp ${cost.toLocaleString('id-ID')}\n` +
              `💳 *SISA SALDO AGENT: Rp ${remainingBalance.toLocaleString('id-ID')}*\n` +
              `${sep}\n` +
              `Terima kasih telah bertransaksi.`;

            await reply(receiptMsg);

            // Notifikasi ke pelanggan jika ada nomor kontak
            const notifyTag = customer?.genieacs_tag || customer?.pppoe_username || customer?.phone || targetInv.customer_phone || '';
            if (notifyTag) {
              const formatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 });
              const tz = getSetting('timezone', 'Asia/Jakarta');
              let tzSuffix = 'WIB';
              if (/Makassar|Ujung_Pandang|Bali|Pontianak|Banjarmasin|Manado|Mataram|Kupang/i.test(tz)) tzSuffix = 'WITA';
              else if (/Jayapura|Ambon|Papua|Maluku/i.test(tz)) tzSuffix = 'WIT';
              const nowTimeStr = `${formatDateLocal(new Date())} ${tzSuffix}`;

              const remainingUnpaid = (billingSvc.getUnpaidInvoicesByCustomerId(targetInv.customer_id) || [])
                .filter(inv => Number(inv.id) !== Number(targetInv.id));
              const remainingSummary = formatUnpaidInvoicesSummary(remainingUnpaid);

              let tunggakanBlock = '';
              if (remainingSummary.count > 0) {
                tunggakanBlock = `⚠️ *SISA TUNGGAKAN LAIN:*\n` +
                  `Masih terdapat *${remainingSummary.count} tagihan* yang belum dibayar:\n` +
                  `${remainingSummary.breakdownText}\n` +
                  `💰 *Total Sisa Tunggakan:* *Rp ${remainingSummary.totalAmountStr}*\n` +
                  `_Mohon segera diselesaikan agar layanan tidak terisolir._\n\n`;
              }

              notifyCustomer(
                currentSockInstance,
                currentLidStore,
                notifyTag,
                waWrap(
                  '✅ *PEMBAYARAN BERHASIL*',
                  `Tagihan internet Anda telah *LUNAS* dibayarkan via Agen *${agent.name}*.\n\n` +
                  `🧾 *No. Invoice:* #${targetInv.id}\n` +
                  `👤 *Nama:* ${customerName}\n` +
                  `🆔 *ID Pelanggan:* #${customer?.id || targetInv.customer_id || '-'}\n` +
                  `📦 *Paket:* ${targetInv.package_name || customer?.package_name || '-'}\n` +
                  `📅 *Periode:* ${periodStr}\n` +
                  `💰 *Total Bayar:* ${formatter.format(invoiceAmount)}\n` +
                  `💳 *Metode:* Agen / Kasir (${agent.name})\n` +
                  `🕒 *Waktu:* ${nowTimeStr}\n` +
                  `📌 *Status:* *LUNAS* ✅\n\n` +
                  tunggakanBlock +
                  `🟢 Layanan internet Anda aktif.\n\n` +
                  `Terima kasih.`
                ),
                { category: 'payment', recipientRole: 'customer',
                  dedupeKey: 'payment:invoice:' + targetInv.id }
              ).catch(() => {});
            }
          } catch (e) {
            logger.error('[WA agent_bayar] Gagal bayar tagihan: ' + e.message);
            await reply('❌ Gagal memproses pembayaran tagihan: ' + e.message);
          }
          return true;
        }

        if (parsed.cmd === 'agent_voucher') {
          try {
            const agent = phone ? agentSvc.getAgentByPhone(phone) : null;
            if (!agent) {
              await reply('❌ Fitur pembuatan voucher hotspot via saldo hanya untuk nomor WhatsApp yang terdaftar sebagai Agent.');
              return true;
            }

            const pkgKeyRaw = String(parsed.pkgKey || '').trim();
            const prices = agentSvc.getAgentPrices(agent.id) || [];

            if (!prices || prices.length === 0) {
              await reply('⚠️ Belum ada paket voucher hotspot yang aktif untuk akun Agent Anda. Silakan hubungi Admin.');
              return true;
            }

            const freshAgent = agentSvc.getAgentById(agent.id);
            const currentBalance = Number(freshAgent?.balance || 0);

            // Jika tanpa argumen, tampilkan daftar paket voucher
            if (!pkgKeyRaw) {
              const { sep } = waBrand();
              let listStr =
                `🎟️ *DAFTAR PAKET VOUCHER HOTSPOT*\n` +
                `${sep}\n` +
                `💳 *Sisa Saldo Anda: Rp ${currentBalance.toLocaleString('id-ID')}*\n\n` +
                `Pilih paket di bawah ini:\n`;

              prices.forEach((p, idx) => {
                const buyPrice = Number(p.buy_price || 0);
                const sellPrice = Number(p.sell_price || 0);
                const profit = Math.max(0, sellPrice - buyPrice);
                listStr +=
                  `\n*${idx + 1}. ${p.profile_name}* (ID: \`${p.id}\`)` +
                  `\n   ⏳ Masa Aktif: ${p.validity || '24 Jam'}` +
                  `\n   💰 Potong Saldo: Rp ${buyPrice.toLocaleString('id-ID')}` +
                  `\n   🏷️ Harga Jual: Rp ${sellPrice.toLocaleString('id-ID')} (Untung: Rp ${profit.toLocaleString('id-ID')})` +
                  `\n   👉 Ketik: \`vcr ${p.id}\` atau \`vcr ${p.profile_name}\`\n`;
              });

              listStr += `\n${sep}\n💡 _Ketik \`vcr <ID/NamaPaket>\` untuk langsung membuat voucher._`;
              await reply(listStr);
              return true;
            }

            // Cari paket berdasarkan ID atau substring nama profile
            const isNumeric = /^\d+$/.test(pkgKeyRaw);
            let matchedPrice = null;
            if (isNumeric) {
              matchedPrice = prices.find(p => Number(p.id) === Number(pkgKeyRaw));
            }
            if (!matchedPrice) {
              const pkgLc = pkgKeyRaw.toLowerCase();
              matchedPrice = prices.find(p => String(p.profile_name || '').toLowerCase() === pkgLc) ||
                             prices.find(p => String(p.profile_name || '').toLowerCase().includes(pkgLc));
            }

            if (!matchedPrice) {
              await reply(`❌ Paket voucher "*${pkgKeyRaw}*" tidak ditemukan.\n\nKetik \`vcr\` untuk melihat daftar paket yang tersedia.`);
              return true;
            }

            const buyPrice = Number(matchedPrice.buy_price || 0);
            const sellPrice = Number(matchedPrice.sell_price || 0);

            if (currentBalance < buyPrice) {
              await reply(
                `❌ *SALDO AGENT TIDAK MENCUKUPI*\n\n` +
                `🎟️ Paket: *${matchedPrice.profile_name}*\n` +
                `💰 Potong Saldo: *Rp ${buyPrice.toLocaleString('id-ID')}*\n` +
                `💳 Sisa Saldo Anda: *Rp ${currentBalance.toLocaleString('id-ID')}*\n\n` +
                `Silakan hubungi Admin untuk top up saldo agent.`
              );
              return true;
            }

            const result = await agentSvc.sellVoucherAsAgent(agent.id, matchedPrice.id);
            const voucher = result.voucher;
            const remainingBalance = Number(result?.agent?.balance ?? result?.tx?.after ?? (currentBalance - buyPrice));
            const { sep } = waBrand();

            const voucherMsg =
              `🎟️ *VOUCHER HOTSPOT BERHASIL DIBUAT*\n` +
              `${sep}\n` +
              `👤 *Username:* \`${voucher.code}\`\n` +
              `🔑 *Password:* \`${voucher.password}\`\n` +
              `🏷️ *Paket:* ${matchedPrice.profile_name}\n` +
              `⏳ *Masa Aktif:* ${result.receipt?.validity || matchedPrice.validity || '24 Jam'}\n` +
              `💵 *Harga Jual:* Rp ${sellPrice.toLocaleString('id-ID')}\n` +
              `${sep}\n` +
              `💰 *Potong Saldo:* Rp ${buyPrice.toLocaleString('id-ID')}\n` +
              `💳 *SISA SALDO AGENT: Rp ${remainingBalance.toLocaleString('id-ID')}*\n` +
              `${sep}\n` +
              `_Voucher siap digunakan pelanggan._`;

            await reply(voucherMsg);
          } catch (e) {
            logger.error('[WA agent_voucher] Gagal buat voucher: ' + e.message);
            await reply('❌ Gagal membuat voucher: ' + e.message);
          }
          return true;
        }

        if (parsed.cmd === 'daftar') {
          if (!parsed.rest) {
            await reply('❌ Format salah. Gunakan:\n\n\`daftar 081234567890\`\n\n(gunakan tag/nomor yang sama dengan di GenieACS)');
            return true;
          }
          const dev = await customerDevice.resolveDeviceToken(parsed.rest);
          if (!dev) {
            await reply('❌ Tag/nomor tidak ditemukan di GenieACS. Periksa penulisan atau hubungi admin.');
            return true;
          }
          const nk = normalizeKey(msgKey);
          const tagKey = String(parsed.rest || '').trim();
          if (currentLidStore) {
            currentLidStore.set((msgKey.remoteJid || phone), tagKey);
            if (nk.senderLid) currentLidStore.set(nk.senderLid, tagKey);
            if (nk.senderPn) currentLidStore.set(nk.senderPn, tagKey);
          }
          await reply(`✅ Berhasil! Nomor WA ini diikat ke tag:\n\n📍 *${tagKey}*\n\nSilakan gunakan perintah lain.`);
          return true;
        }

        const ctx = await resolveCustomerContext(msgKey, currentLidStore);
        if (!ctx) {
          await reply(
            '❌ Nomor/tag Anda belum dikenali (sering terjadi jika WA memakai @lid).\n\n' +
            'Kirim sekali:\n\`daftar NOMORATAUTAG\`\n(sama persis dengan tag di GenieACS), lalu ulangi perintah.'
          );
          return true;
        }

        if (parsed.cmd === 'cektagihan') {
          const invoices = billingSvc.getInvoicesByAny(ctx.billingKey);
          await reply(formatCustomerInvoices(invoices, ctx.billingKey));
          return true;
        }

        if (parsed.cmd === 'info') {
          const candidates = ctx.deviceCandidates || [ctx.deviceKey];
          let data = null;
          for (const cand of candidates) {
            data = await customerDevice.getCustomerDeviceData(cand);
            if (data && data.status !== 'Tidak ditemukan') break;
          }
          await reply(formatInfo(data));
          return true;
        }

        if (parsed.cmd === 'cekterhubung') {
          const candidates = ctx.deviceCandidates || [ctx.deviceKey];
          let data = null;
          for (const cand of candidates) {
            data = await customerDevice.getCustomerDeviceData(cand);
            if (data && data.status !== 'Tidak ditemukan') break;
          }
          await reply(formatCekTerhubung(data));
          return true;
        }

        if (parsed.cmd === 'gantissid') {
          if (!parsed.rest) {
            await reply('❌ Format salah. Gunakan:\n\n\`gantissid NamaWiFiBaru\` atau \`ganti ssid NamaWiFiBaru\`');
            return true;
          }
          const newSsid = customerDevice.normalizeWifiSsid(parsed.rest);
          const candidates = ctx.deviceCandidates || [ctx.deviceKey];
          let result = null;
          let usedToken = ctx.deviceKey;
          for (const cand of candidates) {
            result = await customerDevice.updateSSID(cand, newSsid);
            if (result && (result.ok || result.partial)) { usedToken = cand; break; }
          }
          if (result && (result.ok || result.partial)) {
            await reply(result.ok
              ? `✅ SSID berhasil diubah menjadi:\n\n📶 *${newSsid}*${result.ssid5g ? `\n📶 5GHz: *${result.ssid5g}*` : ''}`
              : `⚠️ ${result.message}\n\n📶 *${newSsid}*`);
            // Kirim notifikasi konfirmasi ke pelanggan via WA
            try {
              const cust = customerSvc.findCustomerByAny(ctx.billingKey || usedToken);
              if (cust && cust.phone) {
                const now = getNowLocal();
                const notifMsg =
                  `📶 *PERUBAHAN SSID WIFI*\n\n` +
                  `👤 *Pelanggan:* ${cust.name}\n` +
                  `🕒 *Waktu:* ${now}\n\n` +
                  `SSID WiFi Anda sudah diperbarui menjadi:\n` +
                  `📡 *${newSsid}*\n\n` +
                  `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
                  (result.ssid5g ? `Nama WiFi 5GHz: *${result.ssid5g}*\n` : '') +
                  `⚠️ Jangan bagikan info ini ke orang lain.` +
                  customerDevice.wifiPartialNote(result);
                await notifyCustomer(currentSockInstance, currentLidStore, usedToken, notifMsg, { category: 'notification', recipientRole: 'customer', dedupeKey: customerDevice.wifiChangeDedupeKey('ssid', cust.id, newSsid, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
              }
            } catch (e) { /* ignore notification errors */ }
          } else {
            await reply(`❌ Gagal mengubah SSID. ${(result && result.message) || 'Pastikan modem aktif atau hubungi admin.'}`);
          }
          return true;
        }

        if (parsed.cmd === 'gantisandi') {
          const newPass = customerDevice.normalizeWifiPassword(parsed.rest);
          if (!newPass || newPass.length < 8 || newPass.length > 63) {
            await reply('❌ Format salah. Gunakan:\n\n\`gantisandi sandibarumin8huruf\` atau \`ganti password sandibarumin8huruf\`\n\nSandi minimal 8 karakter.');
            return true;
          }
          const candidates = ctx.deviceCandidates || [ctx.deviceKey];
          let result = null;
          let usedToken = ctx.deviceKey;
          for (const cand of candidates) {
            result = await customerDevice.updatePassword(cand, newPass);
            if (result && (result.ok || result.partial)) { usedToken = cand; break; }
          }
          if (result && (result.ok || result.partial)) {
            await reply(result.ok ? '✅ Password WiFi berhasil diubah.' : `⚠️ ${result.message}`);
            // Kirim notifikasi konfirmasi ke pelanggan via WA
            try {
              const cust = customerSvc.findCustomerByAny(ctx.billingKey || usedToken);
              if (cust && cust.phone) {
                const now = getNowLocal();
                const notifMsg =
                  `🔑 *PERUBAHAN PASSWORD WIFI*\n\n` +
                  `👤 *Pelanggan:* ${cust.name}\n` +
                  `🕒 *Waktu:* ${now}\n\n` +
                  `Password WiFi Anda sudah diperbarui menjadi:\n` +
                  `🔐 *${newPass}*\n\n` +
                  `Silakan gunakan password baru untuk terhubung.\n` +
                  `⚠️ Jangan bagikan password ini ke orang lain.` +
                  customerDevice.wifiPartialNote(result);
                await notifyCustomer(currentSockInstance, currentLidStore, usedToken, notifMsg, { category: 'alert', recipientRole: 'customer', dedupeKey: customerDevice.wifiChangeDedupeKey('password', cust.id, newPass, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
              }
            } catch (e) { /* ignore notification errors */ }
          } else {
            await reply(`❌ Gagal mengubah password. ${(result && result.message) || 'Pastikan modem aktif atau hubungi admin.'}`);
          }
          return true;
        }

        if (parsed.cmd === 'reboot') {
          const candidates = ctx.deviceCandidates || [ctx.deviceKey];
          let r = null;
          for (const cand of candidates) {
            r = await customerDevice.requestReboot(cand);
            if (r && r.ok) break;
          }
          await reply(`🔄 *Reboot ONU*\n\n${r?.message || 'Perintah reboot telah dikirim.'}`);
          return true;
        }

  return true;
}

let cachedWaVersion = null;
let cachedWaVersionAt = 0;
let forceWaVersionRefresh = false;
let consecutiveLoggedOutCount = 0;
let lastLoggedOutAt = 0;
const WA_VERSION_CACHE_TTL_MS = 15 * 60 * 1000;

async function withWaTimeout(promise, ms = 8000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms))
  ]);
}

/**
 * Mengambil versi WhatsApp Web terbaru secara dinamis langsung dari server WA Web,
 * dengan fallback ke Baileys JSON & cache lokal agar selalu mengikuti update WhatsApp.
 */
async function resolveLatestWaVersion(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedWaVersion && (now - cachedWaVersionAt < WA_VERSION_CACHE_TTL_MS)) {
    return cachedWaVersion;
  }

  // 1. Prioritas utama: ambil versi LIVE langsung dari web.whatsapp.com
  try {
    if (typeof fetchLatestWaWebVersion === 'function') {
      const waLive = await withWaTimeout(fetchLatestWaWebVersion({}), 8000);
      if (waLive && Array.isArray(waLive.version) && waLive.version.length === 3) {
        cachedWaVersion = waLive.version;
        cachedWaVersionAt = now;
        logger.info(`[WA Version] Menggunakan versi live WhatsApp Web: ${cachedWaVersion.join('.')}`);
        return cachedWaVersion;
      }
    }
  } catch (err) {
    logger.warn(`[WA Version] Gagal ambil versi live WA Web: ${err.message}`);
  }

  // 2. Fallback: ambil dari metadata GitHub Baileys
  try {
    const latest = await withWaTimeout(fetchLatestBaileysVersion(), 8000);
    if (latest && Array.isArray(latest.version) && latest.version.length === 3) {
      cachedWaVersion = latest.version;
      cachedWaVersionAt = now;
      logger.info(`[WA Version] Menggunakan versi Baileys terbaru: ${cachedWaVersion.join('.')}`);
      return cachedWaVersion;
    }
  } catch (err) {
    logger.warn(`[WA Version] Gagal ambil versi Baileys: ${err.message}`);
  }

  return cachedWaVersion || [2, 3000, 1043857760];
}

export async function startWhatsAppBot() {
  if (isStarting) {
    logger.info('WhatsApp: startWhatsAppBot sedang berjalan, melewati panggilan duplikat.');
    return;
  }
  isStarting = true;
  const generation = ++waSocketGeneration;
  try {
    if (currentSock) {
      try {
        logger.info('WhatsApp: Menutup koneksi socket lama yang masih aktif sebelum reconnect...');
        currentSock.ev.removeAllListeners();
        currentSock.end();
      } catch (e) {
        logger.error('WhatsApp: Gagal menutup socket lama:', e.message);
      }
      currentSock = null;
    }

    // Folder sesi tidak sah (mis. hasil restore 'database'):
    // jangan tulis/hapus di sana, kembali ke bawaan agar bot
    // tetap jalan dan data aplikasi tidak tersentuh.
    const rawAuthFolder = getSetting('whatsapp_auth_folder', 'auth_info_baileys');
    const authFolder = waAuthFolderOrDefault(projectRoot, rawAuthFolder);
    if (!resolveWaAuthFolder(projectRoot, rawAuthFolder)) {
      logger.warn('[WA] whatsapp_auth_folder tidak sah; memakai folder bawaan auth_info_baileys.');
    }
    const lidMapPath = waLidMapFileOrDefault(projectRoot, getSetting('whatsapp_lid_map_file', 'data/wa-lid-map.json'));
    const lidStore = getDefaultLidStore();

    const { state, saveCreds } = await useMultiFileAuthState(authFolder);
    loadAuthLidReverseMap(authFolder);

    const refreshVer = forceWaVersionRefresh;
    forceWaVersionRefresh = false;
    const version = await resolveLatestWaVersion(refreshVer);

    const sock = makeWASocket({
      version,
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: true,
      generateHighQualityLinkPreview: false,
      msgRetryCounterCache,
      userDevicesCache,
      placeholderResendCache,
      retryRequestDelayMs: 250,
      maxMsgRetryCount: 5,
      keepAliveIntervalMs: 30000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      appStateMacVerification: {
        patch: false,
        snapshot: false
      },
      patchMessageBeforeSending: (message) => {
        const requiresPatch = !!(
          message.buttonsMessage ||
          message.templateMessage ||
          message.listMessage
        );
        if (requiresPatch) {
          message = {
            viewOnceMessage: {
              message: {
                messageContextInfo: {
                  deviceListMetadataVersion: 2,
                  deviceListMetadata: {},
                },
                ...message,
              },
            },
          };
        }
        return message;
      },
      getMessage: async (key) => {
        return await messageStore.get(key);
      },
      logger: pino({ level: 'silent' })
    });

    if (generation !== waSocketGeneration) { try { sock.end(); } catch (_) {} return; }
    currentSock = sock;

    sock.ev.on('creds.update', () => {
      saveCreds();
      loadAuthLidReverseMap(authFolder);
    });

    // Merekam pemetaan nomor HP dari kontak (LID Mapping real-time)
    sock.ev.on('contacts.upsert', (contacts) => {
      for (const contact of contacts) {
        if (contact.id && contact.id.endsWith('@lid') && contact.phoneNumber) {
          let digits = String(contact.phoneNumber).replace(/\D/g, '');
          if (digits.startsWith('0')) digits = '62' + digits.slice(1);
          else if (digits.startsWith('8')) digits = '62' + digits;
          lidStore.set(contact.id, digits);
          authLidReverse.set(contact.id, digits);
          authLidReverse.set(contact.id.split('@')[0], digits);
        }
      }
    });

    sock.ev.on('messaging-history.set', ({ contacts }) => {
      if (contacts) {
        for (const contact of contacts) {
          if (contact.id && contact.id.endsWith('@lid') && contact.phoneNumber) {
            let digits = String(contact.phoneNumber).replace(/\D/g, '');
            if (digits.startsWith('0')) digits = '62' + digits.slice(1);
            else if (digits.startsWith('8')) digits = '62' + digits;
            lidStore.set(contact.id, digits);
            authLidReverse.set(contact.id, digits);
            authLidReverse.set(contact.id.split('@')[0], digits);
          }
        }
      }
    });

    sock.ev.on('connection.update', (update) => {
      if (generation !== waSocketGeneration || sock !== currentSock) return;
      const { connection, lastDisconnect, qr } = update;
      whatsappStatus.lastUpdate = getCurrentDateInTimezone();

      if (qr) {
        whatsappStatus.qr = qr;
        whatsappStatus.connection = 'qr';
        qrShownSinceStart = true;
        notifiedAdminForQr = false;
        logger.info('[WA] QR Code baru dihasilkan.');
        qrcode.generate(qr, { small: true });
        QRCodeNode.toDataURL(qr, { margin: 2, scale: 6 })
          .then((url) => {
            whatsappStatus.qrImage = url;
          })
          .catch(() => {
            whatsappStatus.qrImage = null;
          });
      }

      if (connection) {
        logger.info(`[WA] Connection Update: ${connection}`);
      }

      if (connection === 'close') {
        whatsappStatus.qr = null;
        whatsappStatus.qrImage = null;
        whatsappStatus.user = null;
        // Nomor pengirim terakhir dipertahankan untuk UI; status tetap putus.
        const code = lastDisconnect?.error?.output?.statusCode;
        const errorMsg = lastDisconnect?.error?.message || '';

        // Jika ditolak karena versi WA Web usang / connection failure (405) atau 428, paksa refresh versi WA Web terbaru
        if (code === 405 || code === 428) {
          forceWaVersionRefresh = true;
          logger.warn(`[WA Version] Koneksi ditolak (kode ${code}: ${errorMsg}). Memaksa pembaruan versi WA Web terbaru...`);
        }

        // Jika sesi ter-logout otomatis (401 / DisconnectReason.loggedOut):
        // Bersihkan sesi lama & otomatis reconnect agar QR Code baru langsung muncul!
        if (code === DisconnectReason.loggedOut) {
          const nowTs = Date.now();
          if (nowTs - lastLoggedOutAt > 2 * 60 * 1000) {
            consecutiveLoggedOutCount = 0;
          }
          lastLoggedOutAt = nowTs;
          consecutiveLoggedOutCount++;

          // Jangan paksa QR/reconnect berulang (risiko banned):
          // sekali bersihkan auth untuk QR baru, sesudah itu berhenti
          // dan tunggu admin pencet Refresh/Reset sendiri.
          if (consecutiveLoggedOutCount > 1) {
            whatsappStatus.connection = 'close';
            whatsappStatus.qr = null;
            whatsappStatus.qrImage = null;
            whatsappStatus.nextReconnectAt = null;
            logger.warn('[WA] Sesi ter-logout berulang; auto-reconnect dihentikan, tunggu tindakan admin.');
            return;
          }
          logger.warn(`[WA] Sesi ter-logout (kode ${code}). Membersihkan auth lama agar QR Code baru muncul...`);
          try {
            // Validasi ulang persis sebelum hapus rekursif.
            const safeAuthFolder = resolveWaAuthFolder(projectRoot, authFolder);
            if (!safeAuthFolder) throw new Error('folder sesi tidak sah');
            if (fs.existsSync(safeAuthFolder)) {
              fs.rmSync(safeAuthFolder, { recursive: true, force: true });
            }
            fs.mkdirSync(safeAuthFolder, { recursive: true });
          } catch (cleanErr) {
            logger.warn(`[WA] Gagal membersihkan folder auth: ${cleanErr.message}`);
          }
          forceWaVersionRefresh = true;
          whatsappStatus.connection = 'connecting';
          scheduleWaReconnect(15000);
          return;
        }

        whatsappStatus.connection = 'connecting';

        // Auto-repair jika terjadi desinkronisasi sesi/Bad MAC
        const isBadMac = errorMsg.includes('Bad MAC') || errorMsg.includes('MAC mismatch');
        if (isBadMac) {
          logger.warn(`[WA Auto-Repair] Terdeteksi desinkronisasi sesi/Bad MAC (${errorMsg}). Membersihkan pre-key usang...`);
          cleanStaleSessionKeys(authFolder);
        }

        waReconnectAttempt = Math.min(waReconnectAttempt + 1, 6);
        whatsappStatus.reconnectAttempt = waReconnectAttempt;
        const delay = code === DisconnectReason.restartRequired ? 500
          : Math.min(60000, 3000 * (2 ** (waReconnectAttempt - 1)));
        logger.warn(`WhatsApp terputus (kode ${code}). Mencoba reconnect dalam ${Math.round(delay / 1000)} detik...`);
        scheduleWaReconnect(delay);
      } else if (connection === 'open') {
        consecutiveLoggedOutCount = 0;
        whatsappStatus.qr = null;
        whatsappStatus.qrImage = null;
        whatsappStatus.connection = 'open';
        whatsappStatus.user = sock.user;
        whatsappStatus.phoneNumber = String(sock.user?.id || '').split('@')[0].split(':')[0].replace(/\D/g, '') || whatsappStatus._phoneNumber;
        whatsappStatus.pushName = sock.user?.name || whatsappStatus._pushName;
        whatsappStatus.lastOpenAt = new Date().toISOString();
        whatsappStatus.nextReconnectAt = null;
        waReconnectAttempt = 0;
        whatsappStatus.reconnectAttempt = 0;
        logger.info('WhatsApp bot terhubung.');
        // Reconnect/scan QR: antrean otomatis lama + sisa pending
        // offline/pulih/basi dibuang DULU, sebelum kiriman apa pun,
        // agar kabar lama tidak meledak beruntun ke admin.
        try { waGuard.invalidatePendingAutomatic('WA reconnect/scan QR'); } catch (_) {}
        try { require('./techWaNotifyService').purgeStaleQueue(); } catch (_) {}

        // Pre-resolve admin LIDs
        (async () => {
          try {
            const adminList = getWhatsappNotificationNumbers();
            for (const n of adminList) {
              const digits = String(n).replace(/\D/g, '');
              if (digits.length >= 8) {
                const formatted = digits.startsWith('0') ? '62' + digits.slice(1) : digits.startsWith('62') ? digits : '62' + digits;
                const jid = `${formatted}@s.whatsapp.net`;
                const waCheck = await sock.onWhatsApp(jid).catch(() => []);
                if (waCheck && waCheck.length > 0 && waCheck[0].exists && waCheck[0].lid) {
                  const lidJid = waCheck[0].lid;
                  const lidUser = lidJid.split('@')[0];
                  lidStore.set(lidJid, formatted);
                  lidStore.set(lidUser, formatted);
                  authLidReverse.set(lidJid, formatted);
                  authLidReverse.set(lidUser, formatted);
                  logger.info('[WA Admin Pre-resolve] Nomor staf terpetakan ke LID.');
                }
              }
            }
          } catch (e) {
            logger.warn(`[WA Admin Pre-resolve] Pre-resolve error: ${e.message}`);
          }
        })();

        if (qrShownSinceStart && !notifiedAdminForQr) {
          notifiedAdminForQr = true;
          const wid = sock.user?.id ? String(sock.user.id).split(':')[0] : '-';
          const body =
            `✅ QR berhasil dipindai dan bot sudah aktif.\n\n` +
            `Nomor Bot: ${wid}\n` +
            `Waktu: ${getNowLocal()}\n\n` +
            `Silakan gunakan menu Admin untuk fitur billing, notifikasi, dan broadcast.\n\n` +
            `🙏 Jika aplikasi ini bermanfaat dan Anda ingin mendukung pengembangan Gobes Net, Anda dapat berdonasi secara sukarela melalui halaman /donasi pada aplikasi atau DANA/WA 082316968658.\n` +
            `Terima kasih atas dukungannya.`;
          const msg = waWrap('🤖 *WHATSAPP BOT AKTIF*', body);
          // Kabar internal WA aktif: Telegram + aplikasi, bukan WA
          // admin (WA internal hanya daftar Imam).
          try {
            require('./adminNotifyService.js').notify({
              dedupeKey: `wa_up:qr:${wid}:${new Date().toISOString().slice(0, 13)}`,
              telegramDedupeKey: `wa-up:${wid}:${new Date().toISOString().slice(0, 13)}`,
              type: 'wa_up', severity: 'info', immediate: true,
              title: '🟢 WhatsApp bot aktif',
              body: `QR berhasil dipindai, bot aktif sebagai ${wid}.`,
              speech: 'WhatsApp bot aktif kembali.',
              telegramText: msg
            });
          } catch (_) {}
          qrShownSinceStart = false;
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      // Baileys: pesan dari perangkat sendiri (fromMe, Imam
      // balas BUKA dari HP akun bot) dan pesan masuk saat bot
      // offline/reconnect datang sebagai 'append', bukan
      // 'notify' — dulu dibuang total, BUKA tidak merespons
      // (25 Des 20.10). Append hanya yang segar (<=15 menit)
      // agar riwayat lama tidak diproses ulang; dedupe ID
      // pesan di bawah menjaga tepat sekali.
      if (type !== 'notify' && type !== 'append') return;
      for (const m of messages) {
        try {
          const text0 = getMessageText(m);
          const isBukaText = /^\/?buka\b/i.test(String(text0 || '').trim());
          if (isBukaText) logger.info(`[WA BUKA masuk] type=${type} fromMe=${Boolean(m.key?.fromMe)} remote=${maskLogId(m.key?.remoteJid)} tsType=${typeof m.messageTimestamp}`);
          if (type === 'append') {
            // messageTimestamp Baileys bisa Long {low,high} /
            // string: Number(Long) = NaN, dulu BUKA append
            // dibuang diam-diam. Timestamp tak terbaca tidak
            // membuang perintah BUKA (dedupe ID menjaga sekali).
            const rawTs = m.messageTimestamp;
            let tsSec = 0;
            if (typeof rawTs === 'number') tsSec = rawTs;
            else if (typeof rawTs === 'string') tsSec = Number(rawTs) || 0;
            else if (rawTs && typeof rawTs === 'object') {
              if (typeof rawTs.toNumber === 'function') tsSec = rawTs.toNumber();
              else if (Number.isFinite(rawTs.low)) tsSec = (rawTs.high || 0) * 4294967296 + (rawTs.low >>> 0);
            }
            const ts = tsSec > 1e12 ? tsSec : tsSec * 1000;
            if (ts && Date.now() - ts > 15 * 60 * 1000) {
              if (isBukaText) logger.warn('[WA BUKA masuk] append basi >15 menit, dilewati.');
              continue;
            }
          }
          if (m.key && m.message) {
            cacheSentMessage(m.key, m.message);
          }
          const selfPn = sock.user && sock.user.id ? sock.user.id.split(':')[0].split('@')[0] : null;
          const selfLid = sock.user && sock.user.lid ? sock.user.lid.split('@')[0] : null;
          const remoteUser = m.key.remoteJid ? m.key.remoteJid.split('@')[0] : null;
          const isSelf = m.key.fromMe && (remoteUser === selfPn || (selfLid && remoteUser === selfLid));
          const text = text0;
          if (!text) continue;
          // Imam membalas BUKA dari perangkat akun bot sendiri
          // ke chat admin: pesan fromMe bukan self-chat dulu
          // dibuang diam-diam, bot tidak merespons dan blokir
          // tidak terbuka (25 Des 19.34/19.35). Perintah BUKA
          // persis dari perangkat sendiri = pemilik akun,
          // diteruskan; pesan fromMe lain tetap dibuang agar
          // bot tidak menanggapi kirimannya sendiri.
          let fromMeBuka = false;
          if (m.key.fromMe && !isSelf) {
            try { fromMeBuka = Boolean(require('./bruteUnblockService').parseBukaCommand(text)); }
            catch (_) {}
            if (!fromMeBuka) continue;
          }

          const remote = m.key.remoteJid;
          if (!remote || remote.endsWith('@g.us')) continue;

          let phone = getPhoneFromKey(m.key);
          if (!phone && remote.endsWith('@lid')) {
            try {
              const pnJid = await sock.signalRepository?.lidMapping?.getPNForLID?.(remote);
              if (pnJid && typeof pnJid === 'string') {
                phone = formatPhoneDigits62(pnJid.split('@')[0]);
                if (phone) {
                  authLidReverse.set(remote, phone);
                  authLidReverse.set(remote.split('@')[0], phone);
                  lidStore.set(remote, phone);
                }
              }
            } catch (_) {}
          }
          // Balas ke JID chat asal persis (termasuk @lid): mengubah
          // ke JID nomor membuat balasan masuk utas lain/tidak
          // terlihat di chat yang Imam buka.
          const targetJid = remote;

          // Pengiriman balasan langsung tanpa quote untuk mencegah isu "Menunggu pesan ini"
          const reply = async (msg, options = {}) => {
            logger.info(`[WA reply] Menyiapkan balasan ke ${maskLogId(targetJid)}`);
            try {
              const isRaw = Boolean(options && (options.raw || options.noWrap));
              const textToSend = isRaw ? String(msg).trim() : waAutoWrap(msg);
              let sentId = '';
              const result = await waGuard.run({ to: phone || targetJid, text: textToSend, category: 'reply', allowDuplicate: Boolean(options && options.allowDuplicate) },
                async () => {
                  const sent = await sock.sendMessage(targetJid, { text: textToSend });
                  sentId = assertBaileysSent(sent);
                  if (sent.message) cacheSentMessage(sent.key, sent.message);
                  return true;
                });
              if (result !== true || !sentId) {
                logger.warn('[WA reply] Balasan ditahan/gagal, tidak dicatat terkirim.');
                return;
              }
              recordWaChat('outbound', phone, textToSend, 'sent', sentId, m.pushName);
              logger.info('[WA reply] Balasan berhasil dikirim (ID pesan terbukti).');
            } catch (sendErr) {
              logger.error('[WA reply] Gagal mengirim balasan: ' + moneyPolicy.redactSensitiveText(sendErr.message));
            }
          };

          const _dup = m.key?.id ? (()=>{try{return !!db.prepare("SELECT id FROM wa_chat_messages WHERE meta_message_id=? AND direction='inbound'").get(m.key.id)}catch(_){return false}})() : false;
          if (_dup) continue;
          recordWaChat('inbound', phone, text, 'received', m.key?.id, m.pushName);
          await processIncomingCommand({
            senderPhone: phone,
            text: text,
            reply: reply,
            senderName: m.pushName || '',
            key: m.key,
            sock: sock,
            lidStore: lidStore,
            quoted: m.message,
            fromMeOwner: fromMeBuka
          });
        } catch (e) {
          logger.error('WhatsApp message handler:', e.message || e);
        }
      }
    });
  } catch (err) {
    logger.error('Gagal inisialisasi Baileys WhatsApp bot:', err);
    throw err;
  } finally {
    isStarting = false;
  }
}
