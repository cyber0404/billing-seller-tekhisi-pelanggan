'use strict';
/* Audit35 BUKA blokir brute-force: fixture fiktif, tanpa live.
 * IP/MAC di file ini karangan untuk tes, bukan data asli. */
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

const B = require('../services/bruteUnblockService');
const IP1 = '10.99.0.11', IP2 = '10.99.0.22';
const MAC1 = 'AA:BB:CC:00:00:01', MAC2 = 'AA:BB:CC:00:00:02';
const ADMIN = '6281200000001';

function freshDb() { return new DatabaseSync(':memory:'); }
function harness(blocks, unblockImpl) {
  const calls = [];
  return {
    calls,
    listBlocks: async () => blocks.map((b) => ({ ...b })),
    unblock: async (t) => { calls.push({ ...t });
      return unblockImpl ? unblockImpl(t, calls.length) : { success: true, found: true }; },
  };
}
const alertText = (ip, mac) =>
  '🚨 *Peringatan Keamanan — Brute Force Hotspot*\n' +
  (ip ? 'IP: ' + ip + '\n' : '') + (mac ? 'MAC: ' + mac + '\n' : '') +
  'Sudah diblokir otomatis.\n' + B.BUKA_HINT;

(async () => {
  /* parse perintah */
  ok(B.parseBukaCommand('BUKA') && B.parseBukaCommand('BUKA').index === null, 'BUKA polos');
  ok(B.parseBukaCommand(' buka ').index === null, "' buka ' huruf kecil+spasi diterima");
  ok(B.parseBukaCommand('Buka 2').index === 2, 'Buka 2');
  ok(B.parseBukaCommand('buka blokir').index === null, 'BUKA BLOKIR bentuk wajar Audit46');
  ok(!B.parseBukaCommand('buka pintu'), 'kata lain tidak memicu');
  ok(!B.parseBukaCommand('BUKA nama'), 'BUKA nama (unisolir lama) tidak memicu');
  ok(!B.parseBukaCommand('tolong buka'), 'kalimat lain tidak memicu');
  ok(!B.parseBukaCommand(''), 'kosong tidak memicu');

  /* hint peringatan */
  ok(B.bruteAlertHintText(alertText(IP1, MAC1), 'baileys').includes(B.BUKA_HINT), 'hint persis ada');
  ok(B.bruteAlertHintText('🚨 Peringatan keamanan brute force IP: ' + IP1, 'baileys')
    .endsWith(B.BUKA_HINT), 'hint ditambah Baileys');
  // Audit37 #3: gateway webhook tidak menjanjikan BUKA
  // (admin webhook ditolak); diarahkan panel admin/Baileys.
  const fonnteHint = B.bruteAlertHintText('🚨 Peringatan keamanan brute force IP: ' + IP1, 'fonnte');
  ok(!/BUKA 1|Ketik BUKA untuk daftar/.test(fonnteHint) &&
    /panel admin/.test(fonnteHint) && /Baileys/.test(fonnteHint),
    'gateway webhook diarahkan panel admin/Baileys, bukan janji BUKA');
  ok(B.bruteAlertHintText('halo biasa', 'baileys') === 'halo biasa', 'pesan biasa tidak diubah');

  /* 1 admin quote BUKA berhasil sekali + redelivery */
  {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'm1', quotedText: alertText(IP1, MAC1), ...h });
    ok(out.handled && out.executed && /Blokir dibuka/.test(out.reply), 'admin quote BUKA berhasil');
    ok(h.calls.length === 2, 'IP+MAC dibuka dua bagian');
    ok(out.reply.includes(IP1) && out.reply.includes(MAC1), 'konfirmasi IP/MAC utuh khusus admin');
    const again = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'm1', quotedText: alertText(IP1, MAC1), ...h });
    ok(h.calls.length === 2 && /sudah pernah diproses/.test(again.reply), 'redelivery messageId sama tidak eksekusi dua kali');
  }
  /* peta messageId (quote tanpa teks terbaca) */
  {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    B.recordBruteAlertMessage(db, { messageId: 'alert-9', ip: IP1, mac: MAC1 });
    const out = await B.handleBukaBlokir(db, { text: 'buka', phone: ADMIN, isAdmin: true,
      messageId: 'm2', quotedId: 'alert-9', quotedText: '', ...h });
    ok(out.executed && h.calls.length === 2, 'quote via peta messageId berhasil');
    const old = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'm3', quotedId: 'alert-9', quotedText: '', ...harness([{ ip: IP1, mac: MAC1 }]) });
    ok(!old.executed && /sudah dibuka/.test(old.reply), 'quote peringatan lama sudah dibuka ditolak');
  }
  /* extract quoted Baileys */
  {
    const q = B.extractQuotedAlert({ extendedTextMessage: { text: 'BUKA', contextInfo: {
      stanzaId: 'alert-9', quotedMessage: { conversation: alertText(IP1, MAC1) } } } });
    ok(q.quotedId === 'alert-9' && q.quotedText.includes('Brute'), 'extract contextInfo/stanzaId/quotedMessage');
  }
  /* 2 non-admin/seller/teknisi/nomor mirip: isAdmin false dari wiring persis */
  for (const [label, phone] of [['non-admin', '6281200000999'], ['seller', '6281200000002'],
      ['teknisi', '6281200000003'], ['nomor mirip admin', ADMIN + '9']]) {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone, isAdmin: false,
      messageId: 'x-' + label, quotedText: alertText(IP1, MAC1), ...h });
    ok(out.handled && !out.executed && h.calls.length === 0 && /khusus admin/.test(out.reply),
      label + ' ditolak tanpa eksekusi');
  }
  /* 3 tanpa quote: daftar bernomor + BUKA 1 (gateway tanpa quote) */
  {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }, { ip: IP2, mac: '' }]);
    const list = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'L1', ...h });
    ok(list.listed === 2 && /BUKA 1/.test(list.reply) && h.calls.length === 0, 'BUKA tanpa quote daftar bernomor');
    ok(list.reply.includes(IP1) && list.reply.includes(MAC1), 'daftar IP/MAC utuh khusus admin');
    const pick = await B.handleBukaBlokir(db, { text: 'Buka 1', phone: ADMIN, isAdmin: true,
      messageId: 'L2', ...h });
    ok(pick.executed && h.calls.length === 2, 'BUKA 1 membuka nomor 1');
    const bad = await B.handleBukaBlokir(db, { text: 'BUKA 9', phone: ADMIN, isAdmin: true,
      messageId: 'L3', ...h });
    ok(!bad.executed && /tidak ada|belum diminta/.test(bad.reply), 'BUKA 9 nomor salah ditolak');
  }
  /* daftar kosong */
  {
    const db = freshDb(); const h = harness([]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true, messageId: 'E1', ...h });
    ok(!out.executed && /Tidak ada blokir/.test(out.reply), 'daftar kosong jujur');
  }
  /* 4 quote pesan lain / ambigu / rusak / hilang */
  const cases = [
    ['quote pesan lain', 'halo apa kabar', /bukan peringatan/],
    ['banyak IP ambigu', alertText(IP1, '') + '\nIP: ' + IP2, /lebih dari satu/],
    ['banyak MAC ambigu', alertText('', MAC1) + '\nMAC: ' + MAC2, /lebih dari satu/],
    ['format IP rusak', '🚨 Peringatan keamanan brute force\nIP: 999.1.1.1', /rusak|tidak ditemukan/],
    ['format MAC rusak', '🚨 Peringatan keamanan brute force\nMAC: ZZ:BB:CC:00:00:01', /rusak|tidak ditemukan/],
    ['keduanya hilang', '🚨 Peringatan keamanan brute force hotspot diblokir', /tidak ditemukan/],
  ];
  for (const [label, qt, re] of cases) {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'c-' + label, quotedText: qt, ...h });
    ok(!out.executed && h.calls.length === 0 && re.test(out.reply), label + ' tidak eksekusi');
  }
  /* IP hilang (MAC saja) + MAC hilang (IP saja): lengkapi pasangan aktif */
  {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'only-mac', quotedText: alertText('', MAC1), ...h });
    ok(out.executed && h.calls.length === 2, 'IP hilang di quote: pasangan IP aktif ikut dibuka');
  }
  {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'only-ip', quotedText: alertText(IP1, ''), ...h });
    ok(out.executed && h.calls.length === 2, 'MAC hilang di quote: pasangan MAC aktif ikut dibuka');
  }
  /* sasaran tidak ada di daftar aktif */
  {
    const db = freshDb(); const h = harness([{ ip: IP2, mac: MAC2 }]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'gone', quotedText: alertText(IP1, MAC1), ...h });
    ok(!out.executed && h.calls.length === 0 && /tidak aktif|sudah dibuka/.test(out.reply),
      'sasaran tidak aktif tidak eksekusi');
  }
  /* 5 MikroTik gagal total + retry aman */
  {
    const db = freshDb(); let fail = true;
    const h = harness([{ ip: IP1, mac: MAC1 }], () => fail
      ? { success: false, found: true, message: 'timeout' } : { success: true, found: true });
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'f1', quotedText: alertText(IP1, MAC1), ...h });
    ok(!out.executed && /gagal di MikroTik/.test(out.reply) && !/Blokir dibuka/.test(out.reply),
      'MikroTik gagal/timeout konfirmasi jujur');
    fail = false;
    const retry = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'f2', quotedText: alertText(IP1, MAC1), ...h });
    ok(retry.executed, 'retry sesudah gagal aman berhasil');
  }
  /* parsial IP terbuka MAC gagal + sebaliknya */
  for (const failKind of ['mac', 'ip']) {
    const db = freshDb(); let fail = true;
    const h = harness([{ ip: IP1, mac: MAC1 }], (t) => {
      const kind = t.ip ? 'ip' : 'mac';
      return fail && kind === failKind
        ? { success: false, found: true, message: 'timeout' } : { success: true, found: true };
    });
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'p-' + failKind, quotedText: alertText(IP1, MAC1), ...h });
    ok(out.partial && /SEBAGIAN/.test(out.reply) && !/Blokir dibuka/.test(out.reply),
      'parsial ' + failKind + ' gagal: jujur tidak mengaku penuh');
    fail = false;
    const retry = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'p2-' + failKind, quotedText: alertText(IP1, MAC1), ...h });
    ok(retry.executed, 'retry parsial ' + failKind + ' berhasil');
  }
  /* listBlocks gagal: tertahan + retry */
  {
    const db = freshDb(); let down = true; const calls = [];
    const opts = { text: 'BUKA', phone: ADMIN, isAdmin: true, messageId: 'd1',
      quotedText: alertText(IP1, MAC1),
      listBlocks: async () => { if (down) throw new Error('router timeout'); return [{ ip: IP1, mac: MAC1 }]; },
      unblock: async (t) => { calls.push(t); return { success: true, found: true }; } };
    const out = await B.handleBukaBlokir(db, opts);
    ok(out.held && calls.length === 0, 'daftar aktif tak terbaca tertahan tanpa eksekusi');
    down = false;
    const retry = await B.handleBukaBlokir(db, { ...opts, messageId: 'd2' });
    ok(retry.executed, 'retry sesudah daftar terbaca berhasil');
  }
  /* 6 maintenance / pause WA */
  for (const [label, extra] of [['maintenance', { maintenance: true }], ['pause WA', { waPaused: true }]]) {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    const out = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'h-' + label, quotedText: alertText(IP1, MAC1), ...extra, ...h });
    ok(out.held && h.calls.length === 0 && /ditahan|dijeda/.test(out.reply), label + ' tertahan tanpa eksekusi');
    const after = await B.handleBukaBlokir(db, { text: 'BUKA', phone: ADMIN, isAdmin: true,
      messageId: 'h2-' + label, quotedText: alertText(IP1, MAC1), ...h });
    ok(after.executed, label + ' selesai: BUKA berikutnya jalan (klaim tidak termakan)');
  }
  /* maintenance helper tabel lock */
  {
    const db = freshDb();
    ok(B.bruteMaintenanceActive(db) === false, 'tanpa tabel lock maintenance false');
    db.exec("CREATE TABLE money_maintenance_lock (id INTEGER PRIMARY KEY, active INTEGER); INSERT INTO money_maintenance_lock VALUES (1,1)");
    ok(B.bruteMaintenanceActive(db) === true, 'lock aktif terbaca');
  }
  /* bukan perintah BUKA */
  {
    const db = freshDb(); const h = harness([{ ip: IP1, mac: MAC1 }]);
    const out = await B.handleBukaBlokir(db, { text: 'menu', phone: ADMIN, isAdmin: true, messageId: 'n1', ...h });
    ok(out.handled === false && h.calls.length === 0, 'bukan BUKA tidak ditangani');
  }
  console.log('\n' + n + ' pemeriksaan BUKA lulus');
})().catch((e) => { console.error(e); process.exit(1); });
