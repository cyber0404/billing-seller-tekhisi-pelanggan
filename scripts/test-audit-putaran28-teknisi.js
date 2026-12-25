'use strict';
/* Audit putaran 28 TEKNISI/NOTIFIKASI KRITIS.
   Temuan: payload monitorEventId/monitorDedupeKey/monitorType
   tidak ada di PAYLOAD_ALLOW sehingga untuk Teknisi (non-admin)
   terbuang sanitizer server, dan dedupe monitor-user:<raw>
   ber-timestamp ikut ter-scrub nominal jadi •••. Akibatnya
   AdminNotifyPoller tidak membentuk kunci klaim bersama
   TechMonitorPoller: kritis mass_offline/router_down/pon_full/
   emergency_mass/user_offline popup+riwayat DOBEL bila
   TechMonitorPoller jalan duluan (Admin duluan tertahan kunci
   riwayat lama, jadi tergantung urutan poller).
   Perbaikan: (1) tiga field monitor di PAYLOAD_ALLOW +
   identitas monitor tidak di-scrub nominal; (2) pertahanan
   kedua APK: NotificationPolicy menurunkan monitorEventId
   dari dedupe monitor:<id> untuk kunci popup/suara/riwayat/
   legacy, jadi payload hilang (server lama/held lama) pun
   tetap tepat sekali.
   Fungsional: presentForRole teknisi + simulasi klaim dua
   poller dua urutan (cermin persis rumus kunci Kotlin, diikat
   pemeriksaan statis). Kotlin statis, BUKAN HP asli.
   Tanpa build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
const matrix = require('../utils/notificationMatrix');
const KT = 'android-app/app/src/main/java/net/gobes/billing/service/';

// ── Cermin persis rumus kunci NotificationPolicy.kt ──────────
function monitorRawDedupe(dedupeKey, monitorDedupeKey) {
  const raw = String(monitorDedupeKey || '').trim() ||
    String(dedupeKey || '').trim().replace(/^monitor-user:/, '');
  if (/^monitor:\d+$/.test(raw)) return '';
  return raw;
}
function monitorEventIdFromDedupe(dedupeKey, monitorEventId) {
  if (monitorEventId > 0) return monitorEventId;
  const m = /^monitor:([1-9]\d*)$/.exec(String(dedupeKey || '').trim());
  if (!m) return 0;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : 0;
}
const popupKeys = (d, md, id) => {
  const raw = monitorRawDedupe(d, md);
  const eid = monitorEventIdFromDedupe(d, id);
  return [...new Set([
    ...(raw ? [`popup:monitor-event:${raw}`] : []),
    ...(eid > 0 ? [`popup:monitor:${eid}`] : [])])];
};
const voiceKeys = (d, md, id) => {
  const raw = monitorRawDedupe(d, md);
  const eid = monitorEventIdFromDedupe(d, id);
  return [...new Set([
    ...(raw ? [`voice:monitor-event:${raw}`, `voice:monitor-user:${raw}`] : []),
    ...(eid > 0 ? [`voice:monitor:${eid}`] : [])])];
};
const historyKey = (d, md, id) => {
  const raw = monitorRawDedupe(d, md);
  return raw ? `monitor-event:${raw}`
    : `popup:monitor:${monitorEventIdFromDedupe(d, id)}`;
};
const legacyHistoryKeys = (d, md, id) => {
  const raw = monitorRawDedupe(d, md);
  const eid = monitorEventIdFromDedupe(d, id);
  return [...new Set([
    historyKey(d, md, id),
    ...(raw ? [`notif:monitor-user:${raw}`, `popup:monitor-event:${raw}`] : []),
    ...(eid > 0 ? [`popup:monitor:${eid}`, `notif:monitor:${eid}`] : []),
    ...(d ? [`notif:${d}`] : [])])];
};
// Simulasi satu poller menampilkan event: cek klaim bersama +
// riwayat lama dulu (monitorAlreadyClaimed), kalah = diam;
// menang = popup 1 + riwayat 1 + klaim semua kunci popup,
// suara hanya bila belum ada kunci suara yang diklaim.
function simulateOrder(first, second) {
  const claims = new Set(), history = new Set(), voices = new Set();
  let popups = 0, histories = 0, sounds = 0;
  for (const p of [first, second]) {
    const already = popupKeys(p.d, p.md, p.id).some(k => claims.has(k)) ||
      legacyHistoryKeys(p.d, p.md, p.id).some(k => history.has(k));
    if (already) continue;
    popups++;
    history.add(historyKey(p.d, p.md, p.id)); histories++;
    for (const k of popupKeys(p.d, p.md, p.id)) claims.add(k);
    const vk = voiceKeys(p.d, p.md, p.id);
    if (vk.length && !vk.some(k => voices.has(k))) {
      for (const k of vk) voices.add(k);
      sounds++;
    }
  }
  return { popups, histories, sounds };
}
function exactlyOnce(admin, tech, label) {
  for (const [order, a, b] of [['Admin→Tech', admin, tech],
      ['Tech→Admin', tech, admin]]) {
    const r = simulateOrder(a, b);
    ok(r.popups === 1 && r.histories === 1 && r.sounds === 1,
      `${label} urutan ${order}: popup/riwayat/suara tepat sekali ` +
      `(${r.popups}/${r.histories}/${r.sounds})`);
  }
}

// ── #1 server: payload monitor teknisi utuh persis ───────────
const CASES = [
  { type: 'mass_offline', id: 42, raw: 'mass_offline:0123456789abcdef' },
  { type: 'router_down', id: 43, raw: 'router_down:pppoe:1766500000000' },
  { type: 'pon_full', id: 44, raw: 'pon_full:1:2:2026-12-24' },
  { type: 'emergency_mass', id: 45,
    raw: 'emergency_mass:550e8400-e29b-41d4-a716-446655440000' },
  { type: 'user_offline', id: 46, raw: 'user_offline:123:1766500000000' },
  { type: 'user_online', id: 47, raw: 'user_online:123:1766500000000' }
];
for (const c of CASES) {
  const isUser = c.type.startsWith('user_');
  const dedupeKey = isUser ? `monitor-user:${c.raw}` : `monitor:${c.id}`;
  const presented = matrix.presentForRole('tech', {
    id: 900 + c.id, type: c.type, severity: 'critical',
    dedupeKey, title: 'Kritis', body: 'Gangguan',
    payload: {
      monitorEventId: c.id, monitorType: c.type,
      monitorDedupeKey: c.raw,
      amount: 150000, wifiPassword: 'rahasia123', nik: '1234567890123456'
    }
  }, 7);
  ok(presented.payload.monitorEventId === c.id &&
     presented.payload.monitorType === c.type &&
     presented.payload.monitorDedupeKey === c.raw,
    `#1 teknisi ${c.type}: monitorEventId/monitorDedupeKey/monitorType utuh persis (tidak terbuang/ter-scrub)`);
  ok(presented.popup.dedupeKey === dedupeKey && presented.popup.critical === true,
    `#1 teknisi ${c.type}: popup dedupe persis + kritis`);
  ok(!('amount' in presented.payload) &&
     !('wifiPassword' in presented.payload) &&
     !('nik' in presented.payload),
    `#1 teknisi ${c.type}: nominal/rahasia/NIK tetap terbuang`);
  const admin = { d: presented.popup.dedupeKey,
    md: presented.payload.monitorDedupeKey || '',
    id: presented.payload.monitorEventId || 0 };
  const tech = { d: c.raw, md: c.raw, id: c.id };
  exactlyOnce(admin, tech, `#2 server baru ${c.type}`);
}

// Jalur langsung user_offline (notifyUserEvent): payload hanya
// monitorDedupeKey, tanpa monitorEventId/monitorType. Kunci raw
// bersama tetap harus terbentuk dari dedupe monitor-user:<raw>
// yang kini tidak ter-scrub timestamp-nya.
{
  const raw = 'user_offline:123:1766500000000';
  const presented = matrix.presentForRole('teknisi', {
    id: 946, type: 'user_offline', severity: 'warning',
    dedupeKey: `monitor-user:${raw}`, title: 'Offline', body: 'Offline',
    payload: { monitorDedupeKey: raw, customerId: 123 }
  }, 7);
  ok(presented.payload.monitorDedupeKey === raw &&
     presented.popup.dedupeKey === `monitor-user:${raw}`,
    '#1 jalur langsung user_offline: identitas raw utuh walau tanpa monitorEventId');
  exactlyOnce(
    { d: presented.popup.dedupeKey, md: presented.payload.monitorDedupeKey, id: 0 },
    { d: raw, md: raw, id: 46 },
    '#2 jalur langsung user_offline');
}

// Pengecualian scrub sempit: dedupe non-monitor tetap di-scrub
// nominal untuk teknisi, dan baris gangguan tetap tidak terlihat
// kasir/seller/kolektor (allowlist tidak membuka kategori).
{
  const p = matrix.presentForRole('tech', {
    id: 1, type: 'ticket_new', severity: 'info',
    dedupeKey: 'ticket_new:123:1766500000000',
    title: 'Tiket Rp150.000', body: 'nominal 150000',
    payload: { ticketId: 123 }
  }, 7);
  ok(p.popup.dedupeKey.includes('•••') && !p.title.includes('150.000'),
    '#1 dedupe/teks non-monitor teknisi tetap ter-scrub nominal');
  ok(['cashier', 'seller', 'collector'].every(r =>
       !matrix.roleCanSee(r, 'mass_offline', {}, 1) &&
       !matrix.roleCanSee(r, 'router_down', {}, 1)),
    '#1 gangguan tetap hanya Admin/Teknisi, bukan kasir/seller/kolektor');
  const adm = matrix.presentForRole('admin', {
    id: 942, type: 'mass_offline', severity: 'critical',
    dedupeKey: 'monitor:42', title: 'Kritis', body: 'Gangguan',
    payload: { monitorEventId: 42, monitorType: 'mass_offline',
      monitorDedupeKey: 'mass_offline:0123456789abcdef' }
  }, null);
  ok(adm.payload.monitorEventId === 42 &&
     adm.payload.monitorDedupeKey === 'mass_offline:0123456789abcdef',
    '#1 admin tidak berubah: payload monitor utuh');
}

// ── #3 pertahanan kedua APK: payload hilang, dedupe monitor:<id>
for (const c of CASES.filter(x => !x.type.startsWith('user_'))) {
  const adminStripped = { d: `monitor:${c.id}`, md: '', id: 0 };
  ok(JSON.stringify(popupKeys(adminStripped.d, '', 0)) ===
       JSON.stringify([`popup:monitor:${c.id}`]) &&
     historyKey(adminStripped.d, '', 0) === `popup:monitor:${c.id}` &&
     voiceKeys(adminStripped.d, '', 0).includes(`voice:monitor:${c.id}`),
    `#3 payload hilang ${c.type}: id diturunkan dari dedupe monitor:${c.id}`);
  exactlyOnce(adminStripped, { d: c.raw, md: c.raw, id: c.id },
    `#3 server lama/payload terbuang ${c.type}`);
}
// Bentuk tidak kanonis tidak ditebak jadi id.
for (const bad of ['monitor:0', 'monitor:042', 'monitor:', 'monitor:abc',
    'monitor:42:extra', 'monitor-user:user_offline:1:2', 'payment:42']) {
  ok(monitorEventIdFromDedupe(bad, 0) === 0,
    `#3 dedupe tidak kanonis tidak ditebak: ${bad}`);
}
ok(monitorEventIdFromDedupe('monitor:42', 99) === 99 &&
   monitorEventIdFromDedupe(' monitor:42 ', 0) === 42,
  '#3 id payload sah menang; spasi pinggir dedupe ditoleransi');

// ── #4 statis: server + Kotlin benar-benar memakai perbaikan ─
{
  const src = read('utils/notificationMatrix.js');
  const allowBlock = src.slice(src.indexOf('const PAYLOAD_ALLOW'),
    src.indexOf('const PAYLOAD_MONEY_ALLOW'));
  ok(['monitorEventId', 'monitorDedupeKey', 'monitorType']
       .every(k => allowBlock.includes(`'${k}'`)),
    '#4 PAYLOAD_ALLOW memuat monitorEventId/monitorDedupeKey/monitorType');
  ok(src.includes("k === 'monitorDedupeKey'") &&
     src.includes('/^monitor(-user)?:/'),
    '#4 identitas monitor dikecualikan dari scrub nominal (sempit)');

  const policy = read(KT + 'NotificationPolicy.kt');
  ok(policy.includes('fun monitorEventIdFromDedupe(') &&
     policy.includes('if (monitorEventId > 0) return monitorEventId') &&
     policy.includes('suffix[0] == \'0\'') &&
     policy.includes('suffix.toLongOrNull() ?: 0L'),
    '#4 APK: turunan id monitor:<id> ketat (payload menang, tanpa tebakan)');
  const uses = (policy.match(
    /val eventId = monitorEventIdFromDedupe\(dedupeKey, monitorEventId\)/g) || []).length;
  ok(uses === 4,
    `#4 APK: turunan id dipakai kunci popup+suara+riwayat+legacy (${uses}/4)`);
  for (const fn of ['monitorPopupKeys', 'monitorVoiceKeys',
      'monitorHistoryKey', 'monitorLegacyHistoryKeys',
      'monitorAlreadyClaimed']) {
    ok(policy.includes(`fun ${fn}(`), `#4 NotificationPolicy.${fn} ada`);
  }
  const adminPoller = read(KT + 'AdminNotifyPoller.kt');
  const techPoller = read(KT + 'TechMonitorPoller.kt');
  ok(adminPoller.includes(
       'NotificationPolicy.monitorPopupKeys(dedupeKey, monitorDedupeKey, monitorEventId)') &&
     adminPoller.includes('monitorHistoryKey(dedupeKey, monitorDedupeKey, monitorEventId)') &&
     adminPoller.includes('NotificationPolicy.monitorVoiceKeys(dedupeKey, monitorDedupeKey, monitorEventId)') &&
     adminPoller.includes('NotificationPolicy.monitorAlreadyClaimed('),
    '#4 AdminNotifyPoller memakai kunci bersama (termasuk cek held)');
  ok(techPoller.includes('NotificationPolicy.monitorPopupKeys(') &&
     techPoller.includes('NotificationPolicy.monitorHistoryKey(') &&
     techPoller.includes('NotificationPolicy.monitorVoiceKeys(') &&
     techPoller.includes('NotificationPolicy.monitorAlreadyClaimed('),
    '#4 TechMonitorPoller memakai kunci bersama yang sama');
  ok(adminPoller.includes('"monitorEventId", "monitorDedupeKey", "monitorType"'),
    '#4 held AdminNotify terkompaksi tetap membawa identitas monitor');
}

console.log(`\nSEMUA LULUS audit28 teknisi (${n} pemeriksaan). ` +
  'Server fungsional + simulasi klaim; Kotlin statis, belum HP asli.');
