'use strict';
/** Alarm ODP hanya gangguan nyata terverifikasi, anti fake/spam. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (a, b, msg) => { checks++; assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); };
const ok = (v, msg) => { checks++; assert.ok(v, msg); };

let customers = [];
let acsRows = [];
let presenceRows = [];
const telegram = [];
const soundbox = [];
const audits = [];

const dbStub = {
  prepare(sql) {
    const q = String(sql);
    return {
      all() {
        if (q.includes('FROM acs_devices')) return acsRows;
        if (q.includes('FROM odps')) return [{ id: 7, name: 'ODP Uji', description: '' }];
        if (q.includes('FROM customers')) return customers;
        if (q.includes('tech_monitor_presence')) return presenceRows;
        return [];
      },
      get() { return undefined; },
      run(...args) {
        if (q.includes('audit_trail')) audits.push(args);
        return { changes: 1 };
      }
    };
  }
};

const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (_key, fallback) => fallback };
  }
  if (request === './telegramBot') {
    return { sendAdminMessage: async (msg) => { telegram.push(msg); } };
  }
  if (request === './adminNotifyService') {
    return { notify: (ev) => { telegram.push(ev.telegramText || ev.body || ''); return { created: true }; } };
  }
  if (request === './soundboxService') {
    return { queueSoundboxEvent: (ev) => { soundbox.push(ev); } };
  }
  return origLoad.call(this, request, ...args);
};

const outage = require(path.join(root, 'services/outageWatchdogService.js'));

function makeCustomers(count = 5) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    name: `Pelanggan ${i + 1}`,
    phone: '-',
    status: 'active',
    router_id: 1,
    pppoe_username: `user${i + 1}`,
    genieacs_tag: ''
  }));
}
function snapshot(onlineUsers, verified = true) {
  return {
    sessions: new Map(onlineUsers.map((u) => [u, { username: u, routerId: 1 }])),
    verifiedRouterIds: verified ? [1] : [],
    failedRouterIds: verified ? [] : [1],
    complete: verified,
    fetchedAt: Date.now()
  };
}
function reset() {
  outage._internals.reset();
  telegram.length = 0;
  soundbox.length = 0;
  audits.length = 0;
  acsRows = [];
  presenceRows = [];
  customers = makeCustomers(5);
}

async function main() {
  const t0 = Date.UTC(2026, 11, 21, 0, 0, 0);
  reset();

  // Baseline online nyata, lalu kandidat pertama: belum boleh alarm.
  await outage.scanNetworkOutages({ now: t0, snapshot: snapshot(['user1', 'user2', 'user3', 'user4', 'user5']) });
  let scan = await outage.scanNetworkOutages({ now: t0 + 3 * 60000, snapshot: snapshot(['user5']) });
  eq(scan.candidateIncidents.length, 1, 'scan pertama hanya kandidat');
  eq(scan.activeIncidents.length, 0, 'scan pertama belum insiden');
  eq(telegram.length, 0, 'kandidat tidak kirim Telegram');
  eq(soundbox.length, 0, 'kandidat tidak bunyi soundbox');

  // Scan kedua berjarak total 6 menit: baru terverifikasi, alarm sekali.
  scan = await outage.scanNetworkOutages({ now: t0 + 9 * 60000, snapshot: snapshot(['user5']) });
  eq(scan.activeIncidents.length, 1, 'scan berulang mengonfirmasi gangguan');
  eq(scan.activeIncidents[0].verified, true, 'insiden berlabel terverifikasi');
  eq(telegram.length, 1, 'alarm terverifikasi kirim sekali');
  eq(soundbox.length, 1, 'soundbox terverifikasi bunyi sekali');
  ok(telegram[0].includes('TERVERIFIKASI'), 'pesan menyebut terverifikasi');

  // Insiden sama berulang-ulang: tidak spam.
  await outage.scanNetworkOutages({ now: t0 + 12 * 60000, snapshot: snapshot(['user5']) });
  await outage.scanNetworkOutages({ now: t0 + 54 * 60000, snapshot: snapshot(['user5']) });
  eq(telegram.length, 1, 'insiden sama tidak spam Telegram');
  eq(soundbox.length, 1, 'insiden sama tidak spam soundbox');

  // MikroTik gagal dibaca saat insiden: bukan pulih, bukan alarm baru.
  scan = await outage.scanNetworkOutages({ now: t0 + 57 * 60000, snapshot: snapshot([], false) });
  eq(scan.unverifiedOdps.length, 1, 'gagal baca ditandai belum terverifikasi');
  eq(scan.activeIncidents.length, 1, 'gagal baca tidak mengarang pulih');
  eq(telegram.length, 1, 'gagal baca tidak kirim notifikasi');

  // Pulih wajib dua scan terverifikasi.
  scan = await outage.scanNetworkOutages({ now: t0 + 60 * 60000, snapshot: snapshot(['user1', 'user2', 'user3', 'user4', 'user5']) });
  eq(scan.recoveredIncidents.length, 0, 'pulih scan pertama belum notifikasi');
  eq(telegram.length, 1, 'pulih pertama tidak spam');
  scan = await outage.scanNetworkOutages({ now: t0 + 63 * 60000, snapshot: snapshot(['user1', 'user2', 'user3', 'user4', 'user5']) });
  eq(scan.recoveredIncidents.length, 1, 'pulih scan kedua terverifikasi');
  eq(telegram.length, 2, 'notifikasi pulih sekali');
  eq(soundbox.length, 2, 'soundbox pulih sekali');

  // Akar fake lama: MikroTik gagal dibaca sejak awal -> semua sesi kosong,
  // tetapi tidak boleh jadi ODP putus.
  reset();
  await outage.scanNetworkOutages({ now: t0, snapshot: snapshot(['user1', 'user2', 'user3', 'user4', 'user5']) });
  scan = await outage.scanNetworkOutages({ now: t0 + 3 * 60000, snapshot: snapshot([], false) });
  eq(scan.candidateIncidents.length, 0, 'gagal baca bukan kandidat ODP putus');
  eq(scan.activeIncidents.length, 0, 'gagal baca bukan insiden');
  eq(telegram.length, 0, 'gagal baca nol Telegram');
  eq(soundbox.length, 0, 'gagal baca nol soundbox');

  // Tanpa baseline online, offline lama yang baru terlihat tidak diklaim
  // gangguan massal mendadak.
  reset();
  await outage.scanNetworkOutages({ now: t0, snapshot: snapshot(['user5']) });
  scan = await outage.scanNetworkOutages({ now: t0 + 6 * 60000, snapshot: snapshot(['user5']) });
  eq(scan.activeIncidents.length, 0, 'tanpa baseline online tidak alarm');
  eq(telegram.length, 0, 'tanpa baseline nol notifikasi');

  // Pelanggan tanpa username / modem ACS masih online = unknown,
  // mencegah kesimpulan ODP putus.
  reset();
  customers[0].pppoe_username = '';
  customers[1].genieacs_tag = 'SN-ONLINE';
  acsRows = [{ serial_number: 'SN-ONLINE', last_inform: new Date(t0).toISOString() }];
  await outage.scanNetworkOutages({ now: t0, snapshot: snapshot(['user3', 'user4', 'user5']) });
  scan = await outage.scanNetworkOutages({ now: t0 + 6 * 60000, snapshot: snapshot(['user5']) });
  eq(scan.unverifiedOdps.length, 1, 'unknown mencegah alarm ODP');
  eq(telegram.length, 0, 'unknown nol notifikasi');

  // Scan manual/AI baca-saja, tidak mengonfirmasi/mengirim alarm.
  reset();
  await outage.scanNetworkOutages({ now: t0, snapshot: snapshot(['user1', 'user2', 'user3', 'user4', 'user5']) });
  scan = await outage.scanNetworkOutages({ now: t0 + 6 * 60000, snapshot: snapshot(['user5']), isManual: true });
  eq(scan.candidateIncidents.length, 1, 'manual hanya kandidat');
  eq(telegram.length, 0, 'manual tidak kirim alarm');
  eq(outage._internals.candidates.size, 0, 'manual tidak mengubah state kandidat');

  // Jalur lain juga anti-palsu.
  const mikrotik = fs.readFileSync(path.join(root, 'services/mikrotikService.js'), 'utf8');
  const tech = fs.readFileSync(path.join(root, 'services/techMonitoringService.js'), 'utf8');
  const watchdog = fs.readFileSync(path.join(root, 'services/outageWatchdogService.js'), 'utf8');
  ok(mikrotik.includes('getVerifiedPppoeSessionsSnapshot') &&
     mikrotik.includes('failedRouterIds'),
     'snapshot PPPoE membedakan query sukses/gagal');
  ok(!watchdog.includes('getActivePppoeSessionsMap'),
     'watchdog tidak memakai map kosong/cache basi');
  ok(tech.includes('pppoeQueryOk') && tech.includes('verifiedRouterIds') &&
     tech.includes('customerVerified'),
     'presence teknisi hanya dari router terverifikasi');
  ok(tech.includes('routerTransitionCandidates') &&
     tech.includes('candidate.scans < 2'),
     'router down/pulih wajib dua scan');
  ok(!watchdog.includes('45 * 60 * 1000'),
     'pengulangan alarm 45 menit dihapus');

  console.log(`OK test-outage-verification: ${checks} checks`);
}

main().catch((err) => {
  console.error('FAIL test-outage-verification:', err && err.stack || err);
  process.exit(1);
});
