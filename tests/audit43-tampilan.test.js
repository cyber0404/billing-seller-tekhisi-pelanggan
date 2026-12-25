'use strict';
/* Audit43 kelompok TAMPILAN (sedang S1-S2, rendah R1-R5 + dialog).
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit43-tampilan.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const ROOT = path.join(__dirname, '..');
const APK = 'android-app/app/src/main/java/net/gobes/billing/';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const walk = (dir, ext, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (ext.test(e.name)) out.push(p);
  }
  return out;
};
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const lum = (c) => c.map((v) => {
  const x = v / 255;
  return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (fg, bg) => {
  const [hi, lo] = [lum(rgb(fg)), lum(rgb(bg))].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('S1 overflow HP320/390: topbar MikroTik/Laporan, tab ONU, panel Suara AI', () => {
  const css = read('public/css/admin.css');
  const block = css.slice(css.indexOf('Audit43 S1'));
  assert.match(block, /@media\(max-width:768px\)\{[\s\S]*\.topbar\{flex-wrap:wrap/);
  assert.match(block, /\.tb-title\{flex:1 1 auto;min-width:0;overflow-wrap:anywhere\}/);
  assert.match(block, /\.tb-right\{[^}]*min-width:0;max-width:100%;flex-wrap:wrap/);
  assert.match(block, /\.tb-right select\{min-width:0;max-width:100%;flex:1 1 100px\}/);
  assert.match(block, /\.tb-right \.router-selector\{flex:1 1 100%;min-width:0;flex-wrap:wrap\}/);
  assert.match(block, /@media\(max-width:400px\)\{[\s\S]*\.tb-right\{flex-basis:100%/);
  /* MikroTik: tab membungkus, target sentuh 44px. */
  const mt = read('views/admin/mikrotik.ejs');
  assert.match(mt, /\.mtabs \{ display: flex; flex-wrap: wrap;/);
  assert.match(mt, /\.tabs \{ display: flex; flex-wrap: wrap;/);
  assert.match(mt, /\.tab \{[^}]*min-height:44px; min-width:0; overflow-wrap:anywhere;/);
  /* Laporan: select bulan/tahun tetap ada, kini bisa menyusut via CSS di atas. */
  const rep = read('views/admin/reports.ejs');
  assert.match(rep, /id="monthSelect"/);
  assert.match(rep, /id="yearSelect"/);
  /* Tab ONU dashboard + kepala daftar ONU OLT membungkus. */
  const dash = read('views/admin/dashboard.ejs');
  assert.match(dash, /\.tab-bar\{[^}]*flex-wrap:wrap[^}]*max-width:100%/);
  assert.match(dash, /@media\(max-width:640px\)\{\.tab-bar\{width:100%\}\.tab-btn\{flex:1 1 0;min-width:0/);
  const olts = read('views/admin/olts.ejs');
  assert.match(olts, /\.onu-main-card \.card-header \{[^}]*flex-wrap: wrap;/s);
  assert.match(olts, /#onu-search\{width:min\(250px,100%\)!important\}/);
  /* Panel Suara AI web: grid minmax(0,..), input/select menyusut. */
  const voice = read('views/admin/voice_assistant.ejs');
  assert.match(voice, /grid-template-columns: minmax\(0,1\.15fr\) minmax\(0,0\.85fr\)/);
  assert.match(voice, /grid-template-columns: minmax\(0,1fr\)/);
  assert.match(voice, /\.text-ask-row input\{min-width:0\}/);
  assert.match(voice, /\.select-voice\{max-width:100%;min-width:0\}/);
  /* APK tab OLT/ONU: label 2 baris + statistik 3+2, panel Suara AI penuh. */
  const mon = read(APK + 'ui/tech/TechMonitorFragment.kt');
  assert.match(mon, /maxLines = 2; ellipsize = android\.text\.TextUtils\.TruncateAt\.END/);
  assert.match(mon, /if \(statIndex\+\+ < 3\) row\.addView\(c\) else row2\.addView\(c\)/);
  assert.match(mon, /root\.addView\(row\); root\.addView\(row2\)/);
  const va = read(APK + 'ui/admin/AdminVoiceAssistantFragment.kt');
  assert.match(va, /text = "🌸 Suara AI Bahasa Indonesia Siap"[\s\S]{0,400}MATCH_PARENT/);
});

test('S2 nonaktifkan pelanggan APK+web: label, endpoint, koordinasi uang', () => {
  const apk = read(APK + 'ui/admin/AdminCustomersFragment.kt');
  /* Hapus Permanen jalur baru terpisah (keputusan Imam 2026-12-25) boleh; label lama ambigu tetap dilarang. */
  assert.doesNotMatch(apk, /\"🗑️ Hapus\"|confirmDeleteCustomer\(|processDeleteCustomer\(/);
  assert.match(apk, /"🚫 Nonaktifkan"/);
  assert.match(apk, /"🚫 Nonaktifkan \(ID belum terbaca\)"/);
  assert.match(apk, /\.setTitle\("Nonaktifkan Pelanggan"\)/);
  assert.match(apk, /Tagihan, saldo, dan riwayat pelanggan tetap utuh/);
  assert.match(apk, /\.setPositiveButton\("Nonaktifkan"\)/);
  assert.match(apk, /put\("confirm_money_settings", 1\)/);
  assert.match(apk, /clean\(data, "status"\) == "inactive"/);
  /* Endpoint: soft deactivate + confirm + maintenance + audit + transaksi,
     bukan deleteCustomer (hapus baris). */
  const api = read('routes/customerAPI.js');
  const start = api.indexOf("router.post('/app/admin/customers/delete'");
  const seg = api.slice(start, api.indexOf("router.post('/app/admin/customers/delete-permanent'", start));
  assert.ok(start > 0 && seg.length > 500);
  assert.doesNotMatch(seg, /deleteCustomer|DELETE FROM customers/);
  assert.match(seg, /customerSvc\.deactivateCustomer\(cId\)/);
  assert.match(seg, /confirm_money_settings/);
  assert.match(seg, /confirmRequired: true/);
  assert.match(seg, /assertNotMaintenance\(db, 'nonaktifkan pelanggan'\)/);
  assert.match(seg, /action: 'PERSON_DEACTIVATE', entity_type: 'customer'/);
  assert.match(seg, /historyPreserved: true/);
  assert.match(seg, /db\.transaction\(apply43\)\(\)/);
  assert.match(seg, /data: \{ customerId: cId, status: 'inactive'/);
  assert.match(seg, /requireAdminOnlyApiAuth/);
  /* Web: label/ikon jujur nonaktifkan, bukan Hapus/trash. */
  const web = read('views/admin/customers.ejs');
  assert.match(web, /title="Nonaktifkan Pelanggan Terpilih"/);
  assert.match(web, /bi-person-dash"><\/i> Nonaktifkan Terpilih/);
  assert.match(web, /aria-label="Nonaktifkan pelanggan"[^>]*title="Nonaktifkan pelanggan"><i class="bi bi-person-dash">/);
  assert.doesNotMatch(web, /Hapus Terpilih|Hapus Pelanggan Terpilih/);
});

test('R1 chip + tombol Kirim NOC nonaktif tanpa opacity', () => {
  const s = read('views/admin/mikrotik_display.ejs');
  assert.doesNotMatch(s, /\.noc-chat-(chip|send):disabled[^}]*opacity: 0\.45/);
  assert.match(s, /\.noc-chat-chip:disabled \{\s*opacity: 1;[^}]*color: var\(--text-muted\);/);
  assert.match(s, /\.noc-chat-send:disabled \{\s*opacity: 1;[^}]*color: var\(--text-muted\);/);
  /* --text-muted #94a3b8 di permukaan NOC gelap kontras cukup. */
  assert.ok(contrast('#94a3b8', '#0b0f1f') >= 4.5);
});

test('R2 tombol Kembali APK deskripsi + 48x48dp', () => {
  for (const rel of ['activity_create_ticket.xml', 'activity_payment.xml']) {
    const s = read('android-app/app/src/main/res/layout/' + rel);
    assert.match(s, /android:id="@\+id\/btn_back"\s+android:layout_width="48dp"\s+android:layout_height="48dp"\s+android:contentDescription="Kembali"/, rel);
  }
});

test('R3 kecepatan km/jam format id-ID, rusak jujur belum terbaca', () => {
  const s = read('views/admin/technicians.ejs');
  assert.doesNotMatch(s, /loc\.speed_kmh \+ ' km\/jam'/);
  assert.match(s, /speedKmh\(loc\.speed_kmh\)/);
  const start = s.indexOf('function speedKmh');
  const end = s.indexOf('function age', start);
  assert.ok(start >= 0 && end > start);
  const { speedKmh } = new Function(s.slice(start, end) + '\nreturn { speedKmh };')();
  assert.equal(speedKmh(12.5), '12,5 km/jam');
  assert.equal(speedKmh(0), '0 km/jam');
  assert.equal(speedKmh('30.04'), '30 km/jam');
  assert.equal(speedKmh(200), '200 km/jam');
  for (const bad of [null, undefined, '', 'abc', '12,5', -1, 201, NaN, Infinity, true, [], {}]) {
    assert.equal(speedKmh(bad), 'kecepatan belum terbaca', String(bad));
  }
});

test('R4 ikon kontak kontras >= 4.5 semua', () => {
  const s = read('views/contact.ejs');
  const pairs = [...s.matchAll(/contact-icon" style="background: (#[0-9a-f]{6}); color: (#[0-9a-f]{6});/gi)]
    .map((m) => [m[2], m[1]]);
  assert.equal(pairs.length, 4);
  for (const [fg, bg] of pairs) {
    assert.ok(contrast(fg, bg) >= 4.5, `${fg} di ${bg} ${contrast(fg, bg).toFixed(2)}`);
  }
});

test('R5 label kecil dashboard + NOC HP dinaikkan', () => {
  const dash = read('views/admin/dashboard.ejs');
  assert.doesNotMatch(dash, /font-size:(10|10\.5|11)px/);
  assert.match(dash, /font-size:12px;color:var\(--muted\);text-transform:uppercase/);
  const noc = read('views/admin/mikrotik_display.ejs');
  assert.match(noc, /Audit43 R5: label kecil NOC di HP minimal 10\.5-11px/);
  assert.match(noc, /@media\(max-width:640px\)\{[\s\S]*\.kpi-head,\.kpi-sub,\.combined-label/);
  assert.match(noc, /\.noc-chat-subtitle,\.noc-chat-hint\{font-size:11px!important/);
  assert.match(noc, /\.ont-alert-meta \{ color: var\(--text-muted\); font-size: 10\.5px;/);
});

test('dialog APK semua ThemeManager.styleDialog konsisten', () => {
  const mask = (s) => {
    const out = s.split('');
    let i = 0;
    while (i < s.length) {
      if (s.startsWith('"""', i)) {
        let j = s.indexOf('"""', i + 3); j = j < 0 ? s.length : j + 3;
        for (let k = i; k < j; k++) if (out[k] !== '\n') out[k] = ' ';
        i = j;
      } else if (s[i] === '"') {
        let j = i + 1;
        while (j < s.length && s[j] !== '\n') {
          if (s[j] === '\\') { j += 2; continue; }
          if (s[j] === '"') { j++; break; }
          j++;
        }
        for (let k = i; k < Math.min(j, s.length); k++) if (out[k] !== '\n') out[k] = ' ';
        i = j;
      } else if (s.startsWith('//', i)) {
        let j = s.indexOf('\n', i); j = j < 0 ? s.length : j;
        for (let k = i; k < j; k++) out[k] = ' ';
        i = j;
      } else if (s.startsWith('/*', i)) {
        let j = s.indexOf('*/', i + 2); j = j < 0 ? s.length : j + 2;
        for (let k = i; k < j; k++) if (out[k] !== '\n') out[k] = ' ';
        i = j;
      } else i++;
    }
    return out.join('');
  };
  const bad = [];
  let shows = 0; let creates = 0;
  for (const p of walk(path.join(ROOT, 'android-app/app/src/main/java'), /\.kt$/)) {
    const s = fs.readFileSync(p, 'utf8');
    const m = mask(s);
    for (const b of m.matchAll(/AlertDialog\.Builder/g)) {
      let depth = 0; let found = null; let created = false;
      for (let i = b.index + b[0].length; i < m.length; i++) {
        if (m[i] === '{') depth++;
        else if (m[i] === '}') { depth--; if (depth < 0) break; }
        else if (depth === 0 && m.startsWith('.show()', i)) { found = i + 7; break; }
        else if (depth === 0 && m.startsWith('.create()', i)) { created = true; found = i + 9; break; }
      }
      if (!found) { bad.push(path.relative(ROOT, p) + ' tanpa show/create'); continue; }
      if (created) {
        creates++;
        if (!s.slice(found, found + 700).includes('styleDialog'))
          bad.push(path.relative(ROOT, p) + ' create tanpa styleDialog');
      } else {
        shows++;
        if (!/^\s*\.also \{[^}]*ThemeManager\.styleDialog\(it\) \}/.test(s.slice(found, found + 200)))
          bad.push(path.relative(ROOT, p) + ':' + s.slice(0, b.index).split('\n').length + ' show tanpa styleDialog');
      }
    }
    /* Picker/progress juga jalur ThemeManager. */
    if (/DatePickerDialog\(|TimePickerDialog\(|ProgressDialog\(/.test(s) &&
        !s.includes('ThemeManager.styleDialog'))
      bad.push(path.relative(ROOT, p) + ' picker/progress tanpa styleDialog');
  }
  assert.deepEqual(bad, []);
  assert.ok(shows >= 50, 'show dialog terhitung ' + shows);
  assert.ok(creates >= 40, 'create dialog terhitung ' + creates);
  assert.match(read(APK + 'util/ThemeManager.kt'),
    /SEMUA dialog APK[\s\S]*tombol 48dp konsisten/);
});

test('semua EJS terkompilasi', () => {
  for (const p of walk(path.join(ROOT, 'views'), /\.ejs$/)) {
    assert.doesNotThrow(
      () => ejs.compile(fs.readFileSync(p, 'utf8'), { filename: p }), p);
  }
});
