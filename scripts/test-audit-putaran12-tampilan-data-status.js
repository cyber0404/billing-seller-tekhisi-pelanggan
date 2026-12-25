'use strict';
/* Fixture audit putaran 12 kelompok DATA/STATUS/TAMPILAN Android.
   Bukti statis lokal, BUKAN bukti live/HP fisik. Tanpa build/upload. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const kt = (p) => read('android-app/app/src/main/java/net/gobes/billing/' + p);
const layout = (p) => read('android-app/app/src/main/res/layout/' + p);
let n = 0;
const ok = (c, m) => { assert(c, m); n++; console.log('ok -', m); };
const has = (s, re, m) => ok(re.test(s), m);
const lacks = (s, re, m) => ok(!re.test(s), m);

// 1 AdminCrud angka/hidden
{
  const s = kt('ui/admin/AdminCrud.kt');
  has(s, /strictLong/, 'AdminCrud NUMBER dari strictLong');
  has(s, /strictDouble/, 'AdminCrud DECIMAL dari strictDouble');
  has(s, /decimalText/, 'AdminCrud decimalText polos');
  lacks(s, /\.optString\(/, 'AdminCrud tanpa optString');
}
// Util bersama
{
  const j = kt('util/JsonRows.kt');
  has(j, /fun pageMeta/, 'JsonRows pageMeta');
  has(j, /fun pageLabel/, 'JsonRows pageLabel');
  has(j, /mungkin sebagian/, 'pageLabel jujur mungkin sebagian');
  has(j, /fun statusLabelId/, 'JsonRows statusLabelId');
  has(j, /status belum terbaca/, 'status asing belum terbaca');
  const t = kt('util/ThemeManager.kt');
  has(t, /parseTanggalIdMillis/, 'helper tanggal satu');
  has(t, /isLenient = false/, 'parser tanggal non-lenient');
  has(t, /Asia\/Jakarta/, 'zona Asia/Jakarta');
  has(t, /tanggal belum terbaca/, 'tanggal rusak belum terbaca');
}
// 2 Audit log
{
  const s = kt('ui/admin/AdminAuditLogFragment.kt');
  has(s, /pageSize=100/, 'audit pageSize=100');
  has(s, /action_label/, 'audit action_label server');
  has(s, /details_message_label/, 'audit details_message_label server');
  has(s, /Muat Berikutnya/, 'audit tombol muat berikutnya');
  has(s, /pageMeta/, 'audit baca meta');
  has(s, /belum tentu seluruh 90 hari/, 'audit jujur belum tentu seluruh 90 hari');
}
// 3 Pagination
{
  has(kt('ui/admin/AdminCustomersFragment.kt'), /limit=300/, 'pelanggan limit=300');
  has(kt('ui/admin/AdminCustomersFragment.kt'), /pageLabel/, 'pelanggan pageLabel');
  has(kt('ui/admin/AdminExpensesFragment.kt'), /knownLimit = 100/, 'pengeluaran knownLimit 100');
  has(kt('ui/admin/AdminCashInFragment.kt'), /knownLimit = 100/, 'kas masuk knownLimit 100');
  has(kt('ui/admin/AdminVoucherOmzetFragment.kt'), /pageSize=50/, 'omzet pageSize=50');
  has(kt('ui/collector/CollectorHomeFragment.kt'), /knownLimit = 150/, 'kolektor knownLimit 150');
  has(kt('ui/collector/CollectorHistoryFragment.kt'), /knownLimit = 100/, 'riwayat kolektor knownLimit 100');
}
// 4 Deep-link
{
  const a = kt('ui/admin/AdminAllMenusFragment.kt');
  has(a, /putLong\("customer_id"/, 'putLong customer_id');
  has(a, /putLong\("employee_id"/, 'putLong employee_id');
  lacks(a, /putInt\("(customer|employee)_id"/, 'tidak putInt id');
  const g = kt('ui/admin/AdminAgentsFragment.kt');
  has(g, /getLong\("employee_id"/, 'agents getLong employee_id');
  has(g, /agentsSkipped/, 'agents skipped persisten');
}
// 5 Skipped persisten
for (const [f, v] of [
  ['ui/admin/AdminPackagesFragment.kt', 'packagesSkipped'],
  ['ui/admin/AdminExpensesFragment.kt', 'expensesSkipped'],
  ['ui/admin/AdminCashInFragment.kt', 'cashSkipped|skipped'],
  ['ui/agent/AgentHistoryFragment.kt', 'skipped'],
  ['ui/agent/AgentHomeFragment.kt', 'pricesSkipped'],
  ['ui/collector/CollectorHistoryFragment.kt', 'historySkipped'],
  ['ui/collector/CollectorHomeFragment.kt', 'collectorSkipped'],
  ['ui/admin/AdminPaidHistoryFragment.kt', 'paidSkipped'],
]) has(kt(f), new RegExp(v), f + ' skipped ke render');
// 6 Layout default —
for (const f of ['fragment_collector_history.xml', 'fragment_admin_paid_history.xml',
  'fragment_collector_home.xml', 'fragment_tech_profile.xml', 'fragment_tech_home.xml']) {
  const s = layout(f);
  lacks(s, /android:text="Rp ?0"|android:text="0 (Transaksi|Pelanggan)"/,
    f + ' default bukan Rp0/0');
  has(s, /android:text="—"/, f + ' default —');
}
has(kt('ui/collector/CollectorHistoryFragment.kt'), /tvApprovedTotal\.text = "—"/,
  'gagal riwayat kolektor timpa —');
has(kt('ui/tech/TechHomeFragment.kt'), /tvCountAssigned\.text = "—"/,
  'gagal tech home timpa —');
has(kt('ui/admin/AdminHomeFragment.kt'), /markDashUnknown/, 'gagal dashboard admin timpa');
// 7 fetchSeq
for (const f of ['ui/agent/AgentHomeFragment.kt', 'ui/admin/AdminWebhookGatewayFragment.kt',
  'ui/admin/AdminSettingsFragment.kt', 'ui/tech/TechOltFragment.kt',
  'ui/tech/TechProfileFragment.kt', 'ui/tech/TechMikrotikFragment.kt'])
  has(kt(f), /Seq/, f + ' punya seq anti-race');
has(kt('ui/admin/AdminWebhookGatewayFragment.kt'), /logsContainer/,
  'webhook riwayat wadah khusus anti-dobel');
// 8 Status Indonesia
has(kt('ui/admin/AdminCollectorPaymentsFragment.kt'), /statusLabelId/,
  'approval status Indonesia');
has(kt('ui/agent/AgentHistoryFragment.kt'), /statusLabelId/,
  'operator riwayat seller Indonesia');
{
  const w = kt('ui/admin/AdminWhatsAppFragment.kt');
  has(w, /BELUM TERBACA/, 'WA tri-state belum terbaca');
  has(w, /statusLabelId/, 'WA status diterjemahkan');
}
// 9 Opt ketat
{
  const m = kt('ui/tech/TechMikrotikFragment.kt');
  has(m, /strictBoolean\(obj, "active"\)/, 'mikrotik active strictBoolean');
  lacks(m, /\.optBoolean\(/, 'mikrotik tanpa optBoolean');
  lacks(m, /add\(0, "default"\)/, 'mikrotik profil default tidak dikarang');
  has(kt('ui/admin/AdminWebhookGatewayFragment.kt'), /matched_invoice_id/,
    'webhook matched dibaca');
  has(kt('ui/tech/TechProfileFragment.kt'), /strictCount\(stats/,
    'tech profile statistik strictCount');
  has(kt('ui/agent/AgentBillingFragment.kt'), /strictLong/,
    'agent billing deep-link strictLong');
  has(kt('ui/admin/AdminExpensesFragment.kt'), /expId/, 'pengeluaran id ketat');
  has(kt('ui/admin/AdminCashInFragment.kt'), /cashId/, 'kas id ketat');
}
// 10 Tanggal ketat dipakai
for (const f of ['ui/tickets/TicketsFragment.kt', 'ui/collector/CollectorHistoryFragment.kt',
  'ui/invoices/InvoicesFragment.kt', 'ui/admin/AdminVoucherOmzetFragment.kt',
  'ui/tech/TechHomeFragment.kt', 'ui/admin/AdminBackupFragment.kt',
  'ui/admin/AdminPaidHistoryFragment.kt'])
  has(kt(f), /formatTanggalId|parseTanggalIdMillis/, f + ' tanggal ketat');
// 11 Visual
{
  const mo = kt('ui/admin/AdminMonitoringFragment.kt');
  has(mo, /createProgressBar\(percent: Int\?\)|percent: Int\?/,
    'monitoring persen nullable');
  has(kt('ui/admin/AdminInventoryFragment.kt'), /belum terbaca/,
    'inventaris stok belum terbaca disebut');
  has(layout('fragment_admin_home.xml'), /autoSizeTextType/,
    'omzet dashboard autosize');
  const tk = kt('ui/tickets/TicketsFragment.kt');
  has(tk, /dpPx\(420\)/, 'dialog chat dp');
  lacks(tk, /MATCH_PARENT, 700\)/, 'dialog chat bukan 700px');
  for (const f of ['ui/admin/AdminPaidHistoryFragment.kt', 'ui/admin/AdminWhatsAppFragment.kt',
    'ui/admin/AdminBackupFragment.kt', 'ui/admin/AdminSettingsFragment.kt',
    'ui/collector/CollectorHistoryFragment.kt'])
    lacks(kt(f), /MATCH_PARENT,\s*\n?\s*(80|90|110|120)\s*\n?\s*\)/,
      f + ' tombol bukan px mentah');
}
// 12 Kolektor pisah belum-ada-tagihan
{
  const c = kt('ui/collector/CollectorHomeFragment.kt');
  has(c, /noInvoiceCount/, 'kolektor baca field pisah server');
  has(c, /belum ada tagihan/, 'kolektor label belum ada tagihan');
  has(c, /belum ada tagihan: belum terbaca/, 'kolektor label jujur bila belum terbaca');
  has(c, /belum ada tagihan belum terbaca dari server/, 'kolektor catatan belum terbaca dari server');
  has(c, /hanya tagihan yang sudah dibuat/, 'kolektor angka belum bayar hanya tagihan dibuat');
}
// Sapuan opt longgar berkas milik
const owned = [
  'ui/admin/AdminCrud.kt','ui/admin/AdminPackagesFragment.kt','ui/admin/AdminExpensesFragment.kt',
  'ui/admin/AdminCashInFragment.kt','ui/admin/AdminInventoryFragment.kt','ui/admin/AdminAuditLogFragment.kt',
  'ui/admin/AdminCustomersFragment.kt','ui/admin/AdminAgentsFragment.kt','ui/admin/AdminAllMenusFragment.kt',
  'ui/admin/AdminCollectorPaymentsFragment.kt','ui/admin/AdminWhatsAppFragment.kt',
  'ui/admin/AdminMonitoringFragment.kt','ui/admin/AdminHomeFragment.kt','ui/admin/AdminBackupFragment.kt',
  'ui/admin/AdminSettingsFragment.kt','ui/admin/AdminWebhookGatewayFragment.kt',
  'ui/admin/AdminPaidHistoryFragment.kt','ui/admin/AdminVoucherOmzetFragment.kt',
  'ui/agent/AgentHomeFragment.kt','ui/agent/AgentHistoryFragment.kt','ui/agent/AgentBillingFragment.kt',
  'ui/collector/CollectorHistoryFragment.kt','ui/collector/CollectorHomeFragment.kt',
  'ui/tickets/TicketsFragment.kt','ui/invoices/InvoicesFragment.kt',
  'ui/tech/TechProfileFragment.kt','ui/tech/TechHomeFragment.kt',
  'ui/tech/TechMikrotikFragment.kt','ui/tech/TechOltFragment.kt'];
for (const f of owned)
  lacks(kt(f), /\.opt(Int|Long|Double|Boolean|String)\(/, f + ' tanpa opt longgar');

console.log('\n' + n + ' pemeriksaan lulus.');
