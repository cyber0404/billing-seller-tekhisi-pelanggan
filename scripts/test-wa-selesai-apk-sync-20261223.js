'use strict';
/**
 * WA teknisi selesai — jalur APK persis (Imam 23 Des, ulangan):
 * APK offline sync ticket_complete multipart + endpoint langsung +
 * API lama + web teknisi + bot selesaiket + scanner cadangan.
 * Semua pengirim WA/Telegram fixture; TIDAK ada WA live.
 * Akar yang dijaga: retry/alreadyCompleted/sync-duplicate tidak boleh
 * menelan WA, status closed juga laporan selesai, completed_at stabil
 * untuk dedupe, whatsapp_enabled bentuk 1/'1' tidak mematikan antrean,
 * pause menahan tanpa membakar percobaan, laporan selesai tembus jam
 * tenang tetapi tetap berjeda anti-banned (tes poll sampai terkirim,
 * bukan menuntut seketika), WA putus tidak membakar percobaan tiket,
 * nomor admin legacy/app-setting terbaca.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.join(__dirname, '..');
let n = 0, failures = 0;
function ok(cond, label, extra) {
  n++;
  if (!cond) { failures++; console.error('FAIL', label, extra === undefined ? '' : JSON.stringify(extra).slice(0, 500)); }
  else console.log('ok -', label);
}

// ── Setting fixture (sebelum modul lain dimuat) ─────────────────────
const fixtureSettings = {
  whatsapp_admin_numbers: ['081200000099', '081200000098'],
  admins: [],
  admin_phone: '', company_phone: '',
  whatsapp_enabled: true,
  session_secret: 'fixture-secret-wa-selesai-apk-20261223',
  timezone: 'Asia/Jakarta',
  public_base_url: 'https://fixture.invalid',
  company_header: 'GobesNet', company_name: 'GobesNet',
  admin_username: 'admin',
  wa_guard_quiet_disabled: true, wa_send_paused: false,
  wa_guard_quiet_start: 21, wa_guard_quiet_end: 6
};
const smPath = require.resolve('../config/settingsManager');
const realSm = require(smPath);
require.cache[smPath] = { id: smPath, filename: smPath, loaded: true, exports: {
  ...realSm,
  getSetting: (key, fallback) => Object.prototype.hasOwnProperty.call(fixtureSettings, key)
    ? fixtureSettings[key] : realSm.getSetting(key, fallback),
  getSettings: () => ({ ...realSm.getSettings(), ...fixtureSettings }),
  getSettingsWithCache: () => ({ ...realSm.getSettingsWithCache(), ...fixtureSettings })
} };

const db = require('../config/database');
// Pengirim WA asli dipatch fixture SEBELUM ada kiriman apa pun.
const waService = require('../services/whatsappService');
const waServiceSent = [];
waService.sendWhatsAppMessage = async (phone, message, options = {}) => {
  waServiceSent.push({ phone, message, category: options.category, hasImage: !!options.image });
  return true;
};
const guard = require('../utils/telegramGuard');
const tgSent = [];
guard.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji-chat-wa-apk'] });
guard.__setSenderForTest(async (chatId, text) => { tgSent.push({ chatId, text }); return true; });
guard._state.lastSentByChat.clear();

const techWa = require('../services/techWaNotifyService');
const waSent = [];
techWa.__setSenderForTest(async (phone, message, imagePath, row) => {
  waSent.push({ phone, message, role: row.recipient_role, type: row.event_type });
  return true;
});

const express = require('express');
const sop = require('../utils/techSopChecklist');
const checklist = sop.SOP_CHECKLIST_ITEMS.map(label => ({ label, done: true }));
const stamp = Date.now();
const marker = 'UJI-WA-APK-' + stamp;
let techId = 0, custId = 0, custNoPhoneId = 0;
const ticketIds = [];
let server = null, base = '', techToken = '', adminToken = '';
let origPause = null, pauseExisted = false, attendanceId = 0, madeNodeModulesLink = false;
// Bot .mjs tidak membaca NODE_PATH: tautkan node_modules lokal-test
// sementara bila pohon ekspor belum punya node_modules sendiri.
try {
  const nm = path.join(root, 'node_modules');
  const localNm = path.join(root, '..', '..', 'local-test', 'node_modules');
  if (!fs.existsSync(nm) && fs.existsSync(localNm)) {
    fs.symlinkSync(localNm, nm, 'junction'); madeNodeModulesLink = true;
  }
} catch (_) {}

function jpeg() {
  // Magic JPEG + padding >1KB (server memeriksa magic + ukuran).
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048, 0x11), Buffer.from([0xff, 0xd9])]);
}
function nowText(offsetMin = 0) {
  // Teks waktu tanpa offset dianggap WIB oleh server (parseTechDateTime
  // + NOW_LOCAL Asia/Jakarta), apa pun TZ proses yang menjalankan tes.
  // Memakai jam lokal proses (mis. UTC di VM) membuat tanggal absen
  // fixture beda hari dari NOW_LOCAL() -> ATTENDANCE_REQUIRED palsu.
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(Date.now() + offsetMin * 60000));
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
function makeTicket({ customerId = custId, status = 'in_progress', prepared = false } = {}) {
  const info = db.prepare(`INSERT INTO tickets
    (customer_id, subject, message, status, technician_id, arrived_at, work_started_at, checklist_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(customerId, marker + ' internet mati', 'fixture', status, techId,
      nowText(-60), nowText(-50), JSON.stringify(checklist));
  const id = Number(info.lastInsertRowid);
  ticketIds.push(id);
  if (prepared) {
    db.prepare(`INSERT INTO tech_stock_reports
      (technician_id, ticket_id, customer_id, usage_status, source, no_material_reason,
       photo_path, photo_source, photo_is_live_camera, photo_captured_at, photo_lat, photo_lng, status, client_report_id)
      VALUES (?, ?, ?, 'none', 'fixture', 'hanya setting ulang modem fixture',
       '/uploads/tickets/fixture.jpg', 'camera', 1, ?, -6.9, 107.6, 'pending', ?)`)
      .run(techId, id, customerId, nowText(-10), marker + '-' + id);
    for (const phase of ['before', 'after', 'rx', 'speedtest']) {
      db.prepare(`INSERT INTO tech_ticket_photos
        (ticket_id, technician_id, phase, file_path, source, is_live_camera, captured_at, lat, lng, client_photo_id)
        VALUES (?, ?, ?, ?, ?, 1, ?, -6.9, 107.6, ?)`)
        .run(id, techId, phase, '/uploads/tickets/fixture-' + phase + '.jpg',
          phase === 'rx' || phase === 'speedtest' ? 'screenshot' : 'camera',
          nowText(-10), marker + '-' + id + '-' + phase);
    }
  }
  return id;
}
function waRows(ticketId) {
  return db.prepare(`SELECT * FROM tech_wa_notifications
    WHERE dedupe_key LIKE ? ORDER BY id`).all(`ticket-completed-%:${ticketId}:%`);
}
function deleteWaRows(ticketId) {
  db.prepare('DELETE FROM tech_wa_notifications WHERE dedupe_key LIKE ?')
    .run(`ticket-completed-%:${ticketId}:%`);
}
function waSentCount(ticketId) {
  return waSent.filter(m => m.message.includes('#' + ticketId)).length +
    waServiceSent.filter(m => m.message.includes('#' + ticketId)).length;
}
async function waitWaSent(ticketId, count) {
  // Antrean WA memang berjeda anti-banned (processQueue 1,5 dtk/baris
  // di jalur defaultSender, waGuard 4-6 dtk/pesan di produksi) dan
  // processQueue() yang dipanggil saat batch kick() masih jalan
  // mengembalikan {skipped:true}. Jadi tes wajib POLL sampai
  // terkirim dengan tenggat longgar, bukan menuntut terkirim
  // seketika sesudah satu processQueue().
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (waSentCount(ticketId) >= count) break;
    await techWa.processQueue().catch(() => {});
    await new Promise(r => setTimeout(r, 200));
  }
  return waSentCount(ticketId);
}
async function waitRowsSent(ticketId) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && waRows(ticketId).some(x => x.status === 'pending')) {
    await techWa.processQueue().catch(() => {});
    await new Promise(r => setTimeout(r, 200));
  }
  return waRows(ticketId);
}
function signToken(payload) {
  const b64 = s => Buffer.from(s).toString('base64url');
  const body = b64(JSON.stringify({ ...payload, exp: Date.now() + 3600e3 }));
  const sig = crypto.createHmac('sha256', fixtureSettings.session_secret).update(body).digest('base64url');
  return body + '.' + sig;
}
async function postJson(pathname, body, token) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text };
}

(async () => {
  try {
    // Pause fixture: simpan nilai asli DB fixture, paksa 0, pulihkan di akhir.
    try {
      const row = db.prepare("SELECT value FROM app_settings WHERE key='wa_guard_paused'").get();
      pauseExisted = !!row; origPause = row ? row.value : null;
      db.saveAppSetting('wa_guard_paused', 0);
    } catch (_) {}

    techId = Number(db.prepare(`INSERT INTO technicians (username, password, name, phone, area, is_active)
      VALUES (?, 'fixture-pass', 'Teknisi Uji WA', '081200000077', '', 1)`)
      .run('uji-wa-' + stamp).lastInsertRowid);
    custId = Number(db.prepare(`INSERT INTO customers (name, phone, address, area, status)
      VALUES ('Pelanggan Uji WA', '081200000199', 'Alamat fixture', '', 'active')`).run().lastInsertRowid);
    // Absen hari ini menurut jam server sendiri (NOW_LOCAL Asia/
    // Jakarta): nowText(-120) bisa jatuh kemarin bila tes jalan
    // 00.00-02.00 WIB, dan gerbang absen memang menuntut hari ini.
    attendanceId = Number(db.prepare(`INSERT INTO attendance
      (employee_type, employee_id, employee_name, check_in_time, status)
      VALUES ('technician', ?, 'Teknisi Uji WA', NOW_LOCAL(), 'checked_in')`).run(techId).lastInsertRowid);
    custNoPhoneId = Number(db.prepare(`INSERT INTO customers (name, phone, address, area, status)
      VALUES ('Pelanggan Tanpa WA', '', 'Alamat fixture', '', 'active')`).run().lastInsertRowid);

    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use((req, res, next) => {
      req.session = { isTechnician: true, techId, techName: 'Teknisi Uji WA', isAdmin: true, adminName: 'Admin Uji' };
      next();
    });
    app.use('/api/customer', require('../routes/customerAPI'));
    app.use('/tech', require('../routes/techPortal'));
    const adminPortal = require('../routes/adminPortal');
    app.use('/admin', adminPortal);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = 'http://127.0.0.1:' + server.address().port;
    techToken = signToken({ techId, name: 'Teknisi Uji WA', role: 'tech' });
    adminToken = signToken({ username: 'admin', name: 'Admin Uji', role: 'admin' });

    // ── 1. APK offline sync: ticket_complete multipart persis APK ──
    const t1 = makeTicket();
    const payload = {
      notes: 'konektor diganti, internet normal fixture',
      checklist, toolsLeft: 'tidak ada', receiverName: 'Pelanggan Uji WA', workAccepted: true,
      beforePhotoMeta: { source: 'camera', isLiveCamera: true, capturedAt: nowText(-40), lat: -6.9, lng: 107.6, accuracy: 5 },
      afterPhotoMeta: { source: 'camera', isLiveCamera: true, capturedAt: nowText(-5), lat: -6.9, lng: 107.6, accuracy: 5 },
      beforeClientPhotoId: marker + '-before', afterClientPhotoId: marker + '-after',
      rxScreenshotMeta: { source: 'screenshot', isLiveCamera: false, capturedAt: nowText(-4), lat: -6.9, lng: 107.6, accuracy: 5 },
      speedtestScreenshotMeta: { source: 'screenshot', isLiveCamera: false, capturedAt: nowText(-3), lat: -6.9, lng: 107.6, accuracy: 5 },
      rxClientPhotoId: marker + '-rx', speedtestClientPhotoId: marker + '-speed',
      clientEventId: marker + '-event', warrantyDays: 30,
      stockUsage: 'none', noMaterials: true,
      noMaterialReason: 'hanya setting ulang modem fixture',
      stockPhotoMeta: { source: 'camera', isLiveCamera: true, capturedAt: nowText(-5), lat: -6.9, lng: 107.6, accuracy: 5 },
      clientStockReportId: marker + '-stock',
      beforePhotoField: 'beforePhoto', afterPhotoField: 'afterPhoto',
      rxScreenshotField: 'rxScreenshot', speedtestScreenshotField: 'speedtestScreenshot'
    };
    const opId = marker + '-op-1';
    const syncBody = () => {
      const fd = new FormData();
      fd.append('operations', JSON.stringify([{ clientOpId: opId, type: 'ticket_complete', ticketId: t1, payload }]));
      for (const f of ['beforePhoto', 'afterPhoto', 'rxScreenshot', 'speedtestScreenshot']) {
        fd.append(f, new Blob([jpeg()], { type: 'image/jpeg' }), f + '.jpg');
      }
      return fd;
    };
    let res = await fetch(base + '/api/customer/app/tech/sync', {
      method: 'POST', headers: { authorization: 'Bearer ' + techToken }, body: syncBody()
    });
    let json = await res.json();
    ok(res.status === 200 && json.data?.results?.[0]?.status === 'ok',
      'APK sync ticket_complete ok', json);
    ok(db.prepare('SELECT status, completed_at FROM tickets WHERE id=?').get(t1).status === 'resolved',
      'APK sync tiket resolved + completed_at');
    let rows = waRows(t1);
    ok(rows.length === 3 && rows.filter(r => r.recipient_role === 'admin_ticket').length === 2 &&
       rows.some(r => r.recipient_role === 'customer' && r.recipient_phone === '6281200000199'),
      'APK sync WA antre 2 admin + 1 pelanggan', rows.map(r => [r.recipient_role, r.recipient_phone, r.status]));
    ok(await waitWaSent(t1, 3) === 3, 'APK sync WA fixture terkirim 3');
    ok(waRows(t1).every(r => r.status === 'sent'), 'APK sync antrean status sent');

    // ── 2. Sync duplicate clientOpId sesudah WA hilang = WA pulih ──
    deleteWaRows(t1);
    res = await fetch(base + '/api/customer/app/tech/sync', {
      method: 'POST', headers: { authorization: 'Bearer ' + techToken }, body: syncBody()
    });
    json = await res.json();
    ok(json.data?.results?.[0]?.duplicate === true, 'sync ulang duplicate:true', json);
    ok(waRows(t1).length === 3, 'sync duplicate WA diantre lagi (tidak ditelan dedupe sync)', waRows(t1).length);
    await waitWaSent(t1, 6);

    // ── 3. Endpoint langsung alreadyCompleted = WA pulih, tidak dobel ──
    deleteWaRows(t1);
    const fd = new FormData();
    fd.append('notes', 'retry fixture'); fd.append('toolsLeft', 'tidak ada');
    fd.append('receiverName', 'Pelanggan Uji WA'); fd.append('workAccepted', 'true');
    res = await fetch(base + `/api/customer/app/tech/tickets/${t1}/complete`, {
      method: 'POST', headers: { authorization: 'Bearer ' + techToken }, body: fd
    });
    json = await res.json();
    ok(json.success && json.data?.alreadyCompleted === true, 'direct complete alreadyCompleted', json);
    ok(waRows(t1).length === 3, 'alreadyCompleted WA diantre lagi', waRows(t1).length);
    await waitWaSent(t1, 9);
    // Retry lagi tanpa menghapus: dedupe, tetap 3 baris.
    res = await fetch(base + `/api/customer/app/tech/tickets/${t1}/complete`, {
      method: 'POST', headers: { authorization: 'Bearer ' + techToken }, body: (() => { const f = new FormData(); f.append('notes', 'retry2'); return f; })()
    });
    await res.text();
    ok(waRows(t1).length === 3, 'alreadyCompleted retry dedupe tetap 3 baris', waRows(t1).length);

    // ── 4. API lama APK: resolved lalu closed ──
    const t2 = makeTicket({ prepared: true });
    let r = await postJson('/api/customer/app/tech/tickets/update',
      { ticketId: t2, status: 'resolved', notes: 'selesai fixture' }, techToken);
    ok(r.json?.success, 'API lama resolved ok', r.json);
    ok(!!db.prepare('SELECT completed_at FROM tickets WHERE id=?').get(t2).completed_at,
      'API lama completed_at terisi (dedupe stabil)');
    ok(waRows(t2).length === 3, 'API lama resolved WA antre 3', waRows(t2).length);
    await waitWaSent(t2, 3);
    deleteWaRows(t2);
    r = await postJson('/api/customer/app/tech/tickets/update',
      { ticketId: t2, status: 'closed', notes: 'tutup fixture' }, techToken);
    ok(r.json?.success && waRows(t2).length === 3,
      'API lama closed sesudah WA hilang: WA pulih', { json: r.json, rows: waRows(t2).length });
    await waitWaSent(t2, 6);

    // Closed langsung dari in_progress (jalur legacy /tech/tickets/:id/update)
    const t3 = makeTicket({ prepared: true });
    r = await postJson(`/api/customer/tech/tickets/${t3}/update`,
      { status: 'closed', notes: 'langsung tutup fixture' }, techToken);
    ok(r.json?.success, 'legacy closed langsung ok', r.json);
    ok(waRows(t3).length === 3, 'legacy closed langsung WA antre 3', waRows(t3).length);
    await waitWaSent(t3, 3);

    // ── 5. Admin API update-status closed ──
    const t4 = makeTicket({ prepared: true });
    r = await postJson('/api/customer/app/admin/tickets/update-status',
      { ticketId: t4, status: 'closed' }, adminToken);
    ok(r.json?.success, 'admin API closed ok', r.json);
    const t4row = db.prepare('SELECT status, completed_at FROM tickets WHERE id=?').get(t4);
    ok(t4row.status === 'closed' && !!t4row.completed_at, 'admin API completed_at terisi', t4row);
    ok(waRows(t4).length === 3, 'admin API closed WA antre 3', waRows(t4).length);
    await waitWaSent(t4, 3);

    // ── 6. Web teknisi /tech/tickets/:id/update resolved ──
    const t5 = makeTicket({ prepared: true });
    const wfd = new FormData();
    wfd.append('status', 'resolved'); wfd.append('notes', 'web selesai fixture');
    wfd.append('stock_usage', 'none');
    wfd.append('no_material_reason', 'hanya setting ulang modem fixture');
    wfd.append('photo_source', 'camera'); wfd.append('is_live_camera', '1');
    wfd.append('photo_captured_at', nowText(-5));
    wfd.append('gps_lat', '-6.9'); wfd.append('gps_lng', '107.6'); wfd.append('gps_accuracy', '5');
    sop.SOP_CHECKLIST_ITEMS.forEach((_, i) => wfd.append('sop_checklist', String(i)));
    wfd.append('photos', new Blob([jpeg()], { type: 'image/jpeg' }), 'after.jpg');
    wfd.append('rx_screenshot', new Blob([jpeg()], { type: 'image/jpeg' }), 'rx.jpg');
    wfd.append('speedtest_screenshot', new Blob([jpeg()], { type: 'image/jpeg' }), 'speed.jpg');
    res = await fetch(base + `/tech/tickets/${t5}/update`, { method: 'POST', body: wfd, redirect: 'manual' });
    await res.text();
    ok(db.prepare('SELECT status FROM tickets WHERE id=?').get(t5).status === 'resolved',
      'web teknisi resolved');
    ok(waRows(t5).length === 3, 'web teknisi WA antre 3', waRows(t5).length);
    await waitWaSent(t5, 3);

    // ── 7. Bot selesaiket + ulang sesudah WA hilang ──
    const t6 = makeTicket({ prepared: true });
    const bot = await import('../services/whatsappBot.mjs');
    const replies = [];
    await bot.processIncomingCommand({
      senderPhone: '081200000099', text: 'selesaiket ' + t6,
      reply: async t => { replies.push(t); }
    });
    ok(db.prepare('SELECT status FROM tickets WHERE id=?').get(t6).status === 'resolved',
      'bot selesaiket resolved', replies);
    ok(waRows(t6).length === 3, 'bot selesaiket WA antre 3', waRows(t6).length);
    await waitWaSent(t6, 3);
    deleteWaRows(t6);
    await new Promise(r2 => setTimeout(r2, 2100)); // cooldown bot 2 detik
    await bot.processIncomingCommand({
      senderPhone: '081200000099', text: 'selesaiket ' + t6,
      reply: async t => { replies.push(t); }
    });
    ok(waRows(t6).length === 3, 'bot selesaiket ulang WA pulih', waRows(t6).length);
    await waitWaSent(t6, 6);

    // ── 8. Scanner cadangan: tiket selesai tanpa WA sama sekali ──
    const t7 = makeTicket({ prepared: true });
    db.prepare(`UPDATE tickets SET status='resolved', completed_at=?, completion_notes='scanner fixture'
      WHERE id=?`).run(nowText(-30), t7);
    const adminNotify = require('../services/adminNotifyService');
    await adminNotify.scanOnce();
    ok(waRows(t7).length === 3, 'scanner cadangan WA antre 3', waRows(t7).length);
    await waitWaSent(t7, 3);
    await adminNotify.scanOnce();
    ok(waRows(t7).length === 3, 'scanner ulang dedupe tetap 3', waRows(t7).length);

    // ── 9. Nomor kosong: pelanggan kosong admin tetap; admin kosong pelanggan tetap ──
    const t8 = makeTicket({ customerId: custNoPhoneId, prepared: true });
    techWa.notifyTicketCompleted({ ticket: { id: t8, completed_at: nowText(-1) }, techName: 'Teknisi Uji WA' });
    ok(waRows(t8).length === 2 && waRows(t8).every(x => x.recipient_role === 'admin_ticket'),
      'nomor pelanggan kosong: WA admin tetap 2', waRows(t8).length);
    await waitWaSent(t8, 2);
    const savedAdmins = fixtureSettings.whatsapp_admin_numbers;
    fixtureSettings.whatsapp_admin_numbers = [];
    const t9 = makeTicket({ prepared: true });
    const res9 = techWa.notifyTicketCompleted({ ticket: { id: t9, completed_at: nowText(-1) }, techName: 'Teknisi Uji WA' });
    ok(waRows(t9).length === 1 && waRows(t9)[0].recipient_role === 'customer' && res9.whatsappQueued === 1,
      'nomor admin kosong: WA pelanggan tetap 1', waRows(t9).length);
    // Legacy admins + app-setting terbaca sebagai nomor admin.
    fixtureSettings.admins = ['081200000097'];
    const t10 = makeTicket({ prepared: true });
    techWa.notifyTicketCompleted({ ticket: { id: t10, completed_at: nowText(-1) }, techName: 'Teknisi Uji WA' });
    ok(waRows(t10).some(x => x.recipient_phone === '6281200000097'),
      'nomor admin legacy admins terbaca', waRows(t10).map(x => x.recipient_phone));
    fixtureSettings.admins = [];
    try { db.saveAppSetting('whatsapp_admin_numbers', '081200000096'); } catch (_) {}
    const t11 = makeTicket({ prepared: true });
    techWa.notifyTicketCompleted({ ticket: { id: t11, completed_at: nowText(-1) }, techName: 'Teknisi Uji WA' });
    ok(waRows(t11).some(x => x.recipient_phone === '6281200000096'),
      'nomor admin app-setting terbaca', waRows(t11).map(x => x.recipient_phone));
    try { db.prepare("DELETE FROM app_settings WHERE key='whatsapp_admin_numbers'").run(); } catch (_) {}
    fixtureSettings.whatsapp_admin_numbers = savedAdmins;
    await waitWaSent(t9, 1); await waitWaSent(t10, 2); await waitWaSent(t11, 2);

    // ── 10. Kategori + whatsapp_enabled bentuk 1/'1' + pause/jam tenang ──
    techWa.__setSenderForTest(null);
    for (const enabledValue of [1, '1', 'true', true]) {
      fixtureSettings.whatsapp_enabled = enabledValue;
      const tx = makeTicket({ prepared: true });
      db.prepare(`UPDATE tickets SET status='resolved', completed_at=? WHERE id=?`).run(nowText(-1), tx);
      techWa.notifyTicketCompleted({ ticket: { id: tx }, techName: 'Teknisi Uji WA' });
      // Poll sampai terkirim: jeda antar pesan anti-banned membuat
      // 3 baris butuh beberapa detik, bukan seketika.
      await waitRowsSent(tx);
      ok(waRows(tx).length === 3 && waRows(tx).every(x => x.status === 'sent'),
        `whatsapp_enabled=${JSON.stringify(enabledValue)} antrean terkirim`,
        waRows(tx).map(x => x.status));
      const txSent = waServiceSent.filter(m => m.message.includes('#' + tx));
      ok(txSent.length === 3 && txSent.every(m => m.category === 'ticket_done'),
        `kategori WA tiket selesai=ticket_done (${JSON.stringify(enabledValue)})`,
        txSent.map(m => m.category));
    }
    fixtureSettings.whatsapp_enabled = true;

    // Pause darurat: menahan, percobaan tidak dibakar, lalu terkirim.
    const tp = makeTicket({ prepared: true });
    db.prepare(`UPDATE tickets SET status='resolved', completed_at=? WHERE id=?`).run(nowText(-1), tp);
    try { db.saveAppSetting('wa_guard_paused', 1); } catch (_) {}
    techWa.notifyTicketCompleted({ ticket: { id: tp }, techName: 'Teknisi Uji WA' });
    await new Promise(r2 => setTimeout(r2, 300));
    const pauseRes = await techWa.processQueue();
    ok(waRows(tp).length === 3 && waRows(tp).every(x => x.status === 'pending' && x.attempts === 0),
      'pause darurat: WA menunggu, attempts tidak dibakar',
      { pauseRes, rows: waRows(tp).map(x => [x.status, x.attempts]) });
    try { db.saveAppSetting('wa_guard_paused', 0); } catch (_) {}
    await waitRowsSent(tp);
    ok(waRows(tp).every(x => x.status === 'sent'), 'pause dilepas: WA terkirim');

    // Jam tenang: laporan selesai TEMBUS (pengecualian Imam) tetapi
    // tetap berjeda anti-banned, jadi 3 pesan tidak terkirim
    // seketika. Poll SELAGI jam tenang masih aktif sampai semua
    // terkirim; menuntut sent sesudah 300ms + satu processQueue()
    // (no-op saat batch kick() masih jalan) adalah tes usang yang
    // menghasilkan sent=1 pending=2 padahal antrean sehat.
    const jakartaHour = Number(new Intl.DateTimeFormat('en-GB',
      { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false }).format(new Date())) % 24;
    fixtureSettings.wa_guard_quiet_disabled = false;
    fixtureSettings.wa_guard_quiet_start = jakartaHour;
    fixtureSettings.wa_guard_quiet_end = (jakartaHour + 1) % 24;
    const tq = makeTicket({ prepared: true });
    db.prepare(`UPDATE tickets SET status='resolved', completed_at=? WHERE id=?`).run(nowText(-1), tq);
    const quietStartMs = Date.now();
    techWa.notifyTicketCompleted({ ticket: { id: tq }, techName: 'Teknisi Uji WA' });
    await waitRowsSent(tq);
    const quietElapsedMs = Date.now() - quietStartMs;
    ok(waRows(tq).length === 3 && waRows(tq).every(x => x.status === 'sent') &&
       quietElapsedMs >= 2500,
      'jam tenang: laporan selesai tembus (pengecualian Imam), terkirim malam tetap berjeda',
      { rows: waRows(tq).map(x => [x.status, x.attempts, x.last_error]), quietElapsedMs });
    fixtureSettings.wa_guard_quiet_disabled = true;
    await waitRowsSent(tq);
    ok(waRows(tq).every(x => x.status === 'sent'), 'jam tenang lewat: WA terkirim');

    // WA putus: attempts tiket tidak dibakar sampai failed.
    const td = makeTicket({ prepared: true });
    db.prepare(`UPDATE tickets SET status='resolved', completed_at=? WHERE id=?`).run(nowText(-1), td);
    const realPatch = waService.sendWhatsAppMessage;
    waService.sendWhatsAppMessage = async () => {
      throw new Error('Bot WhatsApp (Baileys) belum terhubung / offline.');
    };
    techWa.notifyTicketCompleted({ ticket: { id: td }, techName: 'Teknisi Uji WA' });
    await new Promise(r2 => setTimeout(r2, 400));
    await techWa.processQueue();
    ok(waRows(td).length === 3 && waRows(td).every(x => x.status === 'pending' && x.attempts === 0),
      'WA putus: antrean tiket menunggu, attempts tidak dibakar',
      waRows(td).map(x => [x.status, x.attempts, x.last_error]));
    waService.sendWhatsAppMessage = realPatch;
    db.prepare("UPDATE tech_wa_notifications SET next_retry_at=NULL WHERE dedupe_key LIKE ?")
      .run(`ticket-completed-%:${td}:%`);
    await waitRowsSent(td);
    ok(waRows(td).every(x => x.status === 'sent'), 'WA pulih: antrean tiket terkirim');

    // Baris failed dihidupkan lagi oleh notify ulang eksplisit.
    const tf = makeTicket({ prepared: true });
    db.prepare(`UPDATE tickets SET status='resolved', completed_at=? WHERE id=?`).run(nowText(-1), tf);
    techWa.notifyTicketCompleted({ ticket: { id: tf }, techName: 'Teknisi Uji WA' });
    db.prepare(`UPDATE tech_wa_notifications SET status='failed', attempts=20, last_error='fixture gagal'
      WHERE dedupe_key LIKE ?`).run(`ticket-completed-%:${tf}:%`);
    const revive = techWa.notifyTicketCompleted({ ticket: { id: tf }, techName: 'Teknisi Uji WA' });
    ok(revive.whatsappQueued === 3 && waRows(tf).every(x => x.status === 'pending' || x.status === 'sent'),
      'baris WA failed dihidupkan notify ulang', { revive, rows: waRows(tf).map(x => x.status) });
    await waitRowsSent(tf);
    ok(waRows(tf).every(x => x.status === 'sent'), 'baris failed hidup lagi lalu terkirim');

    await guard.processQueue();
    ok(tgSent.some(m => m.text.includes('LAPORAN PENGERJAAN SELESAI')),
      'Telegram laporan selesai tetap terkirim fixture');
  } catch (e) {
    failures++;
    console.error('ERROR', e && e.stack || e);
  } finally {
    try { techWa.__setSenderForTest(null); } catch (_) {}
    try { guard.__setSenderForTest(null); guard.__setConfigForTest(null); } catch (_) {}
    try {
      // Berkas foto fixture yang tertulis server.
      const files = [];
      for (const id of ticketIds) {
        try {
          files.push(...db.prepare('SELECT file_path FROM tech_ticket_photos WHERE ticket_id=?').all(id).map(r => r.file_path));
          files.push(...db.prepare('SELECT photo_path FROM tech_stock_reports WHERE ticket_id=?').all(id).map(r => r.photo_path));
        } catch (_) {}
      }
      for (const f of files) {
        if (f && String(f).startsWith('/uploads/') && !String(f).includes('fixture')) {
          try { fs.unlinkSync(path.join(root, 'public', String(f))); } catch (_) {}
        }
      }
      for (const id of ticketIds) {
        for (const sql of [
          'DELETE FROM tech_wa_notifications WHERE dedupe_key LIKE ?',
          'DELETE FROM telegram_notifications WHERE dedupe_key LIKE ?',
          'DELETE FROM admin_notifications WHERE dedupe_key LIKE ?'
        ]) {
          try { db.prepare(sql).run(`%ticket:${id}%`); } catch (_) {}
          try { db.prepare(sql).run(`ticket-completed-%:${id}:%`); } catch (_) {}
          try { db.prepare(sql).run(`report_done:ticket:${id}%`); } catch (_) {}
        }
        try { db.prepare('DELETE FROM tech_sync_operations WHERE ticket_id=?').run(id); } catch (_) {}
        try { db.prepare('DELETE FROM tech_ticket_events WHERE ticket_id=?').run(id); } catch (_) {}
        try { db.prepare('DELETE FROM tech_ticket_materials WHERE ticket_id=?').run(id); } catch (_) {}
        try { db.prepare('DELETE FROM tech_stock_report_items WHERE report_id IN (SELECT id FROM tech_stock_reports WHERE ticket_id=?)').run(id); } catch (_) {}
        try { db.prepare('DELETE FROM tech_stock_reports WHERE ticket_id=?').run(id); } catch (_) {}
        try { db.prepare('DELETE FROM tech_ticket_photos WHERE ticket_id=?').run(id); } catch (_) {}
        try { db.prepare('DELETE FROM tickets WHERE id=?').run(id); } catch (_) {}
      }
      if (custId) db.prepare('DELETE FROM customers WHERE id=?').run(custId);
      if (custNoPhoneId) db.prepare('DELETE FROM customers WHERE id=?').run(custNoPhoneId);
      if (attendanceId) { try { db.prepare('DELETE FROM attendance WHERE id=?').run(attendanceId); } catch (_) {} }
      if (techId) db.prepare('DELETE FROM technicians WHERE id=?').run(techId);
      try {
        if (pauseExisted) db.saveAppSetting('wa_guard_paused', origPause);
        else db.prepare("DELETE FROM app_settings WHERE key='wa_guard_paused'").run();
      } catch (_) {}
      try { db.prepare("DELETE FROM app_settings WHERE key='whatsapp_admin_numbers'").run(); } catch (_) {}
    } catch (e) { console.error('cleanup', e.message); }
    if (server) await new Promise(r => server.close(r));
    if (madeNodeModulesLink) { try { fs.unlinkSync(path.join(root, 'node_modules')); } catch (_) {} }
  }
  console.log(`test-wa-selesai-apk-sync-20261223: ${n} pemeriksaan, ${failures ? failures + ' GAGAL' : 'semua lulus'}`);
  process.exit(failures ? 1 : 0);
})();
