/**
 * ──────────────────────────────────────────────────────────────────────────────
 * Built-in ACS Server Service  (TR-069 / CWMP)
 * ──────────────────────────────────────────────────────────────────────────────
 *
 * Handles CWMP SOAP communication with CPE devices (ONUs / routers) directly
 * within the billing application – no external GenieACS required.
 *
 * Protocol flow:
 *   1. CPE  → POST Inform        → ACS responds InformResponse
 *   2. CPE  → POST Empty         → ACS sends queued task  (or 204)
 *   3. CPE  → POST TaskResponse  → ACS marks task, sends next or 204
 *
 * Exports:
 *   handleCwmpRequest        – Express handler for POST /acs
 *   triggerConnectionRequest – Kick a CPE to reconnect
 *   getBuiltinDevices        – Query acs_devices
 *   getBuiltinDevice         – Single device lookup
 *   createBuiltinTask        – Insert task + trigger CR
 */

'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const db = require('../config/database');
const { logger } = require('../config/logger');
const { getSetting, getNowLocal } = require('../config/settingsManager');

// Versioned bootstrap migration — only runs once per version change
try {
  const BOOTSTRAP_VERSION = 4; // v4: Added CMCC, CT-COM, CU, FH, ZTE-COM vendor RX Power paths
  const migRow = db.prepare("SELECT value FROM app_settings WHERE key = 'acs_bootstrap_version'").get();
  const currentVersion = migRow ? parseInt(migRow.value, 10) : 0;
  if (currentVersion < BOOTSTRAP_VERSION) {
    const devices = db.prepare('SELECT id, tags FROM acs_devices').all();
    for (const dev of devices) {
      let tags = [];
      try { tags = JSON.parse(dev.tags || '[]'); } catch (_) {}
      if (tags.includes('bootstrapped')) {
        tags = tags.filter(t => t !== 'bootstrapped');
        db.prepare('UPDATE acs_devices SET tags = ? WHERE id = ?').run(JSON.stringify(tags), dev.id);
      }
    }
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('acs_bootstrap_version', ?)").run(String(BOOTSTRAP_VERSION));
    logger.info(`[ACS] Bootstrap migration v${BOOTSTRAP_VERSION} completed — cleared bootstrapped tags for re-bootstrap`);
  }
} catch (err) {
  logger.error(`[ACS] Failed bootstrap migration: ${err.message}`);
}

// Cleanup stale monitoring tasks from older ACS task formats so they don't keep faulting after restart.
try {
  db.prepare(
    `DELETE FROM acs_tasks
     WHERE status IN ('pending', 'in_progress')
       AND name IN ('getParameterValues', 'refreshObject')
       AND (
         payload LIKE '%WLANConfiguration.5.AssociatedDevice%' OR
         payload LIKE '%WLANConfiguration.5.TotalAssociations%' OR
         payload LIKE '%WLANConfiguration.5.AssociatedDeviceNumberOfEntries%' OR
         payload LIKE '%Hosts.HostNumberOfEntries%' OR
         payload LIKE '%AssociatedDeviceNumberOfEntries%'
       )`
  ).run();
} catch (err) {
  logger.error(`[ACS] Failed stale monitoring task cleanup: ${err.message}`);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  SOAP NAMESPACES & CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════

const SOAP_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const CWMP_NS = 'urn:dslforum-org:cwmp-1-0';
const XSD_NS  = 'http://www.w3.org/2001/XMLSchema';
const XSI_NS  = 'http://www.w3.org/2001/XMLSchema-instance';
const SOAP_ENC_NS = 'http://schemas.xmlsoap.org/soap/encoding/';

const SESSION_TIMEOUT_MS = 120_000; // 120 seconds

// ═══════════════════════════════════════════════════════════════════════════════
//  PAGAR ACS BAWAAN (audit putaran 20)
//  Imam memakai ACS Rust eksternal; ACS bawaan mati = endpoint
//  CWMP tidak ada (404), task/CR tidak jalan. Bila diaktifkan:
//  rate limit per IP peer, CR URL anti-SSRF, dan task sensitif
//  tidak diserahkan pada Inform pertama perangkat tak dikenal.
// ═══════════════════════════════════════════════════════════════════════════════

function isBuiltinAcsEnabled() {
  try {
    const v = getSetting('use_builtin_acs', false);
    return v === true || v === 'true' || v === 1 || v === '1';
  } catch (_) { return false; }
}

// Task bawaan tidak boleh menggantung selamanya lalu terkirim
// belakangan (mis. reboot/ganti WiFi berhari-hari kemudian, atau
// sesudah ACS bawaan dimatikan lalu dihidupkan lagi): pending/
// in_progress kedaluwarsa 24 jam sejak dibuat, dan dibatalkan
// saat ACS bawaan mati (audit putaran 21).
const ACS_TASK_TTL_MS = 24 * 60 * 60 * 1000;
function parseAcsTaskTime(value) {
  const s = String(value || '').trim();
  if (!s) return NaN;
  const naive = s.match(/^(\d{4})-(\d{2})-(\d{2})[ ](\d{2}):(\d{2}):(\d{2})/);
  if (naive) {
    return new Date(Number(naive[1]), Number(naive[2]) - 1, Number(naive[3]),
      Number(naive[4]), Number(naive[5]), Number(naive[6])).getTime();
  }
  return Date.parse(s);
}
function isAcsTaskExpired(task, nowMs = Date.now()) {
  if (!task || !['pending', 'in_progress'].includes(String(task.status || ''))) return false;
  const createdMs = parseAcsTaskTime(task.created_at);
  return Number.isFinite(createdMs) && (nowMs - createdMs) > ACS_TASK_TTL_MS;
}
function finishStaleBuiltinTasks(status, reason, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  try {
    const rows = options.deviceId
      ? db.prepare("SELECT id, status, created_at FROM acs_tasks WHERE device_id = ? AND status IN ('pending','in_progress')").all(options.deviceId)
      : db.prepare("SELECT id, status, created_at FROM acs_tasks WHERE status IN ('pending','in_progress')").all();
    const targets = status === 'expired'
      ? rows.filter((r) => isAcsTaskExpired(r, nowMs)) : rows;
    if (!targets.length) return 0;
    const upd = db.prepare(
      "UPDATE acs_tasks SET status = ?, result = ?, updated_at = ? WHERE id = ? AND status IN ('pending','in_progress')");
    let changed = 0;
    for (const row of targets) {
      const res = upd.run(status,
        JSON.stringify({ error: reason, at: nowIso }), nowIso, row.id);
      changed += Number(res.changes || 0);
    }
    if (changed) logger.info(`[ACS] ${changed} task bawaan ${status}: ${reason}`);
    return changed;
  } catch (err) {
    logger.warn(`[ACS] Gagal menandai task ${status}: ${err.message}`);
    return 0;
  }
}
function expireStaleBuiltinTasks(options = {}) {
  return finishStaleBuiltinTasks('expired',
    'Task kedaluwarsa (lebih dari 24 jam belum terkirim); buat ulang bila masih perlu.', options);
}
function cancelPendingBuiltinTasks(options = {}) {
  return finishStaleBuiltinTasks('cancelled',
    'Task dibatalkan karena ACS bawaan nonaktif; tidak akan terkirim belakangan.', options);
}
// Saat modul dimuat: bawaan mati = task lama dibatalkan sekarang
// juga; bawaan aktif = yang basi kedaluwarsa. Sekali per proses,
// sesudah tabel acs_tasks dipastikan ada oleh config/database.
try {
  if (isBuiltinAcsEnabled()) expireStaleBuiltinTasks();
  else cancelPendingBuiltinTasks();
} catch (_) { /* tabel belum ada di fixture tertentu */ }

function normalizePeerIp(ip) {
  let raw = String(ip || '').trim().toLowerCase();
  if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1);
  raw = raw.split('%')[0].replace(/^::ffff:/, '');
  return raw;
}
function isLoopbackIp(ip) {
  const raw = normalizePeerIp(ip);
  return raw === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(raw);
}

// Rate limit CWMP: sesi bootstrap modem sah bisa puluhan POST
// beruntun, jadi batas per IP longgar tetapi banjir ditolak.
const ACS_RATE_WINDOW_MS = 60_000;
const ACS_RATE_MAX_PER_IP = 300;
const ACS_RATE_MAX_GLOBAL = 6000;
const acsRateBuckets = new Map();
function acsRateLimitAllow(peerIp, now = Date.now()) {
  const key = normalizePeerIp(peerIp) || 'unknown';
  for (const k of [key, '__global__']) {
    const max = k === '__global__' ? ACS_RATE_MAX_GLOBAL : ACS_RATE_MAX_PER_IP;
    let bucket = acsRateBuckets.get(k);
    if (!bucket || now - bucket.windowStart >= ACS_RATE_WINDOW_MS) {
      bucket = { windowStart: now, count: 0 };
      acsRateBuckets.set(k, bucket);
    }
    if (bucket.count >= max) return false;
  }
  for (const k of [key, '__global__']) acsRateBuckets.get(k).count++;
  if (acsRateBuckets.size > 10000) {
    for (const [k, b] of acsRateBuckets) {
      if (now - b.windowStart >= ACS_RATE_WINDOW_MS) acsRateBuckets.delete(k);
    }
  }
  return true;
}

/**
 * ConnectionRequestURL yang sah untuk dihubungi server:
 * http/https, host IP literal saja (tanpa DNS = tanpa rebinding
 * ke metadata), bukan loopback/link-local/metadata/reserved,
 * port bukan layanan sensitif. LAN modem (privat/CGNAT/ULA)
 * dan IP publik modem diizinkan.
 */
function isSafeConnectionRequestUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '').trim()); } catch (_) { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const blockedPorts = new Set([22, 23, 25, 53, 161, 445, 3306, 5432,
    6379, 8291, 8728, 8729, 27017]);
  if (blockedPorts.has(port)) return false;
  if (port < 1024 && port !== 80 && port !== 443) return false;
  const host = normalizePeerIp(url.hostname);
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host === 'metadata.google.internal') return false;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c] = v4.slice(1).map(Number);
    if (v4.slice(1).some((n) => Number(n) > 255)) return false;
    if (a === 0 || a === 127 || a >= 224) return false; // this-net/loopback/multicast-reserved
    if (a === 169 && b === 254) return false; // link-local + metadata 169.254.169.254
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return false;
    const first = parseInt(host.split(':')[0] || '0', 16);
    if (Number.isNaN(first)) return false;
    if ((first & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
    if ((first & 0xff00) === 0xff00) return false; // multicast
    if (host.startsWith('2001:db8:') || host === '2001:db8::') return false;
    // ULA fc00::/7 (LAN modem) atau global unicast 2000::/3 saja.
    return (first & 0xfe00) === 0xfc00 || (first & 0xe000) === 0x2000;
  }
  return false; // hostname DNS tidak diterima
}

/**
 * Task yang boleh diserahkan pada Inform pertama perangkat yang
 * belum pernah dikenal: hanya baca/bootstrap + set PeriodicInform.
 * Task admin sensitif (setParameterValues lain, reboot,
 * factoryReset, addObject) menunggu Inform berikutnya, agar
 * Inform palsu pertama tidak langsung menerima kredensial WiFi.
 */
function isDeliverableOnFirstInform(task) {
  if (!task) return false;
  if (['getParameterValues', 'getParameterNames', 'refreshObject']
    .includes(task.name)) return true;
  if (task.name !== 'setParameterValues') return false;
  let payload = {};
  try { payload = JSON.parse(task.payload || '{}'); } catch (_) { return false; }
  const pvs = payload.parameterValues || payload.values || [];
  return Array.isArray(pvs) && pvs.length > 0 && pvs.every((pv) =>
    pv && /ManagementServer\.PeriodicInform(Enable|Interval)$/
      .test(String(pv[0] || '')));
}

/**
 * Ikatan task sensitif ke perangkat dikenal (audit putaran 23).
 * Inform palsu yang meniru serial perangkat dikenal dari IP lain
 * tidak boleh mencuri task sensitif (ganti WiFi/reboot/factory
 * reset/dll). Sesi sensitif hanya sah bila:
 *  - IP peer Inform sama dengan IP Inform terakhir perangkat
 *    (peta memori, atau sesudah restart IP/CR host tersimpan DB), atau
 *  - Inform datang dalam jendela sesi connection-request yang
 *    baru saja berhasil menghubungi ConnectionRequestURL tersimpan
 *    perangkat itu (modem sah yang IP/NAT-nya berubah wajar:
 *    admin membuat task -> CR ke alamat lama -> modem Inform dari
 *    IP baru -> dipercaya dan IP tepercaya diperbarui).
 * IP beda tanpa CR: task sensitif DITAHAN (tetap pending), hanya
 * task baca/bootstrap yang jalan, dan IP/CR tersimpan tidak
 * ditimpa Inform tak tepercaya itu.
 * Catatan jujur: ini ikatan IP, bukan autentikasi CWMP. Penyerang
 * di IP/NAT/tunnel loopback yang sama dengan modem, atau yang
 * balapan persis dalam jendela CR, tidak terbedakan oleh pagar
 * ini; modem sah yang IP-nya berubah dan CR-nya tidak terjangkau
 * task sensitifnya tertahan sampai CR berhasil/admin memeriksa.
 */
const trustedInformIpByDevice = new Map(); // deviceId -> peer IP Inform tepercaya terakhir
const connectionRequestAtByDevice = new Map(); // deviceId -> ts CR berhasil
const CR_SESSION_WINDOW_MS = 120_000;
function connectionRequestHostOf(rawUrl) {
  try { return normalizePeerIp(new URL(String(rawUrl || '')).hostname); }
  catch (_) { return ''; }
}
function trustedIpsForDevice(deviceId, knownRow) {
  const ips = new Set();
  const mem = trustedInformIpByDevice.get(deviceId);
  if (mem) ips.add(normalizePeerIp(mem));
  if (knownRow) {
    if (knownRow.ip_address) ips.add(normalizePeerIp(knownRow.ip_address));
    const crHost = connectionRequestHostOf(knownRow.connection_request_url);
    if (crHost) ips.add(crHost);
  }
  ips.delete('');
  return ips;
}
/**
 * Putusan kepercayaan Inform perangkat dikenal.
 * knownRow null = perangkat belum dikenal (firstInform lama).
 */
function decideInformTrust(deviceId, peerIp, knownRow, now = Date.now()) {
  const peer = normalizePeerIp(peerIp);
  if (!knownRow) return { trusted: false, reason: 'perangkat-baru', peer };
  const crAt = connectionRequestAtByDevice.get(deviceId) || 0;
  if (crAt && now - crAt >= 0 && now - crAt <= CR_SESSION_WINDOW_MS) {
    return { trusted: true, reason: 'connection-request', peer };
  }
  const anchors = trustedIpsForDevice(deviceId, knownRow);
  if (peer && anchors.has(peer)) {
    return { trusted: true, reason: 'ip-sama', peer };
  }
  if (!anchors.size) return { trusted: false, reason: 'tanpa-jangkar-ip', peer };
  return { trusted: false, reason: 'ip-beda', peer };
}
function markConnectionRequestSession(deviceId, now = Date.now()) {
  if (deviceId) connectionRequestAtByDevice.set(deviceId, now);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  IN-MEMORY SESSION STORE
// ═══════════════════════════════════════════════════════════════════════════════

/** @type {Map<string, {deviceId:string, step:string, currentTaskId:number|null, lastActivity:number}>} */
const sessions = new Map();
const lastDeviceByIp = new Map();
const recentFaultLogs = new Map();

/** Periodically clean expired sessions (every 60 s) */
setInterval(() => {
  const now = Date.now();
  for (const [sid, sess] of sessions) {
    if (now - sess.lastActivity > SESSION_TIMEOUT_MS) {
      sessions.delete(sid);
    }
  }
}, 60_000);

// Cleanup stale lastTriggerTimes entries every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [deviceId, ts] of lastTriggerTimes) {
    if (ts < cutoff) lastTriggerTimes.delete(deviceId);
  }
}, 5 * 60 * 1000);

setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [key, ts] of recentFaultLogs) {
    if (ts < cutoff) recentFaultLogs.delete(key);
  }
}, 5 * 60 * 1000);

function generateSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function getOrCreateSession(req, res) {
  // Try to read existing session from cookie
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.match(/(?:^|;\s*)acs_session=([^;]+)/);
  let sid = match ? match[1] : null;

  if (sid && sessions.has(sid)) {
    const sess = sessions.get(sid);
    sess.lastActivity = Date.now();
    return { sid, session: sess, isNew: false };
  }

  // Create new session
  sid = generateSessionId();
  const session = { deviceId: null, step: null, currentTaskId: null, lastActivity: Date.now() };
  sessions.set(sid, session);
  res.setHeader('Set-Cookie', `acs_session=${sid}; Path=/acs; HttpOnly`);
  return { sid, session, isNew: true };
}

// ═══════════════════════════════════════════════════════════════════════════════
//  TIMESTAMP HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

function nowLocal() {
  // Use ISO 8601 UTC format for ACS timestamps.
  // This ensures correct Date.now() comparison regardless of server timezone.
  // getNowLocal() returns local time WITHOUT timezone offset (e.g. "2026-06-08 11:49:50"),
  // which causes incorrect parsing on servers with UTC system timezone.
  return new Date().toISOString();
}

// ═══════════════════════════════════════════════════════════════════════════════
//  REGEX-BASED SOAP / XML PARSING
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Extract the text content of a simple XML element.
 * Handles namespace-prefixed elements like <ns:Tag> and <Tag>.
 */
function xmlValue(xml, tag) {
  // Match both <tag>value</tag> and <ns:tag>value</ns:tag>
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tag}>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : '';
}

/**
 * Detect whether the SOAP body contains a specific CWMP method.
 * E.g. hasCwmpMethod(xml, 'Inform') => true if <cwmp:Inform> or <Inform xmlns=...>
 */
function hasCwmpMethod(xml, method) {
  // <cwmp:Method> or <ns123:Method> or <Method xmlns="urn:dslforum-org:cwmp-1-0">
  const re = new RegExp(`<(?:[\\w-]+:)?${method}[\\s>]`, 'i');
  return re.test(xml);
}

/**
 * Extract CWMP ID from the SOAP header.
 */
function extractCwmpId(xml) {
  // <cwmp:ID ...>value</cwmp:ID> or <ID ...>value</ID>
  const m = xml.match(/<(?:[\w-]+:)?ID[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?ID>/i);
  return m ? m[1].trim() : '1';
}

/**
 * Parse <DeviceId> block from an Inform message.
 */
function parseDeviceId(xml) {
  const deviceIdBlock = xmlValue(xml, 'DeviceId');
  if (!deviceIdBlock) return null;
  return {
    Manufacturer: xmlValue(deviceIdBlock, 'Manufacturer'),
    OUI: xmlValue(deviceIdBlock, 'OUI'),
    SerialNumber: xmlValue(deviceIdBlock, 'SerialNumber'),
    ProductClass: xmlValue(deviceIdBlock, 'ProductClass'),
  };
}

/**
 * Parse all <ParameterValueStruct> entries.
 * Returns a flat object: { 'Device.Path.Name': 'value', ... }
 */
function parseParameterValues(xml) {
  const params = {};
  // Match each ParameterValueStruct block
  const structRe = /<(?:[\w-]+:)?ParameterValueStruct>([\s\S]*?)<\/(?:[\w-]+:)?ParameterValueStruct>/gi;
  let m;
  while ((m = structRe.exec(xml)) !== null) {
    const block = m[1];
    const name = xmlValue(block, 'Name');
    const value = xmlValue(block, 'Value');
    if (name) {
      params[name] = value;
    }
  }
  return params;
}

/**
 * Parse GetParameterValuesResponse – same structure as Inform parameter list.
 */
function parseGetParameterValuesResponse(xml) {
  return parseParameterValues(xml);
}

function parseGetParameterNamesResponse(xml) {
  const names = [];
  const structRe = /<(?:[\w-]+:)?ParameterInfoStruct>([\s\S]*?)<\/(?:[\w-]+:)?ParameterInfoStruct>/gi;
  let m;
  while ((m = structRe.exec(xml)) !== null) {
    const block = m[1];
    const name = xmlValue(block, 'Name');
    if (name) names.push(name);
  }
  return names;
}

/**
 * Parse AddObjectResponse – returns InstanceNumber and Status.
 */
function parseAddObjectResponse(xml) {
  return {
    instanceNumber: xmlValue(xml, 'InstanceNumber'),
    status: xmlValue(xml, 'Status'),
  };
}

/**
 * Parse SetParameterValuesResponse – returns Status (0 = success).
 */
function parseSetParameterValuesResponseStatus(xml) {
  return xmlValue(xml, 'Status') || '0';
}

/**
 * Parse FaultCode / FaultString from a SOAP Fault.
 */
function parseFault(xml) {
  if (!/<(?:[\w-]+:)?Fault/i.test(xml)) return null;
  return {
    faultCode: xmlValue(xml, 'FaultCode') || xmlValue(xml, 'faultcode'),
    faultString: xmlValue(xml, 'FaultString') || xmlValue(xml, 'faultstring'),
    detail: xmlValue(xml, 'detail') || xmlValue(xml, 'Detail'),
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
//  SOAP RESPONSE BUILDERS
// ═══════════════════════════════════════════════════════════════════════════════

function soapEnvelopeWrap(cwmpId, bodyContent) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope
  xmlns:soap="${SOAP_NS}"
  xmlns:cwmp="${CWMP_NS}"
  xmlns:xsd="${XSD_NS}"
  xmlns:xsi="${XSI_NS}"
  xmlns:soap-enc="${SOAP_ENC_NS}">
  <soap:Header>
    <cwmp:ID soap:mustUnderstand="1">${cwmpId}</cwmp:ID>
  </soap:Header>
  <soap:Body>
    ${bodyContent}
  </soap:Body>
</soap:Envelope>`;
}

function buildInformResponse(cwmpId) {
  return soapEnvelopeWrap(cwmpId,
    `<cwmp:InformResponse>
      <MaxEnvelopes>1</MaxEnvelopes>
    </cwmp:InformResponse>`
  );
}

function buildReboot(cwmpId) {
  const cmdKey = `reboot-${Date.now()}`;
  return soapEnvelopeWrap(cwmpId,
    `<cwmp:Reboot>
      <CommandKey>${cmdKey}</CommandKey>
    </cwmp:Reboot>`
  );
}

function buildFactoryReset(cwmpId) {
  return soapEnvelopeWrap(cwmpId,
    `<cwmp:FactoryReset></cwmp:FactoryReset>`
  );
}

/**
 * Build SetParameterValues SOAP envelope.
 * @param {string} cwmpId
 * @param {Array} parameterValues – array of [path, value, type?] or [path, value]
 */
function buildSetParameterValues(cwmpId, parameterValues) {
  const pvList = (parameterValues || []).map(pv => {
    const name = pv[0];
    const value = pv[1];
    const xsdType = pv[2] || 'xsd:string';
    return `        <ParameterValueStruct>
          <Name>${escapeXml(name)}</Name>
          <Value xsi:type="${escapeXml(xsdType)}">${escapeXml(String(value))}</Value>
        </ParameterValueStruct>`;
  }).join('\n');

  const arrayType = `cwmp:ParameterValueStruct[${parameterValues.length}]`;

  return soapEnvelopeWrap(cwmpId,
    `<cwmp:SetParameterValues>
      <ParameterList soap-enc:arrayType="${arrayType}">
${pvList}
      </ParameterList>
      <ParameterKey>${Date.now()}</ParameterKey>
    </cwmp:SetParameterValues>`
  );
}

/**
 * Build GetParameterValues SOAP envelope.
 * @param {string} cwmpId
 * @param {string[]} parameterNames
 */
function buildGetParameterValues(cwmpId, parameterNames) {
  const names = (parameterNames || []).map(n =>
    `        <string>${escapeXml(n)}</string>`
  ).join('\n');

  return soapEnvelopeWrap(cwmpId,
    `<cwmp:GetParameterValues>
      <ParameterNames soap-enc:arrayType="xsd:string[${parameterNames.length}]">
${names}
      </ParameterNames>
    </cwmp:GetParameterValues>`
  );
}

function buildGetParameterNames(cwmpId, objectName, nextLevel = 0) {
  let path = objectName || '';
  if (path && !path.endsWith('.')) path += '.';
  const nl = nextLevel ? '1' : '0';
  return soapEnvelopeWrap(cwmpId,
    `<cwmp:GetParameterNames>
      <ParameterPath>${escapeXml(path)}</ParameterPath>
      <NextLevel>${nl}</NextLevel>
    </cwmp:GetParameterNames>`
  );
}

/**
 * Build GetParameterNames for subtree refresh (refreshObject).
 */
function buildRefreshObject(cwmpId, objectName) {
  return buildGetParameterNames(cwmpId, objectName, 0);
}

function normalizeObjectPath(objectName) {
  let path = String(objectName || '').trim();
  if (path && !path.endsWith('.')) path += '.';
  return path;
}

/**
 * Build AddObject SOAP envelope.
 * @param {string} cwmpId
 * @param {string} objectName – e.g. "InternetGatewayDevice.WANDevice.1.WANConnectionDevice."
 */
function buildAddObject(cwmpId, objectName) {
  const normalizedObjectName = normalizeObjectPath(objectName);
  return soapEnvelopeWrap(cwmpId,
    `<cwmp:AddObject>
      <ObjectName>${escapeXml(normalizedObjectName)}</ObjectName>
      <ParameterKey></ParameterKey>
    </cwmp:AddObject>`
  );
}

function escapeXml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ═══════════════════════════════════════════════════════════════════════════════
//  DATABASE OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Upsert device from Inform data.
 */
function upsertDevice(deviceId, deviceInfo, params, ipAddress, options = {}) {
  // Inform tak tepercaya (IP beda, tanpa CR): jangan timpa
  // ip_address/connection_request_* tersimpan, agar penyerang
  // tidak mengalihkan CR berikutnya ke dirinya.
  const preserveConnection = Boolean(options.preserveConnection);
  const now = nowLocal();

  // Extract well-known parameters
  const swVer = params['InternetGatewayDevice.DeviceInfo.SoftwareVersion']
    || params['Device.DeviceInfo.SoftwareVersion']
    || '';
  const hwVer = params['InternetGatewayDevice.DeviceInfo.HardwareVersion']
    || params['Device.DeviceInfo.HardwareVersion']
    || '';

  // Connection request URL – look in multiple possible locations
  const connReqUrl = params['InternetGatewayDevice.ManagementServer.ConnectionRequestURL']
    || params['Device.ManagementServer.ConnectionRequestURL']
    || '';
  const connReqUser = params['InternetGatewayDevice.ManagementServer.ConnectionRequestUsername']
    || params['Device.ManagementServer.ConnectionRequestUsername']
    || '';
  const connReqPass = params['InternetGatewayDevice.ManagementServer.ConnectionRequestPassword']
    || params['Device.ManagementServer.ConnectionRequestPassword']
    || '';
  // CR URL berbahaya (loopback/metadata/non-http/DNS) dari Inform
  // tidak disimpan: server tidak akan menghubungi alamat itu.
  const safeConnReqUrl = isSafeConnectionRequestUrl(connReqUrl) ? connReqUrl : '';
  if (connReqUrl && !safeConnReqUrl) {
    params['InternetGatewayDevice.ManagementServer.ConnectionRequestURL'] = '';
    params['Device.ManagementServer.ConnectionRequestURL'] = '';
  }

  // Extract IP address from connection request URL if valid, to bypass NAT/masquerade
  let ipToSave = ipAddress;
  if (safeConnReqUrl) {
    try {
      const cleanUrl = safeConnReqUrl.trim();
      if (cleanUrl.startsWith('http')) {
        const urlObj = new URL(cleanUrl);
        if (urlObj.hostname && urlObj.hostname !== '0.0.0.0' && urlObj.hostname !== '127.0.0.1' && !urlObj.hostname.startsWith('169.254.')) {
          ipToSave = urlObj.hostname;
        }
      } else {
        const match = cleanUrl.match(/(?:https?:\/\/)?([^:/]+)/);
        if (match && match[1] && match[1] !== '0.0.0.0' && match[1] !== '127.0.0.1' && !match[1].startsWith('169.254.')) {
          ipToSave = match[1];
        }
      }
    } catch (_) {}
  }
  
  // Clean IPv6 mapped IPv4 prefix
  if (ipToSave && ipToSave.startsWith('::ffff:')) {
    ipToSave = ipToSave.slice(7);
  }

  // Check if device exists
  const existing = db.prepare('SELECT id, params, tags FROM acs_devices WHERE id = ?').get(deviceId);

  if (existing) {
    // Merge existing params with new params (new values overwrite)
    let mergedParams = {};
    try { mergedParams = JSON.parse(existing.params || '{}'); } catch (_) { /* empty */ }
    Object.assign(mergedParams, params);

    db.prepare(`
      UPDATE acs_devices SET
        serial_number = ?,
        manufacturer = ?,
        product_class = ?,
        oui = ?,
        software_version = ?,
        hardware_version = ?,
        ip_address = CASE WHEN ? THEN ip_address ELSE ? END,
        connection_request_url = CASE WHEN ? THEN connection_request_url
          WHEN ? != '' THEN ? ELSE connection_request_url END,
        connection_request_user = CASE WHEN ? THEN connection_request_user
          WHEN ? != '' THEN ? ELSE connection_request_user END,
        connection_request_pass = CASE WHEN ? THEN connection_request_pass
          WHEN ? != '' THEN ? ELSE connection_request_pass END,
        params = ?,
        last_inform = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      deviceInfo.SerialNumber,
      deviceInfo.Manufacturer,
      deviceInfo.ProductClass,
      deviceInfo.OUI,
      swVer,
      hwVer,
      preserveConnection ? 1 : 0, ipToSave,
      preserveConnection ? 1 : 0, safeConnReqUrl, safeConnReqUrl,
      preserveConnection ? 1 : 0, connReqUser, connReqUser,
      preserveConnection ? 1 : 0, connReqPass, connReqPass,
      JSON.stringify(mergedParams),
      now,
      now,
      deviceId
    );
  } else {
    db.prepare(`
      INSERT INTO acs_devices
        (id, serial_number, manufacturer, product_class, oui,
         software_version, hardware_version, ip_address,
         connection_request_url, connection_request_user, connection_request_pass,
         tags, params, last_inform, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)
    `).run(
      deviceId,
      deviceInfo.SerialNumber,
      deviceInfo.Manufacturer,
      deviceInfo.ProductClass,
      deviceInfo.OUI,
      swVer,
      hwVer,
      ipToSave,
      safeConnReqUrl,
      connReqUser,
      connReqPass,
      JSON.stringify(params),
      now,
      now,
      now
    );
  }
}

/**
 * Merge GetParameterValuesResponse data into a device's params.
 */
function mergeDeviceParams(deviceId, newParams) {
  const now = nowLocal();
  const existing = db.prepare('SELECT params FROM acs_devices WHERE id = ?').get(deviceId);
  if (!existing) return;

  let merged = {};
  try { merged = JSON.parse(existing.params || '{}'); } catch (_) { /* empty */ }
  Object.assign(merged, newParams);

  db.prepare('UPDATE acs_devices SET params = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(merged), now, deviceId);
}

/**
 * Check if the device is missing WLAN, WAN, or RX optical power parameters,
 * and if so, queue a getParameterValues task to bootstrap them.
 */
function queueBootstrapTasksIfNeeded(deviceId, currentParams) {
  if (!isBuiltinAcsEnabled()) return;
  try {
    // Check if device is already tagged as bootstrapped to avoid infinite loops on unsupported features
    const device = db.prepare('SELECT tags FROM acs_devices WHERE id = ?').get(deviceId);
    if (!device) return;

    let tags = [];
    try { tags = JSON.parse(device.tags || '[]'); } catch (_) {}
    if (tags.includes('bootstrapped')) {
      return;
    }

    // Check if there is already a pending getParameterValues task for this device to prevent duplication
    const pending = db.prepare("SELECT COUNT(*) as c FROM acs_tasks WHERE device_id = ? AND name = 'getParameterValues' AND status = 'pending'").get(deviceId);
    if (pending && pending.c > 0) {
      return;
    }

    // Check if we need to fetch parameters (if they are missing from currentParams)
    const hasWlan = Object.keys(currentParams).some(k => k.toLowerCase().includes('ssid') || k.toLowerCase().includes('keypassphrase'));
    const hasWan = Object.keys(currentParams).some(k => k.toLowerCase().includes('username') || k.toLowerCase().includes('externalipaddress') || k.toLowerCase().includes('pppoe'));
    const hasRx = Object.keys(currentParams).some(k => k.toLowerCase().includes('rxpower') || k.toLowerCase().includes('redaman') || k.toLowerCase().includes('opticalsignallevel'));

    if (!hasWlan || !hasWan || !hasRx) {
      logger.info(`[ACS] Device ${deviceId} is missing key parameters (WLAN:${hasWlan}, WAN:${hasWan}, RX:${hasRx}). Queuing bootstrap parameter fetches.`);
      
      const isTr181 = Object.keys(currentParams).some(k => k.startsWith('Device.'));
      const groups = [];

      if (isTr181) {
        // TR-181 (Modern ONUs) - query as safe individual tasks
        groups.push(['Device.DeviceInfo.ModelName', 'Device.DeviceInfo.SoftwareVersion', 'Device.DeviceInfo.HardwareVersion', 'Device.DeviceInfo.UpTime']);
        groups.push(['Device.WiFi.SSID.1.SSID']);
        groups.push(['Device.WiFi.AccessPoint.1.SSIDReference']);
        groups.push(['Device.WiFi.SSID.2.SSID']);
        groups.push(['Device.WiFi.AccessPoint.2.SSIDReference']);
        groups.push(['Device.PPP.Interface.1.Username']);
        groups.push(['Device.PPP.Interface.1.ExternalIPAddress']);
        groups.push(['Device.XPON.Interface.1.Stats.RXPower']);
        groups.push(['Device.Optical.Interface.1.OpticalSignalLevel']);
        groups.push(['Device.WiFi.AccessPoint.1.AssociatedDeviceNumberOfEntries', 'Device.WiFi.AccessPoint.2.AssociatedDeviceNumberOfEntries', 'Device.Hosts.HostNumberOfEntries']);
      } else {
        // TR-098 (ZTE, Huawei, etc.) - query as safe individual tasks to prevent single-unsupported-path failure
        // Group 1: Basic Info (guaranteed to succeed)
        groups.push(['InternetGatewayDevice.DeviceInfo.ModelName', 'InternetGatewayDevice.DeviceInfo.SoftwareVersion', 'InternetGatewayDevice.DeviceInfo.HardwareVersion', 'InternetGatewayDevice.DeviceInfo.UpTime']);
        
        // WLAN 2.4G
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID']);
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase']);
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase']);
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey']);
        
        // WLAN 5G (fails on 2.4G-only ONUs, but in its own task it doesn't affect 2.4G)
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID']);
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase']);
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.PreSharedKey.1.KeyPassphrase']);
        groups.push(['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.PreSharedKey.1.PreSharedKey']);
        
        // WAN / PPPoE (Extended indexes to check common interfaces only)
        // CIOT ONU hanya support max 3 WAN connections, reduce loop dari 5 ke 3
        for (let connIdx = 1; connIdx <= 3; connIdx++) {
          for (let pppIdx = 1; pppIdx <= 2; pppIdx++) {
            groups.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${connIdx}.WANPPPConnection.${pppIdx}.Username`]);
            groups.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${connIdx}.WANPPPConnection.${pppIdx}.ExternalIPAddress`]);
            groups.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${connIdx}.WANPPPConnection.${pppIdx}.ConnectionType`]);
            groups.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${connIdx}.WANPPPConnection.${pppIdx}.Uptime`]);
          }
        }
        
        // Optical RX Power — Standard paths
        groups.push(['InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_HW_OpticalSignal.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_GponInterfaceConfig.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_GponInterfaceConfig.RxPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig.RxPower']);
        // ZTE vendor paths
        groups.push(['InternetGatewayDevice.WANDevice.1.X_ZTE_GponInterfaceConfig.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_ZTE_GponInterfaceConfig.RxPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_ZTE_OpticalSignal.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.X_ZTE_OpticalSignal.RxPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig.RXPower']);
        // Huawei vendor paths
        groups.push(['InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_HW_GponInterfaceConfig.RxPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANOAM.RXPower']);
        // FiberHome vendor paths
        groups.push(['InternetGatewayDevice.WANDevice.1.X_FH_GponInterfaceConfig.RXPower']);
        // China Mobile (CMCC) vendor paths
        groups.push(['InternetGatewayDevice.WANDevice.1.X_CMCC_EponInterfaceConfig.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_CMCC_GponInterfaceConfig.RXPower']);
        // China Telecom (CT) vendor paths
        groups.push(['InternetGatewayDevice.WANDevice.1.X_CT-COM_EponInterfaceConfig.RXPower']);
        groups.push(['InternetGatewayDevice.WANDevice.1.X_CT-COM_GponInterfaceConfig.RXPower']);
        // China Unicom (CU) vendor paths
        groups.push(['InternetGatewayDevice.WANDevice.1.X_CU_WANEPONInterfaceConfig.OpticalTransceiver.RXPower']);
        
        // Active associations/client lists will be refreshed via object enumeration to avoid 9005 faults.
      }

      // Add 'bootstrapped' tag to prevent infinite bootstrap loops
      if (!tags.includes('bootstrapped')) {
        tags.push('bootstrapped');
        const now = nowLocal();
        db.prepare('UPDATE acs_devices SET tags = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(tags), now, deviceId);
      }

      const now = nowLocal();
      for (const group of groups) {
        const payloadStr = JSON.stringify({ parameterNames: group });
        db.prepare(
          `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
           VALUES (?, 'getParameterValues', ?, 'pending', ?, ?)`
        ).run(deviceId, payloadStr, now, now);
      }

      const refreshObjects = isTr181
        ? [
            'Device.Hosts.Host',
            'Device.WiFi.AccessPoint.1.AssociatedDevice'
          ]
        : [
            'InternetGatewayDevice.LANDevice.1.Hosts.Host',
            'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.AssociatedDevice'
          ];
      for (const objectName of refreshObjects) {
        db.prepare(
          `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
           VALUES (?, 'refreshObject', ?, 'pending', ?, ?)`
        ).run(deviceId, JSON.stringify({ objectName }), now, now);
      }

      // Queue task to configure Periodic Inform (300 seconds)
      const informPvs = [];
      if (isTr181) {
        informPvs.push(['Device.ManagementServer.PeriodicInformEnable', 'true', 'xsd:boolean']);
        informPvs.push(['Device.ManagementServer.PeriodicInformInterval', '300', 'xsd:unsignedInt']);
      } else {
        informPvs.push(['InternetGatewayDevice.ManagementServer.PeriodicInformEnable', 'true', 'xsd:boolean']);
        informPvs.push(['InternetGatewayDevice.ManagementServer.PeriodicInformInterval', '300', 'xsd:unsignedInt']);
      }
      db.prepare(
        `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
         VALUES (?, 'setParameterValues', ?, 'pending', ?, ?)`
      ).run(deviceId, JSON.stringify({ parameterValues: informPvs }), now, now);
    }
  } catch (err) {
    logger.error(`[ACS] Error in queueBootstrapTasksIfNeeded for ${deviceId}: ${err.message}`);
  }
}

function queueRealtimeMonitoringTasks(deviceId, currentParams) {
  if (!isBuiltinAcsEnabled()) return;
  try {
    const pending = db.prepare("SELECT COUNT(*) as c FROM acs_tasks WHERE device_id = ? AND name IN ('getParameterValues','getParameterNames','refreshObject') AND status IN ('pending','in_progress')").get(deviceId);
    if (pending && pending.c > 0) return;

    const lastDone = db.prepare("SELECT updated_at FROM acs_tasks WHERE device_id = ? AND name IN ('getParameterValues','getParameterNames','refreshObject') AND status = 'completed' ORDER BY updated_at DESC LIMIT 1").get(deviceId);
    if (lastDone && lastDone.updated_at) {
      const diffMs = Date.now() - new Date(lastDone.updated_at).getTime();
      if (diffMs < 60_000) return;
    }

    const isTr181 = Object.keys(currentParams || {}).some(k => String(k).startsWith('Device.'));
    const now = nowLocal();
    
    // FIX for Error 9005: Only queue tasks for objects that exist in device params
    // Some devices (e.g. ZTE GM220-S XPON) don't support LANDevice/WiFi
    const refreshObjects = [];
    
    if (isTr181) {
      if (currentParams?.['Device.Hosts.Host']) {
        refreshObjects.push('Device.Hosts.Host');
      }
      if (currentParams?.['Device.WiFi.AccessPoint.1.AssociatedDevice']) {
        refreshObjects.push('Device.WiFi.AccessPoint.1.AssociatedDevice');
      }
    } else {
      if (currentParams?.['InternetGatewayDevice.LANDevice.1.Hosts.Host']) {
        refreshObjects.push('InternetGatewayDevice.LANDevice.1.Hosts.Host');
      }
      if (currentParams?.['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.AssociatedDevice']) {
        refreshObjects.push('InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.AssociatedDevice');
      }
    }
    
    for (const objectName of refreshObjects) {
      db.prepare(
        `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
         VALUES (?, 'refreshObject', ?, 'pending', ?, ?)`
      ).run(deviceId, JSON.stringify({ objectName }), now, now);
    }
  } catch (err) {
    logger.error(`[ACS] Error in queueRealtimeMonitoringTasks for ${deviceId}: ${err.message}`);
  }
}

/**
 * Get the next pending task for a device.
 */
function getNextPendingTask(deviceId) {
  // Task basi tidak pernah diserahkan ke modem.
  expireStaleBuiltinTasks({ deviceId });
  return db.prepare(
    `SELECT * FROM acs_tasks
     WHERE device_id = ? AND status = 'pending'
     ORDER BY id ASC LIMIT 1`
  ).get(deviceId) || null;
}

function getTaskById(taskId) {
  return db.prepare(
    `SELECT * FROM acs_tasks WHERE id = ? LIMIT 1`
  ).get(taskId) || null;
}

function applyTemplateVariables(value, templateVars) {
  const vars = templateVars && typeof templateVars === 'object' ? templateVars : {};
  if (Array.isArray(value)) {
    return value.map(item => applyTemplateVariables(item, vars));
  }
  if (value && typeof value === 'object') {
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      next[k] = applyTemplateVariables(v, vars);
    }
    return next;
  }
  if (typeof value !== 'string' || !value.includes('{{')) return value;
  return value.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    if (!(key in vars)) return match;
    const resolved = vars[key];
    return resolved == null ? '' : String(resolved);
  });
}

function enqueueFollowupTasks(deviceId, followupTasks, templateVars) {
  if (!isBuiltinAcsEnabled()) return 0;
  if (!deviceId || !Array.isArray(followupTasks) || followupTasks.length === 0) return 0;
  const now = nowLocal();
  const insertTask = db.prepare(
    `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?)`
  );
  let created = 0;

  for (const spec of followupTasks) {
    if (!spec || typeof spec !== 'object') continue;
    const taskName = String(spec.name || '').trim();
    if (!taskName) continue;

    const rawPayload = (spec.payload && typeof spec.payload === 'object' && !Array.isArray(spec.payload))
      ? spec.payload
      : Object.fromEntries(Object.entries(spec).filter(([key]) => key !== 'name'));
    const hydratedPayload = applyTemplateVariables(rawPayload, templateVars);

    if (spec.instanceVariable && !hydratedPayload.instanceVariable) {
      hydratedPayload.instanceVariable = spec.instanceVariable;
    }
    if (templateVars && typeof templateVars === 'object' && Object.keys(templateVars).length > 0) {
      hydratedPayload.templateVars = {
        ...(hydratedPayload.templateVars && typeof hydratedPayload.templateVars === 'object' ? hydratedPayload.templateVars : {}),
        ...templateVars
      };
    }

    insertTask.run(deviceId, taskName, JSON.stringify(hydratedPayload), now, now);
    created += 1;
  }

  return created;
}

/**
 * Mark a task as completed.
 */
function completeTask(taskId, result) {
  const now = nowLocal();
  // Task yang sudah kedaluwarsa/dibatalkan tidak hidup lagi oleh
  // respons terlambat.
  db.prepare(
    `UPDATE acs_tasks SET status = 'completed', result = ?, updated_at = ?
     WHERE id = ? AND status IN ('pending','in_progress')`
  ).run(result ? JSON.stringify(result) : null, now, taskId);
}

/**
 * Mark a task as failed.
 */
function failTask(taskId, error) {
  const now = nowLocal();
  db.prepare(
    `UPDATE acs_tasks SET status = 'failed', result = ?, retry_count = retry_count + 1, updated_at = ?
     WHERE id = ? AND status IN ('pending','in_progress')`
  ).run(error ? JSON.stringify(error) : null, now, taskId);
}

function shouldThrottleFaultLog(deviceId, fault, taskName, payload) {
  const normalizedPayload = String(payload || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  const key = [
    String(deviceId || '-'),
    String(fault?.faultCode || '-'),
    String(taskName || '-'),
    normalizedPayload
  ].join('|');
  const now = Date.now();
  const lastSeen = recentFaultLogs.get(key) || 0;
  recentFaultLogs.set(key, now);
  return !!lastSeen && (now - lastSeen) < 10 * 60 * 1000;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  TASK → SOAP BUILDER
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Build the SOAP request for a given task.
 * Returns the SOAP XML string or null if the task type is unknown.
 */
function buildTaskSoap(cwmpId, task) {
  let payload = {};
  try { payload = JSON.parse(task.payload || '{}'); } catch (_) { /* empty */ }

  switch (task.name) {
    case 'reboot':
      return buildReboot(cwmpId);

    case 'factoryReset':
      return buildFactoryReset(cwmpId);

    case 'setParameterValues': {
      const pvs = payload.parameterValues || payload.values || [];
      if (!Array.isArray(pvs) || pvs.length === 0) return null;
      return buildSetParameterValues(cwmpId, pvs);
    }

    case 'getParameterValues': {
      const names = payload.parameterNames || payload.names || [];
      if (!Array.isArray(names) || names.length === 0) return null;
      return buildGetParameterValues(cwmpId, names);
    }

    case 'getParameterNames': {
      const objName = payload.objectName || payload.object || payload.parameterPath || '';
      const nextLevel = payload.nextLevel ? 1 : 0;
      if (!objName) return null;
      return buildGetParameterNames(cwmpId, objName, nextLevel);
    }

    case 'refreshObject': {
      const objName = payload.objectName || payload.object || '';
      return buildRefreshObject(cwmpId, objName);
    }

    case 'addObject': {
      const objName = payload.objectName || payload.object || '';
      if (!objName) return null;
      return buildAddObject(cwmpId, objName);
    }

    default:
      logger.warn(`[ACS] Unknown task type: ${task.name}`);
      return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  DETERMINE DEVICE ID
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Build the canonical device ID from DeviceId fields.
 * Format: {OUI}-{ProductClass}-{SerialNumber}
 */
function buildDeviceId(deviceInfo) {
  const oui = (deviceInfo.OUI || '000000').trim();
  const pc = (deviceInfo.ProductClass || '').trim();
  const sn = (deviceInfo.SerialNumber || '').trim();
  if (pc) {
    return `${oui}-${pc}-${sn}`;
  }
  return `${oui}-${sn}`;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  MAIN CWMP REQUEST HANDLER
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Express handler for POST /acs
 *
 * Must be mounted with:
 *   app.post('/acs', express.raw({ type: ['text/xml', 'application/soap+xml', 'application/xml'] }), handleCwmpRequest);
 */
let lastDisabledCancelAt = 0;
const handleCwmpRequest = async (req, res) => {
  // ACS bawaan mati (Imam memakai ACS Rust eksternal): endpoint
  // CWMP dianggap tidak ada, Inform tidak diproses sama sekali.
  // Task pending lama dibatalkan (dithrottle) agar tidak terkirim
  // belakangan bila bawaan dihidupkan lagi.
  if (!isBuiltinAcsEnabled()) {
    if (Date.now() - lastDisabledCancelAt > 60_000) {
      lastDisabledCancelAt = Date.now();
      cancelPendingBuiltinTasks();
    }
    return res.status(404).set('Content-Type', 'text/plain; charset=utf-8').send('Not Found');
  }
  try {
    // Get body as string
    let body = '';
    if (Buffer.isBuffer(req.body)) {
      body = req.body.toString('utf-8');
    } else if (typeof req.body === 'string') {
      body = req.body;
    } else if (req.body) {
      body = String(req.body);
    }

    // IP CPE hanya dari socket peer. X-Forwarded-For kiriman
    // klien tidak dipercaya (bisa memalsukan identitas perangkat
    // untuk inferensi sesi/task).
    const cpeIp = normalizePeerIp(
      req.socket?.remoteAddress || req.connection?.remoteAddress || '');
    if (!acsRateLimitAllow(cpeIp)) {
      return res.status(429).set('Content-Type', 'text/plain; charset=utf-8')
        .set('Retry-After', '60').send('Too Many Requests');
    }

    // Get or create session
    const { sid, session } = getOrCreateSession(req, res);

    // ── EMPTY POST (step 2 or 3) ───────────────────────────────────────────
    if (!body || body.trim().length === 0) {
      return handleEmptyPost(session, sid, res, cpeIp);
    }

    // ── INFORM ─────────────────────────────────────────────────────────────
    if (hasCwmpMethod(body, 'Inform')) {
      return handleInform(body, session, sid, cpeIp, res);
    }

    // ── RESPONSE TO A TASK ─────────────────────────────────────────────────
    // Check for known response types
    if (hasCwmpMethod(body, 'SetParameterValuesResponse')) {
      return handleTaskResponse(body, session, sid, 'setParameterValues', res, cpeIp);
    }
    if (hasCwmpMethod(body, 'RebootResponse')) {
      return handleTaskResponse(body, session, sid, 'reboot', res, cpeIp);
    }
    if (hasCwmpMethod(body, 'FactoryResetResponse')) {
      return handleTaskResponse(body, session, sid, 'factoryReset', res, cpeIp);
    }
    if (hasCwmpMethod(body, 'GetParameterValuesResponse')) {
      return handleGetParameterValuesResponse(body, session, sid, res, cpeIp);
    }
    if (hasCwmpMethod(body, 'GetParameterNamesResponse')) {
      return handleGetParameterNamesResponse(body, session, sid, res, cpeIp);
    }
    if (hasCwmpMethod(body, 'AddObjectResponse')) {
      return handleAddObjectResponse(body, session, sid, res, cpeIp);
    }

    // ── FAULT ──────────────────────────────────────────────────────────────
    const fault = parseFault(body);
    if (fault) {
      return handleFault(fault, session, sid, res, cpeIp);
    }

    // ── UNKNOWN / UNRECOGNIZED ─────────────────────────────────────────────
    // Treat as empty post (next task or 204)
    logger.debug(`[ACS] Unrecognized SOAP body from session ${sid.substring(0, 8)}, treating as empty`);
    return handleEmptyPost(session, sid, res, cpeIp);

  } catch (err) {
    logger.error(`[ACS] Error handling CWMP request: ${err.message}`);
    res.status(500).set('Content-Type', 'text/xml; charset=utf-8').send('');
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
//  HANDLER: Inform
// ═══════════════════════════════════════════════════════════════════════════════

function handleInform(body, session, sid, cpeIp, res) {
  const cwmpId = extractCwmpId(body);
  const deviceInfo = parseDeviceId(body);

  if (!deviceInfo || !deviceInfo.SerialNumber) {
    logger.warn(`[ACS] Inform received but could not parse DeviceId`);
    return sendSoapResponse(res, buildInformResponse(cwmpId));
  }

  const deviceId = buildDeviceId(deviceInfo);
  const params = parseParameterValues(body);

  logger.info(`[ACS] Inform from ${deviceId} (${deviceInfo.Manufacturer} ${deviceInfo.ProductClass}) IP=${cpeIp}`);

  let knownRow = null;
  try {
    knownRow = db.prepare(
      'SELECT id, ip_address, connection_request_url FROM acs_devices WHERE id = ?'
    ).get(deviceId) || null;
  } catch (_) { knownRow = null; }
  const knownDevice = Boolean(knownRow);
  // Putusan SEBELUM upsert menimpa IP/CR tersimpan.
  const trust = decideInformTrust(deviceId, cpeIp, knownRow);
  const untrustedKnown = knownDevice && !trust.trusted;
  if (untrustedKnown) {
    logger.warn(`[ACS] Inform perangkat dikenal ${deviceId} dari IP beda (${trust.reason}); task sensitif ditahan, IP/CR tersimpan tidak ditimpa.`);
  }

  // Upsert device in database
  let mergedParams = params;
  try {
    upsertDevice(deviceId, deviceInfo, params, cpeIp,
      { preserveConnection: untrustedKnown });
    const existing = db.prepare('SELECT params FROM acs_devices WHERE id = ?').get(deviceId);
    if (existing) {
      mergedParams = JSON.parse(existing.params || '{}');
    }
  } catch (err) {
    logger.error(`[ACS] Failed to upsert device ${deviceId}: ${err.message}`);
  }

  // Queue bootstrap parameter fetch if needed. Inform tak
  // tepercaya tidak menumpuk task baru untuk perangkat itu.
  if (!untrustedKnown) {
    queueBootstrapTasksIfNeeded(deviceId, mergedParams);
    queueRealtimeMonitoringTasks(deviceId, mergedParams);
  }

  if (!untrustedKnown && cpeIp && !isLoopbackIp(cpeIp)) {
    lastDeviceByIp.set(String(cpeIp), { deviceId, ts: Date.now() });
    if (lastDeviceByIp.size > 5000) {
      const now = Date.now();
      for (const [k, v] of lastDeviceByIp.entries()) {
        if (!v || (now - (v.ts || 0)) > 10 * 60 * 1000) lastDeviceByIp.delete(k);
      }
    }
  }

  // IP tepercaya hanya diperbarui Inform tepercaya / perangkat
  // baru (jangkar awal; task sensitif sesi pertama tetap ditahan
  // firstInform). Sesi CR yang terpakai dikonsumsi agar jendelanya
  // tidak dipakai ulang Inform lain.
  if (!untrustedKnown && trust.peer) {
    trustedInformIpByDevice.set(deviceId, trust.peer);
  }
  if (trust.reason === 'connection-request') {
    connectionRequestAtByDevice.delete(deviceId);
  }

  // Update session
  session.deviceId = deviceId;
  session.firstInform = !knownDevice;
  session.sensitiveHeld = untrustedKnown;
  session.informIp = trust.peer || '';
  session.trustReason = trust.reason;
  session.step = 'informed';
  session.currentTaskId = null;
  session.lastActivity = Date.now();

  return sendSoapResponse(res, buildInformResponse(cwmpId));
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HANDLER: Empty POST (check task queue)
// ═══════════════════════════════════════════════════════════════════════════════

function handleEmptyPost(session, sid, res, cpeIp = '') {
  if (!session.deviceId) {
    const ipKey = String(cpeIp || '').trim();
    // Inferensi dari IP hanya peer LAN langsung; loopback adalah
    // tunnel bersama banyak perangkat, tidak boleh menebak task.
    if (ipKey && !isLoopbackIp(ipKey)) {
      const rec = lastDeviceByIp.get(ipKey);
      if (rec && rec.deviceId && (Date.now() - (rec.ts || 0)) < SESSION_TIMEOUT_MS) {
        session.deviceId = rec.deviceId;
        session.step = 'inferred';
        session.informIp = normalizePeerIp(ipKey);
        // Sesi tebakan IP tetap dinilai terhadap jangkar perangkat:
        // IP yang menebak bukan IP Inform terakhir = sensitif tahan.
        let knownRow = null;
        try {
          knownRow = db.prepare(
            'SELECT id, ip_address, connection_request_url FROM acs_devices WHERE id = ?'
          ).get(rec.deviceId) || null;
        } catch (_) {}
        const trust = decideInformTrust(rec.deviceId, ipKey, knownRow);
        session.sensitiveHeld = Boolean(knownRow && !trust.trusted);
        session.trustReason = trust.reason;
        logger.info(`[ACS] Inferred session deviceId=${rec.deviceId} from IP=${ipKey}`);
      }
    }
    if (!session.deviceId) return res.status(204).set('Content-Type', 'text/xml; charset=utf-8').send('');
  }

  // Cookie sesi yang dipakai dari IP lain daripada Inform-nya
  // juga kehilangan hak task sensitif sesi ini.
  const peerNow = normalizePeerIp(cpeIp);
  if (peerNow && session.informIp && peerNow !== session.informIp) {
    session.sensitiveHeld = true;
    session.trustReason = 'ip-sesi-beda';
  }

  // Look for a pending task for this device. Pada Inform
  // pertama perangkat tak dikenal, dan pada Inform perangkat
  // dikenal dari IP beda tanpa sesi CR, task sensitif ditahan
  // (tetap pending) dan hanya bootstrap/baca yang diserahkan.
  let task = getNextPendingTask(session.deviceId);
  const sensitiveHeld = Boolean(session.firstInform || session.sensitiveHeld);
  if (task && sensitiveHeld && !isDeliverableOnFirstInform(task)) {
    const pending = db.prepare(
      `SELECT * FROM acs_tasks WHERE device_id = ? AND status = 'pending'
       ORDER BY id ASC LIMIT 50`).all(session.deviceId);
    task = pending.find(isDeliverableOnFirstInform) || null;
    if (!task) {
      logger.warn(`[ACS] Task sensitif untuk ${session.deviceId} ditahan (${session.firstInform ? 'Inform pertama perangkat tak dikenal' : 'IP Inform beda tanpa sesi connection-request'}).`);
    }
  }
  if (!task) {
    // No more tasks – signal end of session
    logger.debug(`[ACS] No pending tasks for ${session.deviceId}, sending 204`);
    return res.status(204).set('Content-Type', 'text/xml; charset=utf-8').send('');
  }

  // Build SOAP request for this task
  const cwmpId = String(task.id);
  const soapXml = buildTaskSoap(cwmpId, task);

  if (!soapXml) {
    // Invalid task – mark as failed and try next
    logger.warn(`[ACS] Could not build SOAP for task ${task.id} (${task.name}), marking failed`);
    failTask(task.id, { error: 'Could not build SOAP request for task' });
    return handleEmptyPost(session, sid, res, cpeIp);
  }

  // Update session – we are now waiting for the response to this task
  session.currentTaskId = task.id;
  session.step = 'task_sent';
  session.lastActivity = Date.now();

  // Mark task as in-progress (optional, keeps it 'pending' until response)
  const now = nowLocal();
  db.prepare("UPDATE acs_tasks SET status = 'in_progress', updated_at = ? WHERE id = ?")
    .run(now, task.id);

  logger.info(`[ACS] Sending task ${task.id} (${task.name}) to device ${session.deviceId}`);
  return sendSoapResponse(res, soapXml);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HANDLER: Task Responses
// ═══════════════════════════════════════════════════════════════════════════════

function handleTaskResponse(body, session, sid, taskType, res, cpeIp = '') {
  const taskId = session.currentTaskId;

  if (taskId) {
    let result = {};
    if (taskType === 'setParameterValues') {
      const status = parseSetParameterValuesResponseStatus(body);
      result = { status };
      
      // If setting parameter values succeeded, merge those values into the device's local record immediately
      if (status === '0' || status === 0 || status === '') {
        try {
          const task = db.prepare('SELECT payload FROM acs_tasks WHERE id = ?').get(taskId);
          if (task) {
            const payload = JSON.parse(task.payload || '{}');
            const pvs = payload.parameterValues || payload.values || [];
            if (Array.isArray(pvs) && pvs.length > 0) {
              const newParams = {};
              for (const pv of pvs) {
                if (pv && pv[0]) {
                  newParams[pv[0]] = pv[1];
                }
              }
              mergeDeviceParams(session.deviceId, newParams);
              logger.debug(`[ACS] Merged ${Object.keys(newParams).length} set parameters into local device record for ${session.deviceId}`);
            }
          }
        } catch (err) {
          logger.error(`[ACS] Failed to merge set parameters after task completion: ${err.message}`);
        }
      }
    } else {
      result = { status: 'ok' };
    }

    logger.info(`[ACS] Task ${taskId} (${taskType}) completed for device ${session.deviceId}`);
    completeTask(taskId, result);
  }

  session.step = 'response_received';
  session.currentTaskId = null;
  session.lastActivity = Date.now();

  // Check for next task
  return handleEmptyPost(session, sid, res, cpeIp);
}

function handleGetParameterValuesResponse(body, session, sid, res, cpeIp = '') {
  const taskId = session.currentTaskId;
  const params = parseGetParameterValuesResponse(body);

  if (taskId) {
    logger.info(`[ACS] Task ${taskId} (getParameterValues/refreshObject) completed for device ${session.deviceId} – ${Object.keys(params).length} params`);
    completeTask(taskId, params);
  }

  // Merge returned params into device record
  if (session.deviceId && Object.keys(params).length > 0) {
    try {
      mergeDeviceParams(session.deviceId, params);
    } catch (err) {
      logger.error(`[ACS] Failed to merge params for device ${session.deviceId}: ${err.message}`);
    }
  }

  session.step = 'response_received';
  session.currentTaskId = null;
  session.lastActivity = Date.now();

  return handleEmptyPost(session, sid, res, cpeIp);
}

function handleGetParameterNamesResponse(body, session, sid, res, cpeIp = '') {
  const taskId = session.currentTaskId;
  const names = parseGetParameterNamesResponse(body);

  if (taskId) {
    logger.info(`[ACS] Task ${taskId} (getParameterNames/refreshObject) completed for device ${session.deviceId} – ${names.length} names`);
    completeTask(taskId, { names });
  }

  if (taskId && session.deviceId && Array.isArray(names) && names.length > 0) {
    try {
      const taskRow = db.prepare('SELECT name, payload FROM acs_tasks WHERE id = ?').get(taskId);
      let objectName = '';
      if (taskRow && taskRow.payload) {
        try {
          const pl = JSON.parse(taskRow.payload || '{}');
          objectName = String(pl.objectName || pl.object || '');
        } catch {}
      }

      const wantedHostSuffixes = [
        '.HostName',
        '.IPAddress',
        '.MACAddress',
        '.InterfaceType',
        '.Active',
        '.LeaseTimeRemaining',
        '.RemainingLeaseTime'
      ];
      const wantedAssocSuffixes = [
        '.AssociatedDeviceMACAddress',
        '.MACAddress',
        '.IPAddress',
        '.HostName',
        '.DeviceName'
      ];
      let filtered = names;
      const obj = String(objectName || '');
      if (obj.includes('Hosts.Host')) {
        filtered = names.filter(n => wantedHostSuffixes.some(s => String(n).endsWith(s)));
      } else if (obj.includes('AssociatedDevice')) {
        filtered = names.filter(n => wantedAssocSuffixes.some(s => String(n).endsWith(s)));
      }

      const max = 200;
      if (filtered.length > max) filtered = filtered.slice(0, max);

      if (filtered.length > 0) {
        const now = nowLocal();
        const payloadStr = JSON.stringify({ parameterNames: filtered });
        db.prepare(
          `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
           VALUES (?, 'getParameterValues', ?, 'pending', ?, ?)`
        ).run(session.deviceId, payloadStr, now, now);
      }
    } catch (err) {
      logger.error(`[ACS] Failed to enqueue getParameterValues after getParameterNames for ${session.deviceId}: ${err.message}`);
    }
  }

  session.step = 'response_received';
  session.currentTaskId = null;
  session.lastActivity = Date.now();

  return handleEmptyPost(session, sid, res, cpeIp);
}

function handleAddObjectResponse(body, session, sid, res, cpeIp = '') {
  const taskId = session.currentTaskId;
  const result = parseAddObjectResponse(body);
  const taskRow = taskId ? getTaskById(taskId) : null;
  let taskPayload = {};
  try { taskPayload = JSON.parse(taskRow?.payload || '{}'); } catch (_) { taskPayload = {}; }

  if (taskId) {
    logger.info(`[ACS] Task ${taskId} (addObject) completed – instance=${result.instanceNumber}`);
    completeTask(taskId, result);
  }

  if (session.deviceId && Array.isArray(taskPayload.followup) && taskPayload.followup.length > 0) {
    const inheritedVars = taskPayload.templateVars && typeof taskPayload.templateVars === 'object'
      ? taskPayload.templateVars
      : {};
    const instanceVarName = String(taskPayload.instanceVariable || taskPayload.instanceVar || 'instanceNumber').trim();
    const nextVars = { ...inheritedVars };
    if (instanceVarName && result.instanceNumber != null && result.instanceNumber !== '') {
      nextVars[instanceVarName] = String(result.instanceNumber);
    }

    const created = enqueueFollowupTasks(session.deviceId, taskPayload.followup, nextVars);
    if (created > 0) {
      logger.info(`[ACS] Enqueued ${created} follow-up task(s) after addObject for ${session.deviceId}`);
    }
  }

  session.step = 'response_received';
  session.currentTaskId = null;
  session.lastActivity = Date.now();

  return handleEmptyPost(session, sid, res, cpeIp);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HANDLER: SOAP Fault
// ═══════════════════════════════════════════════════════════════════════════════

function handleFault(fault, session, sid, res, cpeIp = '') {
  const taskId = session.currentTaskId;

  try {
    let taskInfo = '';
    let taskName = '';
    let taskPayload = '';
    if (taskId) {
      const row = db.prepare('SELECT name, payload FROM acs_tasks WHERE id = ?').get(taskId);
      if (row) {
        taskName = String(row.name || '');
        taskPayload = String(row.payload || '');
        taskInfo = ` task=${taskName} payload=${taskPayload.substring(0, 500)}`;
      }
    }
    const det = fault.detail ? String(fault.detail).replace(/\s+/g, ' ').trim().slice(0, 500) : '';
    const repeated = shouldThrottleFaultLog(session.deviceId, fault, taskName, taskPayload);
    const message = `[ACS] SOAP Fault from device ${session.deviceId}: code=${fault.faultCode} string=${fault.faultString}${det ? ' detail=' + det : ''}${taskInfo}`;
    if (repeated) logger.debug(`${message} (repeat suppressed)`);
    else logger.warn(message);
  } catch (e) {
    logger.warn(`[ACS] SOAP Fault from device ${session.deviceId}: code=${fault.faultCode} string=${fault.faultString}`);
  }

  if (taskId) {
    failTask(taskId, fault);
  }

  session.step = 'response_received';
  session.currentTaskId = null;
  session.lastActivity = Date.now();

  // Try next task
  return handleEmptyPost(session, sid, res, cpeIp);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

function sendSoapResponse(res, soapXml) {
  res.status(200)
    .set('Content-Type', 'text/xml; charset=utf-8')
    .set('SOAPAction', '')
    .send(soapXml);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  CONNECTION REQUEST TRIGGER
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Send an HTTP GET to the CPE's ConnectionRequestURL to trigger a new session.
 * Fire-and-forget. Supports Basic Auth.
 *
 * @param {string} deviceId
 * @returns {Promise<{success:boolean, message:string}>}
 */
const activeTriggers = new Map();
const lastTriggerTimes = new Map();

async function triggerConnectionRequest(deviceId) {
  if (!isBuiltinAcsEnabled()) {
    return { success: false, message: 'ACS bawaan nonaktif; connection request tidak dikirim.' };
  }
  if (activeTriggers.has(deviceId)) {
    clearTimeout(activeTriggers.get(deviceId));
  }

  return new Promise((resolve) => {
    const timeoutObj = setTimeout(async () => {
      activeTriggers.delete(deviceId);

      const lastTime = lastTriggerTimes.get(deviceId) || 0;
      if (Date.now() - lastTime < 3000) {
        logger.debug(`[ACS] Connection request to ${deviceId} throttled (already sent within 3s)`);
        resolve({ success: true, message: 'Throttled' });
        return;
      }

      lastTriggerTimes.set(deviceId, Date.now());

      try {
        const res = await performConnectionRequest(deviceId);
        resolve(res);
      } catch (err) {
        resolve({ success: false, message: err.message });
      }
    }, 1000); // 1-second debounce window

    activeTriggers.set(deviceId, timeoutObj);
  });
}

function parseWwwAuthenticate(header) {
  const params = {};
  const cleanHeader = header.replace(/^Digest\s+/i, '');
  const parts = cleanHeader.split(/,\s*/);
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx > 0) {
      const key = part.substring(0, eqIdx).trim();
      let val = part.substring(eqIdx + 1).trim();
      if (val.startsWith('"') && val.endsWith('"')) {
        val = val.substring(1, val.length - 1);
      }
      params[key] = val;
    }
  }
  return params;
}

function buildDigestAuthorization(method, uri, authParams, username, password) {
  const realm = authParams.realm;
  const nonce = authParams.nonce;
  const opaque = authParams.opaque;
  const qop = authParams.qop;
  
  const ha1 = crypto.createHash('md5').update(`${username}:${realm}:${password}`).digest('hex');
  const ha2 = crypto.createHash('md5').update(`${method}:${uri}`).digest('hex');
  
  let authHeader = `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}"`;
  
  if (qop) {
    const nc = '00000001';
    const cnonce = crypto.randomBytes(8).toString('hex');
    const response = crypto.createHash('md5').update(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`).digest('hex');
    authHeader += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
  } else {
    const response = crypto.createHash('md5').update(`${ha1}:${nonce}:${ha2}`).digest('hex');
    authHeader += `, response="${response}"`;
  }
  
  if (opaque) {
    authHeader += `, opaque="${opaque}"`;
  }
  
  return authHeader;
}

async function performConnectionRequest(deviceId) {
  try {
    const device = db.prepare('SELECT * FROM acs_devices WHERE id = ?').get(deviceId);
    if (!device) {
      return { success: false, message: `Device ${deviceId} not found` };
    }

    const crUrl = device.connection_request_url;
    if (!crUrl) {
      return { success: false, message: `No ConnectionRequestURL for device ${deviceId}` };
    }
    if (!isSafeConnectionRequestUrl(crUrl)) {
      logger.warn(`[ACS] Connection request ke ${deviceId} ditolak: URL tidak aman.`);
      return { success: false, message: 'ConnectionRequestURL tidak aman (loopback/link-local/metadata/non-http/DNS ditolak).' };
    }

    logger.info(`[ACS] Triggering connection request to ${deviceId} → ${crUrl}`);

    const url = new URL(crUrl);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      timeout: 10000,
      rejectUnauthorized: false, // Self-signed certs on CPE devices
    };

    const crUser = device.connection_request_user || '';
    const crPass = device.connection_request_pass || '';

    // Initialize with Basic Auth
    if (crUser) {
      options.auth = `${crUser}:${crPass}`;
    }

    return new Promise((resolve) => {
      const executeRequest = (authHeader = null) => {
        const reqOptions = { ...options };
        if (authHeader) {
          delete reqOptions.auth;
          reqOptions.headers = reqOptions.headers || {};
          reqOptions.headers['Authorization'] = authHeader;
        }

        const req = transport.request(reqOptions, (resp) => {
          resp.resume();
          logger.info(`[ACS] Connection request to ${deviceId} returned HTTP ${resp.statusCode}`);

          if (resp.statusCode === 401 && resp.headers['www-authenticate'] && crUser && !authHeader) {
            const wwwAuth = resp.headers['www-authenticate'];
            logger.info(`[ACS] Got 401 challenge from ${deviceId}, retrying with Digest Auth`);
            try {
              const authParams = parseWwwAuthenticate(wwwAuth);
              const digestHeader = buildDigestAuthorization('GET', options.path, authParams, crUser, crPass);
              executeRequest(digestHeader);
            } catch (err) {
              logger.error(`[ACS] Failed to construct Digest Auth: ${err.message}`);
              resolve({ success: false, message: `Digest Auth failure: ${err.message}` });
            }
            return;
          }

          // CR benar-benar sampai perangkat tersimpan: Inform
          // berikutnya dalam jendela pendek adalah sesi CR, sah
          // menerima task sensitif walau IP/NAT modem berubah.
          if (resp.statusCode < 400) markConnectionRequestSession(deviceId);
          resolve({ success: resp.statusCode < 400, message: `Connection request completed with HTTP ${resp.statusCode}` });
        });

        req.on('error', (err) => {
          logger.warn(`[ACS] Connection request to ${deviceId} failed: ${err.message}`);
          resolve({ success: false, message: `Connection request failed: ${err.message}` });
        });

        req.on('timeout', () => {
          req.destroy();
          logger.warn(`[ACS] Connection request to ${deviceId} timed out`);
          resolve({ success: false, message: 'Connection request timed out' });
        });

        req.end();
      };

      // Start first connection request attempt
      executeRequest();
    });
  } catch (err) {
    logger.error(`[ACS] Connection request error for ${deviceId}: ${err.message}`);
    return { success: false, message: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  PUBLIC API: Query Devices & Create Tasks
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Query acs_devices with optional filtering.
 *
 * @param {Object} [query]  – Flat object of column → value filters (AND logic).
 *                            Special keys: 'search' (fuzzy across SN/manufacturer/product_class)
 * @param {string} [projection] – Comma-separated column names to select (default: '*')
 * @returns {Array}
 */
function getBuiltinDevices(query, projection) {
  // Bawaan mati: perangkat local lama tidak ditampilkan.
  if (!isBuiltinAcsEnabled()) return [];
  try {
    let cols = '*';
    if (projection) {
      const allowed = new Set([
        'id', 'serial_number', 'manufacturer', 'product_class', 'oui',
        'software_version', 'hardware_version', 'ip_address',
        'connection_request_url', 'connection_request_user', 'connection_request_pass',
        'tags', 'params', 'last_inform', 'created_at', 'updated_at'
      ]);
      const requested = projection.split(',').map(c => c.trim()).filter(c => allowed.has(c));
      if (requested.length > 0) cols = requested.join(', ');
    }

    let sql = `SELECT ${cols} FROM acs_devices`;
    const conditions = [];
    const values = [];

    if (query && typeof query === 'object') {
      for (const [key, val] of Object.entries(query)) {
        if (key === 'search' && val) {
          conditions.push(
            `(serial_number LIKE ? OR manufacturer LIKE ? OR product_class LIKE ? OR id LIKE ?)`
          );
          const like = `%${val}%`;
          values.push(like, like, like, like);
        } else if (key === 'tags' && val) {
          conditions.push(`tags LIKE ?`);
          values.push(`%${val}%`);
        } else if (['id', 'serial_number', 'manufacturer', 'product_class', 'oui', 'ip_address'].includes(key)) {
          conditions.push(`${key} = ?`);
          values.push(val);
        }
      }
    }

    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }
    sql += ' ORDER BY last_inform DESC';

    const rows = db.prepare(sql).all(...values);

    // Parse JSON fields
    return rows.map(row => {
      try { row.tags = JSON.parse(row.tags || '[]'); } catch (_) { row.tags = []; }
      try { row.params = JSON.parse(row.params || '{}'); } catch (_) { row.params = {}; }
      return row;
    });
  } catch (err) {
    logger.error(`[ACS] getBuiltinDevices error: ${err.message}`);
    return [];
  }
}

/**
 * Get a single device by its canonical ID.
 *
 * @param {string} deviceId
 * @returns {Object|null}
 */
function getBuiltinDevice(deviceId) {
  if (!isBuiltinAcsEnabled()) return null;
  try {
    const row = db.prepare('SELECT * FROM acs_devices WHERE id = ?').get(deviceId);
    if (!row) return null;
    try { row.tags = JSON.parse(row.tags || '[]'); } catch (_) { row.tags = []; }
    try { row.params = JSON.parse(row.params || '{}'); } catch (_) { row.params = {}; }
    return row;
  } catch (err) {
    logger.error(`[ACS] getBuiltinDevice error: ${err.message}`);
    return null;
  }
}

/**
 * Create a new task for a device and trigger a connection request.
 *
 * @param {string}  deviceId  – acs_devices.id
 * @param {string}  taskName  – reboot | setParameterValues | getParameterValues | refreshObject | factoryReset | addObject
 * @param {Object}  payload   – Task-specific data
 * @returns {{ success: boolean, taskId?: number, message?: string }}
 */
function createBuiltinTask(deviceId, taskName, payload) {
  if (!isBuiltinAcsEnabled()) {
    return { success: false, message: 'ACS bawaan nonaktif; task tidak dibuat. Gunakan ACS eksternal.' };
  }
  try {
    expireStaleBuiltinTasks({ deviceId });
    const now = nowLocal();
    const payloadStr = JSON.stringify(payload || {});

    const info = db.prepare(
      `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`
    ).run(deviceId, taskName, payloadStr, now, now);

    const taskId = Number(info.lastInsertRowid);

    logger.info(`[ACS] Task ${taskId} (${taskName}) created for device ${deviceId}`);

    // Fire-and-forget connection request to wake up the CPE
    triggerConnectionRequest(deviceId).catch(err => {
      logger.warn(`[ACS] Failed to trigger connection request for ${deviceId}: ${err.message}`);
    });

    return { success: true, taskId, message: `Task ${taskName} created` };
  } catch (err) {
    logger.error(`[ACS] createBuiltinTask error: ${err.message}`);
    return { success: false, message: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

module.exports = {
  handleCwmpRequest,
  triggerConnectionRequest,
  getBuiltinDevices,
  getBuiltinDevice,
  createBuiltinTask,
  isBuiltinAcsEnabled,
  expireStaleBuiltinTasks,
  cancelPendingBuiltinTasks,
  ACS_TASK_TTL_MS,
  _internals: {
    isBuiltinAcsEnabled,
    isSafeConnectionRequestUrl,
    isDeliverableOnFirstInform,
    isAcsTaskExpired,
    parseAcsTaskTime,
    acsRateLimitAllow,
    _resetAcsRateLimitForTest: () => acsRateBuckets.clear(),
    normalizePeerIp,
    isLoopbackIp,
    decideInformTrust,
    markConnectionRequestSession,
    CR_SESSION_WINDOW_MS,
    _resetInformTrustForTest: () => {
      trustedInformIpByDevice.clear();
      connectionRequestAtByDevice.clear();
      lastDeviceByIp.clear();
      sessions.clear();
    }
  }
};
