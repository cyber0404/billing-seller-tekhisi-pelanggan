'use strict';
/* Regresi audit 174145 + isolir per pelanggan / broadcast keseluruhan. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let pass = 0;
function ok(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exitCode = 1; }
  else { pass++; console.log('ok -', label); }
}
function eq(a, b, label) { ok(a === b, `${label} (${a} === ${b})`); }

const s = require('../utils/isolirSchedule');
const d = (y, m, day, h = 12) => new Date(y, m - 1, day, h, 0, 0);

// Isolir tanggal 2: sebelum tanggal tidak, tanggalnya ya, sesudah mengejar
eq(s.postpaidIsolationDue({ now: d(2027, 1, 1), isolateDay: 2, unpaidCount: 1 }), false, 'tgl2: 1 Jan belum isolir');
eq(s.postpaidIsolationDue({ now: d(2027, 1, 2), isolateDay: 2, unpaidCount: 1 }), true, 'tgl2: 2 Jan isolir');
eq(s.postpaidIsolationDue({ now: d(2027, 1, 3), isolateDay: 2, unpaidCount: 1 }), true, 'tgl2: server mati, 3 Jan mengejar');
eq(s.postpaidIsolationDue({ now: d(2027, 1, 2), isolateDay: 2, unpaidCount: 0 }), false, 'tgl2: lunas tidak isolir');
// Isolir tanggal 5
eq(s.postpaidIsolationDue({ now: d(2027, 1, 4), isolateDay: 5, unpaidCount: 2 }), false, 'tgl5: 4 Jan belum isolir walau menunggak');
eq(s.postpaidIsolationDue({ now: d(2027, 1, 5), isolateDay: 5, unpaidCount: 2 }), true, 'tgl5: 5 Jan isolir');
// Custom lain + fallback + bulan pendek
eq(s.postpaidIsolationDue({ now: d(2027, 3, 14), isolateDay: 15, unpaidCount: 1 }), false, 'tgl15: 14 Mar belum');
eq(s.postpaidIsolationDue({ now: d(2027, 3, 15), isolateDay: 15, unpaidCount: 1 }), true, 'tgl15: 15 Mar isolir');
eq(s.effectiveIsolateDay(31, 2, 2027, 2), 28, 'tgl31 Feb jatuh 28');
eq(s.effectiveIsolateDay(31, 2, 2028, 2), 29, 'tgl31 Feb kabisat jatuh 29');
eq(s.effectiveIsolateDay(0, 2, 2027, 1), 2, 'isolate_day kosong fallback 2');
eq(s.effectiveIsolateDay(null, 5, 2027, 1), 5, 'fallback setting dipakai');
eq(s.postpaidIsolationDue({ now: d(2027, 2, 27), isolateDay: 31, unpaidCount: 1 }), false, 'tgl31: 27 Feb belum');
eq(s.postpaidIsolationDue({ now: d(2027, 2, 28), isolateDay: 31, unpaidCount: 1 }), true, 'tgl31: 28 Feb isolir');
// Prabayar tepat berakhir
eq(s.prepaidIsolationDue({ now: d(2027, 1, 2, 11), expiredAt: '2027-01-02T12:00:00' }), false, 'prabayar belum berakhir');
eq(s.prepaidIsolationDue({ now: d(2027, 1, 2, 12), expiredAt: '2027-01-02T12:00:00' }), true, 'prabayar tepat berakhir');

// Broadcast keseluruhan tanggal 28 09.00 (cron harian 09.00).
// Catch-up dibatasi 14 hari sejak tgl 28 campaign + baseline:
// sisa Nov tidak dikejar 26/27 Des, Des dikejar s.d. 11 Jan saja.
eq(s.broadcastDue(d(2026, 12, 26, 9), new Set()).due, false, 'broadcast 26 Des belum (Nov basi tidak dikejar)');
eq(s.broadcastDue(d(2026, 12, 27, 9), new Set()).due, false, 'broadcast 27 Des belum');
eq(s.broadcastDue(d(2026, 12, 28, 9), new Set()).due, true, 'broadcast 28 Des jalan');
eq(s.broadcastDue(d(2026, 12, 28, 9), new Set()).key, 'gobesnet_broadcast_2026-12', 'kunci 28 Des = campaign Des, bukan Nov');
eq(s.broadcastDue(d(2026, 12, 28, 9), new Set(['gobesnet_broadcast_2026-12'])).due, false, 'broadcast sudah terkirim tidak dobel');
eq(s.broadcastDue(d(2026, 12, 30, 9), new Set()).due, true, 'server mati 28, dikejar 30 Des');
eq(s.broadcastDue(d(2027, 1, 1, 9), new Set()).due, true, 'masih terlewat, dikejar 1 Jan sebelum isolir 2');
eq(s.broadcastDue(d(2027, 1, 1, 9), new Set()).key, 'gobesnet_broadcast_2026-12', 'kunci kejar = bulan lalu');
eq(s.broadcastDue(d(2027, 1, 1, 9), new Set(['gobesnet_broadcast_2026-12'])).due, false, 'Des sudah broadcast, 1 Jan tidak kirim lagi');
eq(s.broadcastDue(d(2027, 1, 11, 9), new Set()).due, true, 'hari ke-14 sejak 28 Des masih dikejar');
eq(s.broadcastDue(d(2027, 1, 12, 9), new Set()).due, false, 'hari ke-15: campaign Des kedaluwarsa, tidak dikirim basi');
eq(s.broadcastDue(d(2027, 1, 15, 9), new Set()).due, false, 'tengah bulan tidak broadcast');
eq(s.broadcastDue(d(2027, 2, 28, 9), new Set()).due, true, 'broadcast 28 Feb jalan');
// Progres per pelanggan anti dobel + kompatibel kunci lama
const prog = s.parseBroadcastProgress(s.serializeBroadcastProgress(new Set([7, 9]), false));
ok(prog.sentIds.has(7) && prog.sentIds.has(9) && !prog.done, 'progres broadcast per pelanggan');
eq(s.parseBroadcastProgress('2026-12-28T02:00:00.000Z').done, true, 'kunci lama ISO = selesai');
eq(s.parseBroadcastProgress(null).done, false, 'belum ada kunci = belum selesai');

// Wiring cron: isolir 12.00 pascabayar, broadcast 09.00, util dipakai
const cron = read('services/cronService.js');
ok(cron.includes("scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'))"), 'isolir pascabayar jam 12');
ok(cron.includes("scheduleJob('0 9 * * *'"), 'broadcast jam 09.00');
ok(cron.includes('isolirSchedule.postpaidIsolationDue'), 'cron pakai logika isolir per pelanggan');
ok(cron.includes('isolirSchedule.broadcastDecision'), 'cron pakai keputusan broadcast baseline+jendela 14 hari');
ok(cron.includes('ensureBroadcastBaseline(_nowBc)') && cron.includes('ensureBroadcastBaseline(getCurrentDateInTimezone())'), 'seed baseline di awal handler BC + awal startCronJobs');
ok(cron.includes('let bcRunning = false'), 'guard bcRunning anti tumpang tindih');
ok(cron.includes('groupBroadcastRecipients') && cron.includes('alreadyNotifiedIds'), 'broadcast lewati yang sudah menerima (termasuk nomor bersama)');
ok(!cron.includes('if(sent>0) db.saveAppSetting(_bcKey, new Date().toISOString())'), 'kunci broadcast tidak lagi menutup kegagalan sebagian');

// Bug 174145
const mt = read('services/mikrotikService.js');
ok(mt.includes('getMikhmonReportScripts.fallback'), 'Mikhmon fallback query comment saja');
ok(mt.includes("toLowerCase() !== ownerFilter"), 'Mikhmon owner tidak peka kapital');
ok(mt.includes('stale: true, cacheAgeMs'), 'hotspot summary stale, bukan --');
const mik = read('views/admin/mikrotik.ejs');
ok(mik.includes('hotspotStatsInFlight'), 'kartu hotspot tidak menumpuk request');
const noc = read('views/admin/mikrotik_display.ejs');
ok(noc.includes('armLoadingOverlayWatchdog'), 'overlay NOC ada watchdog');
ok(noc.includes('body.noc-loading .noc-chat-fab'), 'overlay tidak tumpang tindih chat/HUD');
const nocSvc = read('services/nocService.js');
ok(nocSvc.includes('acsEndpointMemory'), 'ACS endpoint terbukti diingat, tidak dobel tanya');
ok(nocSvc.includes('acsFetchPromise'), 'fetch ACS bersamaan didedupe');
ok(!nocSvc.includes('Promise.any'), 'ACS tidak lagi dua endpoint bersamaan');
const backup = read('services/backupService.js');
ok(backup.includes('settingUnchanged: true'), 'status backup: setting Imam tidak diubah');
ok(backup.includes('catchUpScheduled'), 'status backup catch-up jelas');
const backupView = read('views/admin/backup.ejs');
ok(backupView.includes('Pengaturan Imam tidak diubah aplikasi'), 'UI backup menjelaskan nonaktif tetap nonaktif');
const settings = read('views/admin/settings.ejs');
ok(settings.includes('activeUnusedBlock'), 'port fisik aktif ditampilkan di luar lipatan');
ok(settings.includes('ditandai kosong tetapi ternyata aktif'), 'prompt luruskan port aktif jelas');
const upd = read('services/gobesnetUpdateService.js');
ok(upd.includes("'utils/isolirSchedule.js'"), 'isolirSchedule masuk file permanen updater');

console.log(`\n${pass} lulus`);
if (process.exitCode) process.exit(process.exitCode);
