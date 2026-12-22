'use strict';
/* Regresi batch/label stok, nomor WA cetak, templat, teks seller/voucher,
   dan paket 30-Hari yang sengaja dimatikan Imam. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (actual, expected, name) => {
  assert.strictEqual(actual, expected, `${name}: ${actual} !== ${expected}`);
  n++; console.log('ok -', name);
};

const {
  voucherStatusLabel, normalizePrintPhone, pickPrintPhone
} = require('../utils/voucherSourceSummary');

// Status voucher berbahasa Indonesia, termasuk seen.
eq(voucherStatusLabel('seen'), 'Terlihat di MikroTik', 'status seen Indonesia');
eq(voucherStatusLabel('suspended'), 'Ditangguhkan', 'status suspended Indonesia');
eq(voucherStatusLabel('used'), 'Terpakai', 'status used Indonesia');
eq(voucherStatusLabel('aneh'), 'Status tidak dikenal', 'status asing jujur');

// Nomor WA cetak: tidak pernah +0.../+08..., string admin dibaca utuh,
// company_whatsapp jadi cadangan sebelum company_phone.
eq(normalizePrintPhone('087800000001'), '+6287800000001', 'nomor 0878 tidak tercetak +0878');
eq(normalizePrintPhone('0812-0000-0001'), '+6281200000001', 'nomor 08 dinormalkan +62');
eq(normalizePrintPhone('+62 812-0000-0001'), '+6281200000001', 'nomor +62 tetap');
eq(normalizePrintPhone('6281200000001'), '+6281200000001', 'nomor 62 diberi +');
eq(normalizePrintPhone('81200000001'), '+6281200000001', 'nomor 8 diberi +62');
eq(
  pickPrintPhone({ whatsapp_admin_numbers: '081200000001,081300000002' }),
  '+6281200000001',
  'string admin numbers tidak jadi +0'
);
eq(
  pickPrintPhone({ whatsapp_admin_numbers: ['08xxxx', '081300000002'] }),
  '+6281300000002',
  'nomor admin tidak valid dilewati'
);
eq(
  pickPrintPhone({ whatsapp_admin_numbers: [], company_whatsapp: '081200000001', company_phone: '081300000002' }),
  '+6281200000001',
  'company_whatsapp dipakai sebelum company_phone'
);
eq(
  pickPrintPhone({ whatsapp_admin_numbers: 'bukan-nomor', company_whatsapp: '', company_phone: '0210000000' }),
  '+62210000000',
  'company_phone jadi cadangan terakhir'
);
eq(pickPrintPhone({}), '', 'tanpa nomor = kosong, bukan +0');

// Sintaks JS inline semua halaman terkait (menangkap } ekstra).
const viewFiles = [
  'views/admin/vouchers.ejs',
  'views/admin/vouchers_packages.ejs',
  'views/admin/vouchers_orders.ejs',
  'views/admin/agents.ejs',
  'views/admin/agent_reports.ejs',
  'views/admin/print_vouchers.ejs',
  'views/agent/print_thermal_voucher.ejs'
];
for (const file of viewFiles) {
  const scripts = [...read(file).matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1].replace(/<%[-=]?[\s\S]*?%>/g, '0'));
  scripts.forEach((script, i) => {
    let valid = true;
    try { new Function(script); } catch (_) { valid = false; }
    ok(`sintaks JS ${file} #${i}`, valid);
  });
}

const vouchers = read('views/admin/vouchers.ejs');
const packages = read('views/admin/vouchers_packages.ejs');
const orders = read('views/admin/vouchers_orders.ejs');
const agents = read('views/admin/agents.ejs');
const reports = read('views/admin/agent_reports.ejs');
const printBatch = read('views/admin/print_vouchers.ejs');
const printThermal = read('views/agent/print_thermal_voucher.ejs');
const adminPortal = read('routes/adminPortal.js');
const agentPortal = read('routes/agentPortal.js');
const locale = JSON.parse(read('locales/id.json'));

// Label batch jujur: angka batch tercatat Billing, bukan stok MikroTik.
ok('label voucher batch terpakai', vouchers.includes('Voucher batch terpakai')
  && !vouchers.includes('Batch terpakai'));
ok('tidak klaim stok batch', !vouchers.includes('Stok batch')
  && vouchers.includes('Voucher batch siap terverifikasi'));
ok('filter batch menjelaskan batch lama di luar filter',
  vouchers.includes('Di luar hasil filter/pencarian ini ada')
  && vouchers.includes('router lain dan/atau tanpa router tercatat')
  && vouchers.includes('Lihat Semua Router'));
ok('batch dibedakan dari stok MikroTik',
  vouchers.includes('bukan stok MikroTik')
  && vouchers.includes('terpisah dari batch tercatat Billing')
  && vouchers.includes('Stok MikroTik di atas berasal dari pengguna hotspot'));
ok('status seen di halaman batch', vouchers.includes("seen: 'Terlihat di MikroTik'"));

// 30-Hari: nonaktif sengaja dimatikan, metadata lama dibedakan dari
// paket utama, tidak diberi harga/diaktifkan dari UI mana pun di sini.
ok('paket 30-Hari badge nonaktif Imam',
  packages.includes('Nonaktif — sengaja dimatikan Imam'));
ok('harga paket utama vs metadata lama dibedakan',
  packages.includes('Paket utama: belum ada di tabel paket')
  && packages.includes('Metadata lama MikroTik: Rp')
  && packages.includes('bukan harga paket utama dan tidak dipakai'));
ok('aksi 30-Hari belum di tabel bukan tambah paket',
  packages.includes('locked30 && p.not_in_package_table'));
ok('form harga paket nonaktif tidak dipaksa',
  packages.includes('id="form_price" type="number" inputmode="numeric" min="0" step="1"')
  && !packages.includes('id="form_price" type="number" min="500" required')
  && packages.includes('Paket nonaktif boleh Rp0')
  && packages.includes('priceEl.required = active'));
ok('form 30-Hari harga/status dikunci',
  packages.includes('priceEl.disabled = locked')
  && packages.includes('activeEl.disabled = locked')
  && packages.includes("activeEl.value = '0'"));
ok('simpan paket aktif wajib harga, nonaktif boleh Rp0',
  packages.includes('Paket aktif wajib diisi harga minimal Rp500. Paket nonaktif boleh Rp0.'));
ok('dropdown buat batch 30-Hari nonaktif + metadata lama',
  vouchers.includes('Nonaktif, sengaja dimatikan Imam (metadata lama MikroTik Rp')
  && vouchers.includes('bukan harga paket utama')
  && vouchers.includes('disabled>${esc(label)}</option>'));
ok('buat batch 30-Hari ditolak UI',
  vouchers.includes('Batch baru tidak dibuat dari halaman ini'));
ok('harga seller 30-Hari dikunci',
  agents.includes('Harga dan status aktif tidak diubah dari halaman ini')
  && agents.includes('is_active: !locked30 && activeEl && activeEl.checked ? 1 : 0'));

// Templat khusus kosong terisi bawaan di UI dan server.
ok('templat UI kosong diisi bawaan',
  vouchers.includes('function fillEmptyTemplateDefaults()')
  && vouchers.includes('fillEmptyTemplateDefaults();\n  function getRouterId')
  || vouchers.includes('fillEmptyTemplateDefaults()'));
ok('templat server kosong diisi bawaan',
  adminPortal.includes('const DEFAULT_VOUCHER_TEMPLATE')
  && adminPortal.includes('function voucherTemplateWithDefaults')
  && adminPortal.includes('voucherTemplateWithDefaults(\n    settings.voucher_print_template_header')
  && adminPortal.includes('voucherTemplateWithDefaults(req.body.header'));
ok('templat bawaan punya penanda voucher + WA',
  adminPortal.includes('%username%') && adminPortal.includes('WA: %phone%'));

// Cetak memakai satu helper nomor WA.
ok('cetak batch pakai printPhone helper',
  adminPortal.includes('printPhone: pickPrintPhone(settings)')
  && printBatch.includes("typeof printPhone !== 'undefined'")
  && !printBatch.includes('whatsapp_admin_numbers[0]'));
ok('cetak struk seller pakai printPhone + company_whatsapp',
  agentPortal.includes("company_whatsapp: getSetting('company_whatsapp', '')")
  && agentPortal.includes('printPhone: pickPrintPhone(settings)')
  && printThermal.includes("typeof printPhone !== 'undefined'")
  && !printThermal.includes('whatsapp_admin_numbers[0]'));
ok('templat cetak server pakai helper WA',
  (adminPortal.match(/const phone = pickPrintPhone\(settings\);/g) || []).length >= 2);

// Teks seller/voucher Indonesia.
const surfaces = [vouchers, packages, orders, agents, reports, printBatch, printThermal].join('\n');
for (const phrase of [
  'Style Print', 'Template Print', 'Template Custom', 'Hotspot User Profile',
  'Prefix Kode', 'Fee Tagihan', 'Topup Saldo', 'Harga Master',
  'Profit Seller', 'Print Thermal', 'Sukses (Fulfilled)', 'Lunas (Paid)',
  'transaksi agent', 'Fee/Profit'
]) {
  ok(`teks Inggris hilang: ${phrase}`, !surfaces.includes(phrase));
}
ok('locale gaya cetak Indonesia',
  locale.admin.vouchers.print_style === 'Gaya Cetak'
  && locale.admin.vouchers.template.header.startsWith('Bagian atas')
  && locale.admin.vouchers.template.row.startsWith('Baris voucher')
  && locale.admin.vouchers.template.footer.startsWith('Bagian bawah'));
ok('locale seller Indonesia',
  locale.admin.agents.table.billing_fee === 'Komisi Tagihan'
  && locale.admin.agents.topup.title === 'Isi Saldo Seller Voucher'
  && locale.agent.print_thermal === 'Cetak Struk'
  && locale.agent.receipt.password === 'KATA SANDI');

// Laporan seller: username berawalan @ tidak jadi @@.
ok('opsi laporan seller tanpa @@',
  reports.includes("String(a.username || '').replace(/^@+/, '')")
  && reports.includes('nameHasUsername'));
ok('label seller tanpa @@ di modal + struk',
  agents.includes('function sellerLabel(name, username)')
  && printThermal.includes("String(tx.agent_username || '').replace(/^@+/, '')"));

console.log(`\n${n} pemeriksaan lulus`);
