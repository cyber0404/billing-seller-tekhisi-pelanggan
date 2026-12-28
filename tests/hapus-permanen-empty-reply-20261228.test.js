'use strict';
/* Hapus Permanen gagal "Tried to process unknown reply: !empty"
   (Imam 2026-12-28, HERDI RW). RouterOS 7 membalas !empty untuk
   perintah tanpa data (print tidak ada hasil / set / remove),
   lalu !done sebagai balasan terakhir. Library node-routeros lama
   tidak kenal !empty -> unknown -> promise ditolak, sehingga query
   sesi aktif kosong dan query ulang secret sesudah remove gagal.
   Fixture saja, tidak ada pelanggan/MikroTik asli disentuh.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/hapus-permanen-empty-reply-20261228.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Channel } = require('node-routeros/dist/Channel');
const { Receiver } = require('node-routeros/dist/connector/Receiver');
const { RosException } = require('node-routeros/dist/RosException');
const { applyMikrotikChannelPatches } =
  require('../utils/mikrotikChannelPatch');

const ROOT = path.join(__dirname, '..');
const logs = [];
applyMikrotikChannelPatches({
  Channel, Receiver, RosException,
  logger: { warn: (m) => logs.push(String(m)), error: () => {} }
});

function fakeChannel() {
  const connector = {
    written: null,
    read() {},
    write(params) { this.written = params; },
    stopRead() {}
  };
  return { channel: new Channel(connector), connector };
}

test('query sesi aktif kosong: !empty lalu !done = [] bukan error', async () => {
  const { channel } = fakeChannel();
  const p = channel.write(['/ppp/active/print', '?name=herdi-pppoe']);
  channel.processPacket(['!empty']);
  channel.processPacket(['!done']);
  assert.deepEqual(await p, []);
});

test('alur hapus secret: ada -> disable/remove !empty -> query ulang kosong', async () => {
  // 1) Query secret ketemu satu.
  let f = fakeChannel();
  let p = f.channel.write(['/ppp/secret/print', '?name=herdi-pppoe']);
  f.channel.processPacket(['!re', '=.id=*1', '=name=herdi-pppoe',
    '=service=pppoe', '=disabled=false']);
  f.channel.processPacket(['!done']);
  const rows = await p;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['.id'], '*1');

  // 2) Disable + remove: perintah tanpa data membalas !empty + !done.
  for (const cmd of ['/ppp/secret/set', '/ppp/secret/remove']) {
    f = fakeChannel();
    p = f.channel.write([cmd, '=.id=*1']);
    f.channel.processPacket(['!empty']);
    f.channel.processPacket(['!done']);
    assert.deepEqual(await p, [], cmd);
  }

  // 3) Query ulang verifikasi secret sudah 0: !empty + !done = [].
  f = fakeChannel();
  p = f.channel.write(['/ppp/secret/print', '?name=herdi-pppoe']);
  f.channel.processPacket(['!empty']);
  f.channel.processPacket(['!done']);
  assert.deepEqual(await p, []);
});

test('balasan lain tetap jujur: !trap dan unknown selain !empty ditolak', async () => {
  let f = fakeChannel();
  let p = f.channel.write(['/ppp/secret/remove', '=.id=*9']);
  f.channel.processPacket(['!trap', '=message=no such item',
    '.tag=' + f.channel.id]);
  await assert.rejects(p, /no such item/);

  f = fakeChannel();
  p = f.channel.write(['/ppp/secret/print']);
  f.channel.processPacket(['!fatal', '=message=session closed',
    '.tag=' + f.channel.id]);
  await assert.rejects(p, /UNKNOWNREPLY|unknown reply/i);
});

test('patch idempoten: pasang dua kali tag tidak dobel, !empty tetap aman', async () => {
  applyMikrotikChannelPatches({
    Channel, Receiver, RosException,
    logger: { warn: () => {}, error: () => {} }
  });
  const { channel, connector } = fakeChannel();
  const p = channel.write(['/ppp/active/print', '?name=x']);
  assert.equal(connector.written.filter((w) => w.startsWith('.tag=')).length, 1);
  channel.processPacket(['!empty']);
  channel.processPacket(['!done']);
  assert.deepEqual(await p, []);
});

test('mikrotikService memakai patch bersama, bukan reject !empty', () => {
  const src = fs.readFileSync(path.join(ROOT, 'services/mikrotikService.js'), 'utf8');
  assert.match(src, /applyMikrotikChannelPatches/);
  assert.doesNotMatch(src, /once\('unknown'[\s\S]{0,200}reject\(new RosException/);
  const util = fs.readFileSync(path.join(ROOT, 'utils/mikrotikChannelPatch.js'), 'utf8');
  assert.match(util, /!empty/);
});
