'use strict';
/* Suara NOC absen teknisi: event langsung, dedupe, Admin+Teknisi,
 * kasir tersaring, wallboard mengonsumsi event. Mock DB lokal saja. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
let checks = 0;
const ok = (cond, msg) => { assert(cond, msg); checks++; };
const eq = (a, b, msg) => { assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); checks++; };

// DB mock kecil: cukup untuk INSERT OR IGNORE dedupe + SELECT notifikasi.
const notificationRows = [];
let nextNotificationId = 1;
const db = {
  exec() {},
  prepare(sql) {
    const q = String(sql);
    return {
      run(...args) {
        if (q.includes('INSERT OR IGNORE INTO admin_notifications')) {
          const [dedupe_key, type, title, body, speech, severity, payload_json, created_ts] = args;
          if (notificationRows.some(r => r.dedupe_key === dedupe_key)) return { changes: 0 };
          notificationRows.push({
            id: nextNotificationId++, dedupe_key, type, title, body, speech,
            severity, payload_json, created_ts
          });
          return { changes: 1 };
        }
        return { changes: 1 };
      },
      get() { return undefined; },
      all(...args) {
        let rows = notificationRows.filter(r => r.created_ts > 0);
        if (q.includes("type IN ('attendance_in', 'attendance_out')")) {
          rows = rows.filter(r => r.type === 'attendance_in' || r.type === 'attendance_out')
            .sort((a, b) => b.id - a.id);
        } else {
          rows = rows.filter(r => r.id > (Number(args[0]) || 0));
          if (q.includes("type = 'payment'")) rows = rows.filter(r => r.type === 'payment');
          rows.sort((a, b) => a.id - b.id);
        }
        return rows.slice(0, Number(args[args.length - 1]) || 100);
      }
    };
  }
};

const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/settingsManager')) return { getSetting: (k, d) => d };
  if (request.endsWith('config/logger')) return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  if (request.endsWith('utils/ticketAgeReminder')) return {};
  if (request.endsWith('services/techGeofenceService') ||
      request.endsWith('services/techBatteryService') ||
      request.endsWith('services/techGpsAlertService') ||
      request.endsWith('services/techGpsIntegrityService')) return {};
  return origLoad.call(this, request, ...args);
};

const notify = require('../services/adminNotifyService');
const row = {
  id: 77, employee_id: 5, employee_name: 'AYUNG SIHAB',
  check_in_time: '2026-12-21 12:55:10', check_out_time: null
};
eq(notify.notifyAttendance(row, 'in', 1000), true, 'absen masuk event langsung dibuat');
eq(notify.notifyAttendance(row, 'in', 2000), false, 'scanner/route kedua tidak dobel');
let events = notify.recentAttendanceEvents();
eq(events.length, 1, 'satu event absen masuk');
eq(events[0].type, 'attendance_in', 'tipe absen masuk');
eq(events[0].speech, 'Teknisi AYUNG SIHAB absen masuk pukul 12.55 WIB.', 'suara nama + jam masuk');
eq(events[0].payload.employeeName, 'AYUNG SIHAB', 'payload nama teknisi');

const outRow = { ...row, check_out_time: '2026-12-21 17:05:00', status: 'checked_out' };
eq(notify.notifyAttendance(outRow, 'out', 3000), true, 'absen pulang event langsung dibuat');
eq(notify.notifyAttendance(outRow, 'out', 4000), false, 'absen pulang tidak dobel');
events = notify.recentAttendanceEvents();
eq(events.length, 2, 'masuk + pulang dua event');
eq(events[1].speech, 'Teknisi AYUNG SIHAB absen pulang pukul 17.05 WIB.', 'suara nama + jam pulang');

// Role: Admin/Teknisi menerima absen, Kasir hanya pembayaran.
eq(notify.listNotifications(0, 100, 'admin').filter(x => x.type.startsWith('attendance_')).length, 2,
  'Admin menerima absen');
eq(notify.listNotifications(0, 100, 'tech').filter(x => x.type.startsWith('attendance_')).length, 2,
  'Teknisi menerima absen');
eq(notify.listNotifications(0, 100, 'cashier').length, 0, 'Kasir tidak menerima absen');

// Integrasi jalur nyata + wallboard.
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const api = read('routes/customerAPI.js');
ok(api.includes("adminNotify.notifyAttendance(attendanceRow, 'in')"), 'API APK absen masuk langsung notify');
ok(api.includes("adminNotify.notifyAttendance(doneRow, 'out')"), 'API APK absen pulang langsung notify');
const portal = read('routes/techPortal.js');
ok(portal.includes("adminNotify.notifyAttendance(attendanceRow, 'in')"), 'web teknisi absen masuk langsung notify');
ok(portal.includes("adminNotify.notifyAttendance(attendanceRow, 'out')"), 'web teknisi absen pulang langsung notify');
const noc = read('services/nocService.js');
ok(noc.includes('attendanceEvents: recentAttendanceEvents()'), 'payload NOC membawa event absen');
ok(noc.includes('attendanceEvents: (Array.isArray(d.attendanceEvents)'), 'wallboard publik TV membawa event absen');
const view = read('views/admin/mikrotik_display.ejs');
ok(view.includes('consumeAttendanceEvents(data.attendanceEvents'), 'wallboard mengonsumsi event absen');
ok(view.includes('pendingAttendanceSpeech'), 'event ditahan bila Voice belum ON');
ok(view.includes('gobes_noc_attendance_spoken_id'), 'reload tidak mengulang suara absen');
ok(view.includes('flushPendingAttendanceSpeech(); flushPendingOntSpeech();'), 'Voice ON membacakan absen + ONT segar');
ok(view.includes('pendingOntSpeech') && view.includes('gobes_noc_ont_spoken_id'), 'suara ONT ditahan Voice OFF maks 10 menit');
ok(view.includes('(Number(ev.createdTs) || now) + 10 * 60 * 1000'), 'expiry absen dari kejadian');
ok(view.includes('onSpoken: () => markAttendanceSpoken(item.id)'), 'absen spoken hanya saat bunyi');
ok(!view.includes('markAttendanceSpoken(item.id);\n      }\n      processPresenceSpeechQueue'), 'absen tidak spoken saat masuk antrean');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'scripts/test-noc-absen-teknisi.js'"), 'tes absen permanen updater');

console.log(`OK test-noc-absen-teknisi: ${checks} checks`);
