'use strict';
/**
 * Audit putaran 15 — kelompok TAMPILAN (APK), statis tanpa build.
 * 1 TR-069 ACS offline, 2 dialog styleDialog, 3 error Indonesia,
 * 4 tiket nomor belum terbaca, 5 skipped persisten, 6 label 200,
 * 7 status/prioritas/OLT Indonesia, 8 tombol TR-069 mati,
 * 9 race MikroTik seq+scope, 10 textSize minimum 10.5sp.
 * Hanya berkas kepemilikan kelompok tampilan yang diperiksa.
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) { console.error('FAIL', label); process.exitCode = 1; }
  else console.log('ok -', label);
}
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const kt = f => read('android-app/app/src/main/java/net/gobes/billing/' + f);
const layout = f => read('android-app/app/src/main/res/layout/' + f);

const OWNED = [
  'ui/tech/TechTr069Fragment.kt',
  'ui/agent/AgentBillingFragment.kt',
  'ui/tech/TechMikrotikFragment.kt',
  'ui/admin/AdminBillingFragment.kt',
  'ui/admin/AdminInventoryFragment.kt',
  'ui/tech/TechOpsFragment.kt',
  'ui/tech/TechHomeFragment.kt',
  'ui/admin/AdminAuditLogFragment.kt',
  'ui/tech/TechMonitorFragment.kt',
  'ui/admin/AdminVoiceAssistantFragment.kt',
];
const src = Object.fromEntries(OWNED.map(f => [f, kt(f)]));
const count = (s, re) => (s.match(re) || []).length;
const tr069 = src['ui/tech/TechTr069Fragment.kt'];
const agent = src['ui/agent/AgentBillingFragment.kt'];
const mikrotik = src['ui/tech/TechMikrotikFragment.kt'];
const adminBilling = src['ui/admin/AdminBillingFragment.kt'];
const inventory = src['ui/admin/AdminInventoryFragment.kt'];
const ops = src['ui/tech/TechOpsFragment.kt'];
const home = src['ui/tech/TechHomeFragment.kt'];
const auditLog = src['ui/admin/AdminAuditLogFragment.kt'];
const monitor = src['ui/tech/TechMonitorFragment.kt'];
const voice = src['ui/admin/AdminVoiceAssistantFragment.kt'];

// ── 1. TR-069 ACS offline: message/acsOffline, bukan 0 ─────────────
ok(tr069.includes('strictBoolean(json, "acsOffline")') &&
   tr069.includes('strictStr(json, "message")'),
  '1 TR069 membaca acsOffline + message server');
ok(tr069.includes('jumlah ONU belum diketahui, bukan 0') &&
   tr069.includes('Tarik ke bawah untuk muat ulang'),
  '1 TR069 ACS offline tampil belum diketahui + muat ulang, bukan 0');
ok(tr069.indexOf('acsOfflineNow') < tr069.indexOf('Total ONU TR-069'),
  '1 TR069 cabang ACS offline sebelum ringkasan Total 0');
ok(tr069.includes('deviceText("manufacturer")') &&
   tr069.includes('Model/pabrikan belum terbaca') &&
   tr069.includes('"ont router"') &&
   tr069.includes('"zte/huawei/fiberhome"'),
  '1 TR069 model/manufacturer placeholder = belum terbaca');
ok(!tr069.includes('warnSkipped') &&
   tr069.includes('baris ONU belum terbaca dan tidak ditampilkan'),
  '1 TR069 skipped persisten di ringkasan, bukan toast saja');

// ── 2. Dialog AgentBilling + TechMikrotik styleDialog ──────────────
for (const [s, label] of [[agent, 'AgentBilling'], [mikrotik, 'TechMikrotik']]) {
  const builders = count(s, /AlertDialog\.Builder\(/g);
  const styled = count(s, /styleDialog\(dialog\)/g);
  ok(builders <= styled,
    `2 ${label} semua dialog styleDialog (${builders} builder <= ${styled} style)`);
  ok(!/\.setPositiveButton\([^)]*\)\.show\(\)/.test(s) &&
     !/\.setNegativeButton\("Batal", null\)\s*\n\s*\.show\(\)/.test(s),
    `2 ${label} tidak ada dialog .show() tanpa styleDialog`);
}

// ── 3. e.message/lastError Indonesia, tetap persisten ──────────────
for (const [s, label] of [
  [adminBilling, 'AdminBilling'], [inventory, 'AdminInventory'],
  [ops, 'TechOps'],
]) {
  ok(!/\be\.message|exceptionOrNull\(\)\?\.message/.test(s),
    `3 ${label} tanpa e.message mentah ke pengguna`);
}
ok(adminBilling.includes('Gagal mencetak. Periksa printer Bluetooth') &&
   adminBilling.includes('hasil topup belum diketahui'),
  '3 AdminBilling error cetak/topup Bahasa Indonesia');
ok(inventory.includes('Hasil belum diketahui: koneksi ke server gagal'),
  '3 Inventory error kirim Bahasa Indonesia');
ok(ops.includes('fun indonesianQueueError') &&
   ops.includes('Terakhir gagal: ${indonesianQueueError(err)}') &&
   !ops.includes('Terakhir gagal: $err') &&
   !ops.includes('($err)'),
  '3 TechOps lastError diterjemahkan, tetap tampil di antrean');
ok(ops.includes('gagal diantrekan. Periksa penyimpanan HP') &&
   ops.includes('belum terkirim. Antrean tetap tersimpan'),
  '3 TechOps error antre Bahasa Indonesia');

// ── 4. Tiket #0: nomor belum terbaca, tombol mati, draft bukan 0 ───
ok(!/#\$\{\(net\.gobes\.billing\.util\.JsonRows\.strictId\([^)]*\) \?: 0\)\}/.test(ops),
  '4 TechOps tidak ada label Tiket #0 dari strictId ?: 0');
ok(ops.includes('fun ticketLabel(task: JSONObject?)') &&
   ops.includes('"Tiket nomor belum terbaca"'),
  '4 TechOps label nomor tiket belum terbaca');
ok(ops.includes('Nomor tiket belum terbaca — muat ulang') &&
   ops.includes('taskId > 0 && !isCancelled(task)'),
  '4 TechOps tombol kerjakan mati saat nomor belum terbaca');
ok(ops.includes('toast("Nomor tiket belum terbaca, tugas tidak bisa dikerjakan') &&
   ops.includes('draft jangan memakai kunci 0'),
  '4 TechOps selectTask menolak ID belum terbaca sebelum draft');
ok(ops.includes('if (tid <= 0) return') &&
   ops.includes('if (taskId <= 0) return') &&
   ops.includes('if (id <= 0) return JSONObject()'),
  '4 TechOps draft chat/barang/travel tidak memakai kunci 0');
ok(home.includes('fun ticketLabel(task: TechTaskItem)') &&
   count(home, /#\$\{task\.id\}/g) ===
     count(home, /task\.id > 0\) "Tiket #\$\{task\.id\}"/g) &&
   home.includes('Tiket nomor belum terbaca'),
  '4 TechHome WA/handle tanpa Tiket #0');
ok(home.includes('if (task.id <= 0)') &&
   home.includes('if (ticketId <= 0)') &&
   home.includes('b.btnTaskAction.isEnabled = task.id > 0'),
  '4 TechHome handle/take/update + tombol mati saat ID belum terbaca');

// ── 5. Skipped persisten ────────────────────────────────────────────
ok(mikrotik.includes('routersSkipped') && mikrotik.includes('profilesSkipped') &&
   mikrotik.includes('baris router belum terbaca') &&
   mikrotik.includes('baris profil belum terbaca') &&
   mikrotik.includes('renderMikrotikSummary()'),
  '5 Mikrotik skipped router/profil persisten di ringkasan');
ok(!inventory.includes('warnSkipped') &&
   inventory.includes('baris kategori belum terbaca') &&
   inventory.includes('teknisi belum terbaca/dobel') &&
   inventory.includes('barang belum terbaca/dobel'),
  '5 Inventory skipped kategori/serah-terima persisten, bukan toast');
ok(inventory.includes('Menampilkan ${filtered.size} dari ${all.size} barang'),
  '5 Inventory label render stok X dari Y');
ok(monitor.includes('baris OLT belum terbaca') &&
   monitor.includes('baris PON belum terbaca') &&
   monitor.includes('baris modem belum terbaca'),
  '5 TechMonitor skipped OLT/PON/modem persisten di tab OLT');
ok(ops.includes('tasksSkipped') &&
   ops.includes('baris tugas belum terbaca dan tidak ditampilkan'),
  '5 TechOps skipped tugas persisten di banner');

// ── 6. Audit log label 200 sebagian di atas daftar ─────────────────
const label200 = auditLog.indexOf(
  'Menampilkan 200 dari ${items.size} log cocok filter (sebagian)');
ok(label200 >= 0 && label200 < auditLog.indexOf('items.take(200)'),
  '6 AuditLog label 200 sebagian tampil sebelum daftar, bukan sesudah 200 kartu');

// ── 7. Status done/cancelled, prioritas, OLT Indonesia ─────────────
ok(ops.includes('"done", "completed", "selesai" -> "Selesai"') &&
   ops.includes('"cancelled", "batal" -> "Dibatalkan"'),
  '7 TechOps status done/cancelled berlabel Indonesia');
ok(ops.includes('fun isCancelled') &&
   ops.includes('"TERLAMBAT • DARURAT"') &&
   ops.includes('"DIBATALKAN"'),
  '7 TechOps prioritas TERLAMBAT•DARURAT + dibatalkan bukan terlambat');
ok(home.includes('"cancelled", "batal" ->') &&
   home.includes('🚫 DIBATALKAN'),
  '7 TechHome status cancelled berlabel Dibatalkan, tombol mati');
ok(monitor.includes('fun oltStatusLabel') &&
   monitor.includes('"online", "up"') &&
   monitor.includes('-> "terhubung"') &&
   monitor.includes('"offline", "down"') &&
   monitor.includes('-> "terputus"') &&
   monitor.includes('"unknown", "" -> "belum diketahui"') &&
   !monitor.includes('${clean(o, "status", "status belum terbaca")}'),
  '7 TechMonitor status OLT Bahasa Indonesia, bukan teks mentah server');

// ── 8. TR-069 tombol mati bukan TERHUBUNG + data terakhir ──────────
ok(tr069.includes('val canAct = tagOk && isOnline && actionsEnabled && !stale'),
  '8 TR069 tombol hanya hidup bila TERHUBUNG + data segar');
ok(tr069.includes('DATA TERAKHIR • SEBELUMNYA TERHUBUNG') &&
   tr069.includes('tombol mati: modem bukan terhubung') &&
   tr069.includes('data terakhir, muat ulang dulu'),
  '8 TR069 data terakhir berlabel, bukan klaim TERHUBUNG saat ini');

// ── 9. Race Mikrotik seq+scope, error persisten ────────────────────
ok(mikrotik.includes('routersSeq') &&
   count(mikrotik, /accountScopeKey\(\) != scopeSnapshot/g) >= 3 &&
   mikrotik.includes('routerIdSnapshot != selectedRouterId'),
  '9 Mikrotik router/profil/secret dijaga seq+scope+router');
ok(mikrotik.includes('routersNotice') && mikrotik.includes('profilesNotice') &&
   mikrotik.includes('secretsNotice') &&
   mikrotik.includes('Daftar router gagal dimuat') &&
   mikrotik.includes('Daftar profil gagal dimuat'),
  '9 Mikrotik error router/profil/secret persisten di ringkasan');
ok(!/catch \(_: Exception\) \{\}/.test(mikrotik),
  '9 Mikrotik tidak ada catch diam-diam pada pemuatan');

// ── 10. textSize minimum 10.5sp ─────────────────────────────────────
for (const f of OWNED) {
  const small = [...src[f].matchAll(/textSize\s*=\s*([0-9]+(?:\.[0-9]+)?)f/g)]
    .filter(m => parseFloat(m[1]) < 10.5);
  ok(small.length === 0,
    `10 ${path.basename(f)} textSize literal >= 10.5sp`);
  const smallCall = [...src[f].matchAll(/\b(?:tv|text)\([^)]*,\s*([0-9]+(?:\.[0-9]+)?)f/g)]
    .filter(m => parseFloat(m[1]) < 10.5);
  ok(smallCall.length === 0,
    `10 ${path.basename(f)} tv()/text() >= 10.5sp`);
  const autoMin = [...src[f].matchAll(
    /setAutoSizeTextTypeUniformWithConfiguration\((\d+),/g)]
    .filter(m => parseInt(m[1], 10) < 11);
  ok(autoMin.length === 0,
    `10 ${path.basename(f)} autosize minimum >= 10.5sp`);
}
ok(ops.includes('textSize = size.coerceAtLeast(10.5f)') &&
   monitor.includes('textSize = size.coerceAtLeast(10.5f)') &&
   inventory.includes('textSize = size.coerceAtLeast(10.5f)'),
  '10 helper tv/text/title memaksa minimum 10.5sp');
const itemTx = layout('item_agent_transaction.xml');
const smallXml = [...itemTx.matchAll(/android:textSize="([0-9]+(?:\.[0-9]+)?)sp"/g)]
  .filter(m => parseFloat(m[1]) < 10.5);
ok(smallXml.length === 0, '10 item_agent_transaction textSize >= 10.5sp');
ok(!/textSize = (9|10)f/.test(voice),
  '10 AdminVoiceAssistant textSize minimum 10.5sp');

// ── Kurung seimbang (abaikan string/komentar/char/raw-string) ──────
function stripKotlin(s) {
  let out = '', i = 0;
  while (i < s.length) {
    const c = s[i], d = s[i + 1] || '';
    if (c === '/' && d === '/') { while (i < s.length && s[i] !== '\n') i++; }
    else if (c === '/' && d === '*') {
      i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i += 2;
    } else if (c === '"' && s.startsWith('"""', i)) {
      i += 3;
      while (i < s.length && !s.startsWith('"""', i)) i++;
      i += 3;
    } else if (c === '"' || c === "'") {
      const q = c; i++;
      while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; }
      i++;
    } else { out += c; i++; }
  }
  return out;
}
for (const f of OWNED) {
  const s = stripKotlin(src[f]);
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const stack = []; let balanced = true;
  for (const c of s) {
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === '}' || c === ')' || c === ']') {
      if (stack.pop() !== c) { balanced = false; break; }
    }
  }
  ok(balanced && stack.length === 0,
    `kurung ${path.basename(f)} seimbang`);
}

console.log(`\n${n} pemeriksaan audit15 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
