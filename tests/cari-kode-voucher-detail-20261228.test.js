'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildVoucherCodeDetail, parseCommentExpiry } =
  require('../utils/voucherCodeDetail');

const checkedAt = new Date('2026-12-28T13:00:00+07:00');

test('online: status/IP/MAC/device/sisa/mulai login dari MikroTik', () => {
  const d = buildVoucherCodeDetail({
    user: { name: '7dbyux', profile: '7-Hari', comment: 'jan/04/2027 12:00:00',
      uptime: '1d01:00:00', limitUptime: '', macAddress: 'AA:BB:CC:DD:EE:FF' },
    active: { user: '7dbyux', address: '192.168.200.10',
      macAddress: 'AA:BB:CC:DD:EE:FF', uptime: '02:00:00',
      sessionTimeLeft: '6d23:00:00', loginBy: 'http-chap', profile: '7-Hari' },
    validity: '7d', deviceName: 'Galaxy-A15', checkedAt
  });
  assert.equal(d.online, true);
  assert.equal(d.status_label, 'Online (sedang dipakai)');
  assert.equal(d.profile_name, '7-Hari');
  assert.equal(d.batas_durasi, '7 hari (7d)');
  assert.equal(d.sudah_terpakai, '1 hari 1 jam');
  assert.equal(d.sisa_waktu, '6 hari 23 jam');
  assert.match(d.mulai_login_display, /28 Des 2026.*11\.00 WIB/);
  assert.match(d.berakhir_display, /04 Jan 2027.*12\.00 WIB/);
  assert.equal(d.ip, '192.168.200.10');
  assert.equal(d.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(d.device_name, 'Galaxy-A15');
  assert.equal(d.comment, 'jan/04/2027 12:00:00');
  assert.match(d.checked_at_display, /28 Des 2026.*13\.00 WIB/);
});

test('sudah terpakai tidak online: mulai login dari berakhir-validity', () => {
  const d = buildVoucherCodeDetail({
    user: { name: 'abc123', profile: '1-Hari', comment: 'dec/29/2026 10:00:00',
      uptime: '05:00:00' },
    active: null, validity: '1d', checkedAt
  });
  assert.equal(d.online, false);
  assert.equal(d.used, true);
  assert.equal(d.status_label, 'Sudah terpakai (tidak online)');
  assert.match(d.mulai_login_display, /28 Des 2026.*10\.00 WIB/);
  assert.equal(d.sisa_waktu, '21 jam');
  assert.equal(d.ip, null);
  assert.equal(d.device_name, null);
});

test('belum terpakai: tidak mengarang sisa/mulai/berakhir', () => {
  const d = buildVoucherCodeDetail({
    user: { name: 'xyz789', profile: '7-Jam',
      comment: 'vc-43-12.28.26-Ube 7h', uptime: '0s' },
    active: null, validity: '7h', checkedAt
  });
  assert.equal(d.used, false);
  assert.equal(d.status_label, 'Belum terpakai');
  assert.equal(d.batas_durasi, '7 jam (7h)');
  assert.equal(d.sudah_terpakai, '0 detik');
  assert.equal(d.sisa_waktu, null);
  assert.equal(d.mulai_login_display, null);
  assert.equal(d.berakhir_display, null);
});

test('masa habis + limit-uptime jadi batas/sisa', () => {
  const d = buildVoucherCodeDetail({
    user: { name: 'old1', profile: '7-Jam', comment: 'dec/28/2026 12:00:00',
      uptime: '07:00:00', limitUptime: '7h' },
    active: null, validity: '7h', checkedAt
  });
  assert.equal(d.expired, true);
  assert.equal(d.sisa_waktu, 'Habis');
  assert.match(d.status_label, /masa aktif habis/);
});

test('comment generate bukan tanggal kedaluwarsa', () => {
  assert.equal(parseCommentExpiry('vc-17-12.28.26-Ube 7d'), null);
  assert.ok(parseCommentExpiry('2027-01-04 12:00:00') instanceof Date);
});

test('endpoint + APK menampilkan detail, sensor seller lain', () => {
  const root = path.join(__dirname, '..');
  const api = fs.readFileSync(path.join(root, 'routes/customerAPI.js'), 'utf8');
  const block = api.slice(api.indexOf('/agent/voucher-code/search'),
    api.indexOf('/agent/pay-invoice'));
  assert.match(block, /getHotspotActiveByUser/);
  assert.match(block, /getDhcpLeaseByMac/);
  assert.match(block, /buildVoucherCodeDetail/);
  assert.match(block, /seller lain disembunyikan/);
  const kt = fs.readFileSync(path.join(root,
    'android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt'), 'utf8');
  for (const label of ['Batas durasi', 'Sudah terpakai', 'Sisa waktu',
    'Mulai login', 'Berakhir', 'Nama device', 'Waktu pengecekan',
    'ONLINE (sedang dipakai)']) {
    assert.ok(kt.includes(label), 'APK menampilkan ' + label);
  }
});
