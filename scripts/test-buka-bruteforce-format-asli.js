'use strict';
/* Regresi 25 Des 2026 19.34/19.35: Imam balas BUKA ke
 * peringatan brute-force, bot tidak merespons/tidak membuka.
 * Akar: parser tidak membaca format peringatan asli watchdog
 * (label markdown + baris status tanpa titik dua) dan pesan
 * fromMe bukan self-chat dibuang. Tes fixture tanpa WA live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const B = require('../services/bruteUnblockService');

const ALERT = [
  '🚨 *PERINGATAN KEAMANAN (BRUTE FORCE DIBLOKIR OTOMATIS)*',
  '',
  'Sistem mendeteksi aktivitas mencurigakan pada Router *Voucher* (10.243.9.9):',
  '',
  '🛡️ *Kategori Serangan:* 🔥 Hotspot Login Brute Force',
  '🌐 *Alamat IP Penyerang:* `10.20.31.162`',
  '📱 *Alamat MAC:* `74:C1:7D:98:70:60`',
  '🔌 *Layanan:* HOTSPOT',
  '👤 *Target User / Voucher:* `ntzm7493, nyyt7843`',
  '📊 *Jumlah Percobaan Gagal:* *6 kali*',
  '',
  '*Status Tindakan:*',
  '• ✅ MAC 74:C1:7D:98:70:60 dimasukkan ke Hotspot IP-Binding (type: blocked)',
  "• ✅ IP 10.20.31.162 dimasukkan ke Firewall Address-List 'BLACKLIST_BRUTEFORCE' (timeout 1 hari)",
  '',
  'Balas pesan ini ketik BUKA untuk membuka blokir.',
].join('\n');

let passed = 0;
const ok = (name, fn) => Promise.resolve().then(fn)
  .then(() => { passed++; console.log('ok -', name); });

(async () => {
  await ok('parser membaca IP+MAC peringatan asli, host router tidak ikut', () => {
    const p = B.parseBruteAlertTargets(ALERT);
    assert.deepStrictEqual(p.ips, ['10.20.31.162']);
    assert.deepStrictEqual(p.macs, ['74:C1:7D:98:70:60']);
    assert.strictEqual(p.ipMalformed, false);
    assert.strictEqual(p.macMalformed, false);
    assert.strictEqual(p.ambiguous, false);
  });
  await ok('baris status saja tetap terbaca', () => {
    const p = B.parseBruteAlertTargets(
      'Peringatan keamanan diblokir\n' +
      '• ✅ MAC 74:C1:7D:98:70:60 dimasukkan ke Hotspot IP-Binding (type: blocked)\n' +
      '• ✅ IP 10.20.31.162 dimasukkan ke Firewall Address-List');
    assert.deepStrictEqual(p.ips, ['10.20.31.162']);
    assert.deepStrictEqual(p.macs, ['74:C1:7D:98:70:60']);
  });
  await ok('MAC tidak terdeteksi bukan malformed', () => {
    const p = B.parseBruteAlertTargets(
      '🚨 *PERINGATAN KEAMANAN (BRUTE FORCE DIBLOKIR OTOMATIS)*\n' +
      '🌐 *Alamat IP Penyerang:* `10.20.31.162`\n' +
      '📱 *Alamat MAC:* `(Tidak terdeteksi)`');
    assert.deepStrictEqual(p.ips, ['10.20.31.162']);
    assert.deepStrictEqual(p.macs, []);
    assert.strictEqual(p.macMalformed, false);
  });
  await ok('quote Baileys extendedText + bungkus ephemeral terbaca', () => {
    const q = B.extractQuotedAlert({ ephemeralMessage: { message: {
      extendedTextMessage: { text: 'BUKA', contextInfo: {
        stanzaId: 'ALERT1',
        quotedMessage: { conversation: ALERT } } } } } });
    assert.strictEqual(q.quotedId, 'ALERT1');
    assert.ok(q.quotedText.includes('PERINGATAN KEAMANAN'));
    const deep = B.extractQuotedAlert({ videoMessage: {
      caption: 'BUKA', contextInfo: { stanzaId: 'ALERT2',
        quotedMessage: { extendedTextMessage: { text: ALERT } } } } });
    assert.strictEqual(deep.quotedId, 'ALERT2');
    assert.ok(deep.quotedText.includes('10.20.31.162'));
  });

  const Database = require('better-sqlite3');
  await ok('balas BUKA membuka IP+MAC dan konfirmasi hasil', async () => {
    const db = new Database(':memory:');
    const opened = [];
    const out = await B.handleBukaBlokir(db, {
      text: 'BUKA', phone: '6281200000000', isAdmin: true,
      messageId: 'BUKA-1934', quotedId: 'ALERT1', quotedText: ALERT,
      listBlocks: async () => [
        { ip: '10.20.31.162', mac: '', routerId: 2, label: 'Voucher' },
        { ip: '', mac: '74:C1:7D:98:70:60', routerId: 2, label: 'Voucher' }],
      unblock: async (t) => { opened.push(t); return { success: true, found: true }; },
    });
    assert.strictEqual(out.executed, true);
    assert.match(out.reply, /Blokir dibuka/);
    assert.deepStrictEqual(opened.map((x) => x.ip || x.mac).sort(),
      ['10.20.31.162', '74:C1:7D:98:70:60']);
    db.close();
  });
  await ok('MikroTik menggantung tetap dibalas, klaim dilepas', async () => {
    const db = new Database(':memory:');
    const out = await B.handleBukaBlokir(db, {
      text: 'BUKA', phone: '6281200000000', isAdmin: true,
      messageId: 'BUKA-HANG', quotedText: ALERT, timeoutMs: 50,
      listBlocks: () => new Promise(() => {}),
      unblock: async () => ({ success: true }),
    });
    assert.strictEqual(out.executed, false);
    assert.match(out.reply, /belum terbaca|batas/);
    db.close();
  });
  await ok('fromMe BUKA persis diteruskan, fromMe lain dibuang', () => {
    const src = fs.readFileSync(path.join(__dirname, '..',
      'services', 'whatsappBot.mjs'), 'utf8');
    assert.match(src, /fromMeBuka = Boolean\(require\('\.\/bruteUnblockService'\)\.parseBukaCommand\(text\)\)/);
    assert.match(src, /if \(!fromMeBuka\) continue;/);
    assert.match(src, /fromMeOwner: fromMeBuka/);
  });
  console.log(passed + '/7 lulus');
})().catch((e) => { console.error(e); process.exit(1); });

/* Regresi 25 Des 20.10: BUKA tetap diam sesudah live.
 * Jalur masuk: append segar diterima, remoteJidAlt (LID)
 * tidak dibuang, balasan ke JID chat asal. */
(async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'whatsappBot.mjs'), 'utf8');
  assert.ok(src.includes("type !== 'notify' && type !== 'append'"), 'append diterima');
  assert.ok(src.includes('15 * 60 * 1000'), 'append hanya segar');
  assert.ok(src.includes('remoteJidAlt: key.remoteJidAlt'), 'remoteJidAlt dipertahankan');
  assert.ok(src.includes('const targetJid = remote;'), 'balas ke JID asal');
  console.log('ok - jalur masuk append/LID/JID asal');
})().catch((e) => { console.error(e); process.exit(1); });

/* Regresi 25 Des 20.17/20.18: BUKA + Buka IP tetap diam.
 * Timestamp Long tidak membuang append; Buka <IP> sah. */
(async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'whatsappBot.mjs'), 'utf8');
  assert.ok(src.includes('rawTs.toNumber'), 'timestamp Long dibaca');
  assert.ok(src.includes('[WA BUKA masuk]'), 'log diagnostik BUKA');
  assert.deepStrictEqual(B.parseBukaCommand('Buka 10.20.31.162'), { index: null, ip: '10.20.31.162' });
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  const opened = [];
  const out = await B.handleBukaBlokir(db, {
    text: 'Buka 10.20.31.162', phone: '6281200000000', isAdmin: true,
    messageId: 'BUKA-IP-2018',
    listBlocks: async () => [
      { ip: '10.20.31.162', mac: '', routerId: 2, label: 'Voucher' },
      { ip: '0.0.0.0', mac: '74:C1:7D:98:70:60', routerId: 2, label: 'Voucher' }],
    unblock: async (t) => { opened.push(t); return { success: true, found: true }; },
  });
  assert.strictEqual(out.executed, true);
  assert.ok(opened.some((x) => x.ip === '10.20.31.162'));
  db.close();
  console.log('ok - Buka IP langsung + timestamp Long + log diagnostik');
})().catch((e) => { console.error(e); process.exit(1); });
