'use strict';
/**
 * Fixture data suara NOC TV: endpoint/payload baca-saja APK TV.
 * Tanpa DB asli/MikroTik/WA: db + payload NOC disuntik.
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(c, l) { n++; if (!c) { console.error('FAIL', l); process.exitCode = 1; } }
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const svc = require('../services/nocVoiceService');
const I = svc._internals;

// 2026-12-23 09.00 WIB = 02.00 UTC.
const NOW = Date.UTC(2026, 11, 23, 2, 0, 0);
const nocData = {
  ok: true,
  timestamp: NOW - 5000,
  snapshot: { id: 'snap-fixture-1', generatedAt: NOW - 5000 },
  clients: {
    pppoe: { available: true, active: 140, offline: 17, enabled: 157, total: 160 },
    hotspot: { available: true, activeUsers: 74, activeSessions: 80, total: 900 }
  },
  traffic: { combined: { rxMbps: 123.4, txMbps: 20.5, rateKnown: true, complete: true, sampledAt: NOW - 1000 } },
  operations: { openTickets: 3, staleTickets24h: 1 }
};
const rowsDesc = [
  { invoice_id: 102, customer_name: 'SITI AMINAH 192.168.1.10 ODP-04 #A1B2', amount: 100000, paid_at: '2026-12-23 08:55:00' },
  { invoice_id: 101, customer_name: 'Budi Santoso', amount: 150000, paid_at: '2026-12-23 08:30:00' }
];

function fakeDb(calls) {
  return {
    prepare(sql) {
      return {
        all(...args) { calls.push({ sql, args }); return rowsDesc; },
        get(...args) { calls.push({ sql, args }); return { c: 3, total: 400000 }; }
      };
    }
  };
}

(async () => {
  // ── Jalur utama: satu payload NOC + SELECT pembayaran ──
  const calls = [];
  const payload = await svc.getNocVoiceData({
    nocData, db: fakeDb(calls), now: NOW, limit: 999
  });
  ok(payload.ok === true && payload.timezone === 'Asia/Jakarta', 'payload ok + zona Jakarta');
  ok(payload.quietHours.active === false && payload.speechAllowed === true,
    'jam 09.00 WIB bukan jam tenang');
  ok(payload.noc.snapshotId === 'snap-fixture-1' && payload.noc.stale === false,
    'snapshotId sama dengan payload NOC (satu sumber)');
  ok(calls.length === 2 && calls.every(c => /^\s*SELECT/i.test(c.sql)),
    'hanya SELECT baca-saja ke database');
  ok(!calls.some(c => /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(c.sql)),
    'tidak ada tulis database');
  ok(calls[0].args[0] === '2026-12-23 09:00:00' && calls[0].args[1] === 20,
    'batas waktu dinding Jakarta + limit dipangkas maks 20');
  ok(calls[1].args[0] === '2026-12-23 08:00:00' &&
     calls[1].args[1] === '2026-12-23 09:00:00',
    'jendela agregat tepat 1 jam terakhir');
  ok(/status.*paid.*lunas/i.test(calls[0].sql.replace(/\s+/g, ' ')),
    'hanya tagihan lunas (paid/lunas)');

  // Pembayaran: urutan bunyi naik, id stabil anti-dobel.
  ok(payload.payments.length === 2 &&
     payload.payments[0].customerName === 'Budi Santoso' &&
     payload.payments[1].amount === 100000,
    'pembayaran terurut lama ke baru');
  const again = await svc.getNocVoiceData({ nocData, db: fakeDb([]), now: NOW });
  ok(again.payments[1].id === payload.payments[1].id &&
     payload.latestPaymentId === payload.payments[1].id,
    'id pembayaran stabil antar-poll (anti-dobel APK)');
  ok(payload.payments[1].paidAtMs === Date.UTC(2026, 11, 23, 1, 55, 0) &&
     /08\.55 WIB/.test(payload.payments[1].paidAtLabel),
    'paid_at dinding Jakarta dikonversi benar');
  ok(payload.payments[1].fresh === true && payload.payments[1].speak === true,
    'pembayaran segar siang hari boleh dibunyikan');
  ok(payload.payments[0].fresh === false && payload.payments[0].speak === false,
    'pembayaran lama tidak dibunyikan susulan');
  // Nama berkode/IP/simbol dibersihkan dari teks suara.
  const speech = payload.payments[1].speechText;
  ok(payload.payments[1].speechName === 'Siti Aminah', 'nama suara bersih IP/kode');
  ok(!/\d/.test(speech) && !/[@#\/\\%]/.test(speech) &&
     speech.includes('seratus ribu rupiah'),
    'teks suara tanpa angka mentah/IP/simbol, nominal terbilang');

  // Tagihan sama lunas lagi (paid_at beda) = id kejadian baru.
  const repaid = svc.buildNocVoicePayload({
    nocData, now: NOW, paymentsLastHour: { count: 1, totalAmount: 100000 },
    paymentRows: [{ invoice_id: 102, customer_name: 'Siti', amount: 100000, paid_at: '2026-12-23 08:59:00' }]
  });
  ok(repaid.payments[0].id !== payload.payments[1].id,
    'lunas ulang tagihan sama mendapat id baru');

  // Kursor afterId: query + saringan hanya yang lebih baru.
  const cursorCalls = [];
  const cursor = await svc.getNocVoiceData({
    nocData, db: fakeDb(cursorCalls), now: NOW,
    afterId: payload.payments[0].id
  });
  ok(/i\.paid_at > \?/.test(cursorCalls[0].sql) &&
     cursorCalls[0].args.includes('2026-12-23 08:30:00'),
    'kursor afterId diteruskan ke query baca-saja');
  ok(cursor.payments.length === 1 && cursor.payments[0].amount === 100000,
    'afterId menyaring pembayaran yang sudah dibunyikan');

  // ── Ringkasan jam-an persis angka payload NOC ──
  const s = payload.summary;
  ok(s.pppoe.online === 140 && s.pppoe.offline === 17 && s.pppoe.available,
    'ringkasan PPPoE online/offline = payload NOC');
  ok(s.voucher.onlineUsers === 74 && s.voucher.onlineSessions === 80,
    'ringkasan user voucher = payload NOC');
  ok(s.traffic.downloadMbps === 123.4 && s.traffic.uploadMbps === 20.5 &&
     s.traffic.complete === true,
    'traffic download RX / upload TX gabungan');
  ok(s.tickets.open === 3 && s.tickets.stale24h === 1, 'tiket terbuka dari operations NOC');
  ok(s.paymentsLastHour.count === 3 && s.paymentsLastHour.totalAmount === 400000,
    'pembayaran 1 jam terakhir jumlah + total');
  ok(s.speak === true && !/\d/.test(s.speechText) &&
     !/Mbps|%|\//.test(s.speechText),
    'teks ringkasan tanpa angka mentah/simbol/satuan kode');
  ok(s.speechText.includes('seratus empat puluh') &&
     s.speechText.includes('tujuh puluh empat') &&
     s.speechText.includes('empat ratus ribu rupiah'),
    'hitungan ringkasan terbilang');
  const sameHour = svc.buildNocVoicePayload({
    nocData, now: NOW + 30 * 60000, paymentRows: [],
    paymentsLastHour: { count: 0, totalAmount: 0 }
  });
  const nextHour = svc.buildNocVoicePayload({
    nocData: { ...nocData, timestamp: NOW + 3600000 },
    now: NOW + 3600000, paymentRows: [],
    paymentsLastHour: { count: 0, totalAmount: 0 }
  });
  ok(sameHour.summary.id === s.id && nextHour.summary.id !== s.id,
    'id ringkasan satu per jam (anti-dobel jam-an)');

  // ── Jam tenang 21.00-06.00 WIB ditandai server ──
  const at = (utcH, utcM) => svc.buildNocVoicePayload({
    nocData: { ...nocData, timestamp: Date.UTC(2026, 11, 23, utcH, utcM) },
    now: Date.UTC(2026, 11, 23, utcH, utcM),
    paymentRows: rowsDesc, paymentsLastHour: { count: 1, totalAmount: 100000 }
  });
  ok(at(13, 59).quietHours.active === false, '20.59 WIB belum jam tenang');
  const quiet = at(14, 0); // 21.00 WIB
  ok(quiet.quietHours.active === true && quiet.speechAllowed === false &&
     quiet.summary.speak === false &&
     quiet.payments.every(p => p.speak === false),
    '21.00 WIB jam tenang: semua speak=false, data tetap terkirim');
  ok(at(22, 59).quietHours.active === true, '05.59 WIB masih jam tenang');
  ok(at(23, 0).quietHours.active === false, '06.00 WIB jam tenang selesai');

  // ── Belum terbaca = null + jujur, bukan 0 palsu ──
  const empty = svc.buildNocVoicePayload({
    nocData: null, now: NOW, paymentRows: [],
    paymentsLastHour: null, paymentsAvailable: false
  });
  ok(empty.ok === false && empty.paymentsAvailable === false &&
     empty.summary.pppoe.online === null &&
     empty.summary.voucher.onlineUsers === null &&
     empty.summary.traffic.downloadMbps === null &&
     empty.summary.tickets.open === null &&
     empty.summary.paymentsLastHour.count === null,
    'sumber gagal = null, bukan 0 sehat palsu');
  ok(empty.summary.speak === false &&
     empty.summary.speechText.includes('belum terbaca'),
    'ringkasan belum terbaca tidak dibunyikan');
  const partial = svc.buildNocVoicePayload({
    nocData: { ...nocData, traffic: { combined: { rxMbps: 50, txMbps: 5, rateKnown: true, complete: false } } },
    now: NOW, paymentRows: [], paymentsLastHour: { count: 0, totalAmount: 0 }
  });
  ok(partial.summary.traffic.partial === true &&
     partial.summary.speechText.includes('sebagian'),
    'traffic sebagian dilabeli sebagian');
  const unknownRate = svc.buildNocVoicePayload({
    nocData: { ...nocData, traffic: { combined: { rxMbps: 50, txMbps: 5, rateKnown: false, complete: false } } },
    now: NOW, paymentRows: [], paymentsLastHour: { count: 0, totalAmount: 0 }
  });
  ok(unknownRate.summary.traffic.available === false &&
     unknownRate.summary.traffic.downloadMbps === null,
    'traffic rate belum diketahui tidak dikarang');
  const stale = svc.buildNocVoicePayload({
    nocData: { ...nocData, timestamp: NOW - 10 * 60000 },
    now: NOW, paymentRows: [], paymentsLastHour: { count: 0, totalAmount: 0 }
  });
  ok(stale.summary.nocStale === true && stale.summary.speak === false &&
     stale.summary.pppoe.online === 140,
    'snapshot basi berlabel + tidak dibunyikan, angka tetap tampil');

  // DB gagal: ringkasan jaringan tetap jalan, pembayaran null jujur.
  const dbFail = await svc.getNocVoiceData({
    nocData, now: NOW,
    db: { prepare() { throw new Error('db fixture gagal'); } }
  });
  ok(dbFail.paymentsAvailable === false && dbFail.payments.length === 0 &&
     dbFail.summary.pppoe.online === 140 &&
     dbFail.summary.paymentsLastHour.count === null,
    'DB gagal tidak menjatuhkan ringkasan NOC');

  // ── Sanitasi nama & terbilang ──
  ok(I.sanitizeSpeechName('BUDI 081234567890') === 'Budi', 'nomor HP dibuang dari nama suara');
  ok(I.sanitizeSpeechName('***') === 'pelanggan', 'nama simbol saja jatuh ke pelanggan');
  ok(I.sanitizeSpeechName('Siti-Aminah') === 'Siti Aminah', 'tanda hubung nama jadi spasi');
  ok(I.terbilang(150000) === 'seratus lima puluh ribu', 'terbilang nominal');
  ok(I.spokenMbps(0.04) === 'kurang dari nol koma satu', 'traffic sangat kecil jujur');

  // ── Wiring route + batasan lingkup ──
  const app = read('app-customer.js');
  ok(app.includes("'/api/noc/voice-data'") &&
     app.includes('nocVoiceService.getNocVoiceData'),
    'route voice-data terpasang');
  const routeBlock = app.slice(app.indexOf("'/api/noc/voice-data'") - 200,
    app.indexOf("'/api/noc/voice-data'") + 900);
  ok(routeBlock.includes('rejectLockedPremium') &&
     routeBlock.includes('no-store'),
    'route ikut kunci premium NOC + no-store');
  const serviceSrc = read('services/nocVoiceService.js');
  ok(!/whatsapp|waGuard|mikrotikService|queueSoundbox/i.test(serviceSrc),
    'service tidak menyentuh WA/MikroTik/soundbox');

  console.log(`test-noc-voice-data: ${n} pemeriksaan, ` +
    (process.exitCode ? 'ADA GAGAL' : 'semua lulus'));
})().catch(e => { console.error(e); process.exitCode = 1; });
