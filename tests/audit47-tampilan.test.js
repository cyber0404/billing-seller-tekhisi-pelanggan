'use strict';
/* Perbaikan tampilan: NOC ticker, log dobel/false/IP, Dibayar Oleh
   debug, label ACS/OLT satu bahasa, peta AP riwayat/nama ganda,
   memori Monitoring vs Dashboard/NOC satu sumber, SSL jelas.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit47-tampilan.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const CANON = 'ACS menghitung modem yang sudah lapor (inform TR-069) ke ACS; ' +
  'OLT menghitung semua ONU terdaftar di PON. Selisih kecil wajar, bukan modem hilang.';

test('NOC: ticker/footer setinggi isi, teks kecil tidak dikunci potong, Chat AI tidak diubah', () => {
  const noc = read('views/admin/mikrotik_display.ejs');
  const b = noc.slice(noc.indexOf('Perbaikan teks kecil NOC terpotong'));
  assert.ok(b.length > 400);
  assert.match(b, /\.noc-ticker-bar\{height:auto!important;min-height:32px/);
  assert.match(b, /\.ticker-badge,\.ticker-credit,\.ticker-time\{[^}]*white-space:normal/);
  assert.match(b, /\.vital-val,\.combined-sub\{display:block;-webkit-line-clamp:unset/);
  assert.match(b, /\.center-section>\*\{overflow-y:auto/);
  assert.match(b, /@media screen and \(max-width:640px\)/);
  /* Keputusan Imam: posisi Chat AI tidak disentuh blok ini. */
  assert.doesNotMatch(b.slice(0, b.indexOf('</style>')), /\.noc-chat-fab\{/);
});

test('log aktivitas: dedupe 3x tampilan, detail false bersih, IP utuh khusus admin', () => {
  const audit = require('../services/auditTrailService');
  const base = {
    action: 'LOGIN', entity_type: 'admin_login', entity_id: 'admin',
    actor_type: 'admin', actor_id: '1', actor_name: 'Admin',
    details: { message: 'Login berhasil dari 192.168.4.53', aktif: false, kosong: null },
    ip_address: '192.168.4.53', user_agent: 'Chrome'
  };
  const rows = [0, 5, 9].map((detik) => ({
    ...base, created_at: new Date(Date.UTC(2026, 11, 25, 5, 0, detik)).toISOString()
  }));
  rows.push({ ...base, created_at: new Date(Date.UTC(2026, 11, 25, 6, 0, 0)).toISOString() });
  const hasil = audit.dedupeAuditRows(rows);
  assert.equal(hasil.length, 2);
  assert.equal(hasil[0].duplicate_count, 3);
  assert.equal(audit.maskIpAddress('192.168.4.53'), '192.168.••.••');
  assert.equal(audit.maskIpAddress('::ffff:203.0.113.9'), '203.0.••.••');
  assert.equal(audit.maskIpAddress('::1'), 'Server ini');
  const detail = audit.auditDetailsLabel({
    aktif: false, status: 'false', amount: 150000, ip: '10.0.0.7',
    reason: 'kredensial_salah', objek: { a: 1 }
  });
  assert.doesNotMatch(detail, /false|null/);
  assert.match(detail, /Nominal: Rp 150\.000/);
  // Admin utama: IP utuh di label detail + pesan; helper
  // maskIpAddress non-admin tetap tersamar (di atas).
  assert.match(detail, /IP: 10\.0\.0\.7/);
  assert.equal(audit.fullIpAddress('::ffff:192.168.4.53'), '192.168.4.53');
  assert.equal(audit.fullIpAddress('127.0.0.1'), '127.0.0.1');
  assert.match(audit.auditMessageLabel(base.details), /192\.168\.4\.53/);
  const view = read('views/admin/audit_logs.ejs');
  assert.match(view, /duplicate_count/);
  assert.match(view, /ip_address_label/);
  assert.match(view, /details_label/);
});

test('tagihan Dibayar Oleh: debug mentah dibersihkan, catatan manusia tetap', () => {
  const { paidByLabel, invoiceNotesLabel } = require('../utils/invoiceDisplay');
  assert.equal(paidByLabel('WA Bot Admin'), 'Admin lewat WhatsApp');
  assert.equal(paidByLabel('Agent Budi (@budi)'), 'Seller Budi (@budi)');
  assert.equal(paidByLabel('false'), '-');
  assert.equal(paidByLabel('{"ref":"x"}'), '-');
  assert.equal(paidByLabel('Kasir Sari (@sari)'), 'Kasir Sari (@sari)');
  assert.equal(
    invoiceNotesLabel('Paid via WhatsApp Command (nominal 150000) | ref=abc123 | Transfer BRI'),
    'Dibayar lewat perintah WhatsApp • Transfer BRI');
  assert.equal(invoiceNotesLabel('false | null'), '');
  assert.equal(invoiceNotesLabel('Tunai | Tunai'), 'Tunai');
  const billing = read('views/admin/billing.ejs');
  assert.match(billing, /inv\.paid_by_label/);
  assert.match(billing, /inv\.notes_label/);
  assert.doesNotMatch(billing, /<div><%=\s*inv\.notes\s*%><\/div>/);
});

test('angka ACS dashboard/NOC vs ACS vs OLT: label sumber satu bahasa', () => {
  for (const f of ['views/admin/dashboard.ejs', 'views/admin/acs.ejs',
    'views/admin/olts.ejs', 'views/admin/mikrotik_display.ejs']) {
    assert.ok(read(f).includes(CANON), f + ' kalimat kanonis');
  }
  const dash = read('views/admin/dashboard.ejs');
  assert.match(dash, /Total Modem \(ACS\)/);
  assert.match(dash, /Total ONU \(OLT\)/);
  const noc = read('views/admin/mikrotik_display.ejs');
  assert.match(noc, /Modem yang Sudah Lapor ke ACS/);
  assert.match(noc, /Modem ACS &amp; ONU PON/);
  assert.doesNotMatch(noc, /ONT ACS \$\{Number\(acs\.online\)[^`]*online/);
});

test('peta voucher AP: riwayat offline dedupe, nama ganda dibedakan', () => {
  const ap = require('../services/apVoucherService');
  const ringkasan = ap.classify({
    now: Date.now(),
    secrets: [
      { name: 'ap-satu', service: 'pppoe', disabled: false },
      { name: 'ap-dua', service: 'pppoe', disabled: false }
    ],
    active: [],
    profiles: [
      { secret_name: 'ap-satu', location_name: 'Warung Bu Sari' },
      { secret_name: 'ap-dua', location_name: 'Warung Bu Sari' }
    ],
    customers: []
  });
  assert.equal(ringkasan.items.length, 2);
  const nama = ringkasan.items.map((i) => i.displayName).sort();
  assert.deepEqual(nama, ['Warung Bu Sari (ap-dua)', 'Warung Bu Sari (ap-satu)']);
  const svc = read('services/apVoucherService.js');
  assert.match(svc, /Math\.abs\(h\.at - at\) <= 120000/);
  assert.match(svc, /Gabung riwayat berkunci router/);
  for (const f of ['views/admin/map.ejs', 'views/admin/ap_voucher.ejs']) {
    assert.match(read(f), /Math\.abs\(x\.at-h\.at\)<=120000/, f);
    assert.match(read(f), /Gangguan sekarang: terputus/, f);
  }
});

test('memori Monitoring vs Dashboard/NOC: satu sumber MemAvailable', () => {
  const hm = require('../utils/hostMemory');
  assert.equal(hm.parseMemAvailableBytes('MemTotal: 1000 kB\nMemAvailable: 400 kB\n'),
    400 * 1024);
  const m = hm.hostMemoryFrom(1000, 400);
  assert.equal(m.usedBytes, 600);
  assert.equal(m.percent, 60);
  assert.match(m.label, /cache tidak dihitung terpakai/);
  for (const f of ['services/monitoringService.js', 'services/nocService.js']) {
    const s = read(f);
    assert.match(s, /hostMemory\.getHostMemory\(\)/, f);
    assert.doesNotMatch(s, /hostUsedMem = hostTotalMem - hostFreeMem/, f);
  }
  assert.match(read('views/admin/monitoring.ejs'), /RAM Server Billing/);
  assert.match(read('views/admin/monitoring.ejs'),
    /cache tidak dihitung terpakai \(sama dengan NOC\/Dashboard\)/);
  assert.match(read('views/admin/mikrotik_display.ejs'), /RAM Server Billing/);
});

test('SSL memeriksa jadi status jelas dan tidak macet', () => {
  const svc = read('services/anomalyHealthService.js');
  assert.match(svc, /function certStatusLabel/);
  assert.match(svc, /SSL sedang diperiksa/);
  assert.match(svc, /SSL aman/);
  assert.match(svc, /Sertifikat SSL domain publik/);
  assert.match(svc, /statusLabel: certStatusLabel\(certCache\)/);
  const view = read('views/admin/monitoring.ejs');
  assert.match(view, /c\.statusLabel/);
  assert.match(view, /raw\.n <= 8/);
  assert.doesNotMatch(view, /Date\.now\(\) - last < 30000/);
});
