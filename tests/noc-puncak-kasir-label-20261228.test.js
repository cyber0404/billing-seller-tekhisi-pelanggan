// Puncak Hari Ini /noc tidak terpotong + label histori kasir
// diperjelas (riwayat sendiri) + auto-refresh saat dibuka kembali.
// Keputusan Imam 2026-12-28.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const noc = read('views/admin/mikrotik_display.ejs');
// Nilai puncak terstruktur per arah, bukan satu string nowrap.
assert.ok(noc.includes('peak-dir peak-down'), 'arah unduh kesatuan nowrap');
assert.ok(noc.includes('peak-dir peak-up'), 'arah unggah kesatuan nowrap');
assert.ok(noc.includes('.peak-dir{white-space:nowrap'), 'CSS peak-dir nowrap');
assert.ok(/combined-stat:not\(\.speedometer\) \.combined-value\{\s*white-space:normal/.test(noc),
  'nilai puncak boleh turun baris di pemisah');
assert.ok(noc.includes('font-size:clamp(15px,1.45vw,23px)'), 'font puncak ikut lebar kolom desktop/TV');
assert.ok(noc.includes('font-size:clamp(14px,4.4vw,20px)'), 'font puncak HP');
assert.ok(!noc.includes('`↓ ${fmtIdTrim(peakToday.rxMbps)} / ↑'),
  'string puncak lama satu baris sudah hilang');
assert.ok(noc.includes('↓ Unduh') && noc.includes('↑ Unggah'), 'label arah puncak jelas per baris');
assert.ok(noc.includes('peak-stat') && noc.includes('month-stat'), 'kartu puncak/bulan scoped');
assert.ok(noc.includes('month-note'), 'catatan bulan per chip ringkas tidak kepotong');

const api = read('routes/customerAPI.js');
assert.ok(api.includes("scope: isCashierApi(req) ? 'cashier_own' : 'all'"),
  'meta scope kasir sendiri');
assert.ok(api.includes('scopeLabel: paidScopeLabel'), 'meta label pemilik total');
assert.ok(api.includes("'Kasir ' + String(selectedCashier.name"), 'label nama kasir login');

const frag = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminPaidHistoryFragment.kt');
assert.ok(frag.includes('riwayat sendiri'), 'label kasir riwayat sendiri');
assert.ok(frag.includes('hanya pembayaran yang kasir ini terima'), 'catatan total kasir');
assert.ok(frag.includes('semua penerima'), 'label admin semua penerima');
assert.ok(frag.includes('override fun onResume()'), 'auto-refresh onResume');
assert.ok(frag.includes('firstResume'), 'resume pertama tidak dobel muat');
const layout = read('android-app/app/src/main/res/layout/fragment_admin_paid_history.xml');
assert.ok(layout.includes('@+id/tv_total_paid_label'), 'label total punya id');

console.log('noc-puncak-kasir-label-20261228: OK');
