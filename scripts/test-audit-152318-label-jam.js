'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

const auditSvc = read('services/auditTrailService.js');
ok(auditSvc.includes("strftime('%Y-%m-%dT%H:%M:%SZ','now')"), 'audit baru ISO UTC eksplisit');
ok(auditSvc.includes("created.replace(' ', 'T') + 'Z'"), 'audit lama naive UTC dinormalisasi');
ok(auditSvc.includes('ORDER BY id DESC'), 'audit urut id');
ok(auditSvc.includes('catch (_) { details = { message:'), 'details rusak tidak kosongkan daftar');
ok(read('services/outageWatchdogService.js').includes("require('./auditTrailService').logAuditTrail"),
  'outage audit satu pintu');
const auditView = read('views/admin/audit_logs.ejs');
ok(auditView.includes('a.label || humanizeAudit(a.action)') && auditView.includes('e.label || humanizeAudit(e.entity_type)'),
  'filter audit label Indonesia dari service');
ok(auditView.includes('audit-tbl') && auditView.includes('audit-filters'), 'kolom/filter audit lebar wrap');
ok(!auditView.includes('><%= a.action %></option>'), 'filter aksi tidak mentah');

const ew = read('views/admin/settings.ejs');
ok(ew.includes('ew-log-table') && ew.includes('width:200px">Status'), 'status e-wallet 200px');
ok(ew.includes("logsOnly ? t('admin.settings.ewallet_logs.title'"), 'judul e-wallet satu di topbar');
ok(ew.includes("'badge bs'") || ew.includes("? 'bs'"), 'badge status e-wallet berwarna');
ok(!ew.includes('Log Notifikasi E-Wallet (Webhook)'), 'judul e-wallet tanpa dobel webhook');

const noc = read('views/admin/mikrotik_display.ejs');
ok(noc.includes("toFixed(2).replace('.', ',')"), 'NOC desimal koma');
ok(!noc.includes('PPPoE (MikroTik PPPoE)') && !noc.includes('Voucher (MikroTik Voucher)'),
  'NOC label router tidak dobel');
ok(noc.includes('Rincian Peringatan') && noc.includes('Tertinggi di grafik'), 'NOC judul tidak dobel/Inggris');
ok(noc.includes("'acs-offline':'ACS belum terhubung'"), 'NOC alasan health Indonesia');

const mon = read('views/admin/monitoring.ejs');
ok(mon.includes("String(healthStatus.metrics.system.cpu.usage).replace('.', ',')"),
  'Monitoring desimal koma');
ok(mon.includes('alert.action_label') && mon.includes('Blokir Otomatis'), 'Monitoring insiden terbaca');
ok(!mon.includes('Muat Ulang Data'), 'Monitoring tombol muat ulang tidak dobel');
ok(read('services/securityWatchdogService.js').includes('created_at_label'),
  'insiden keamanan jam WIB + label');

// Jam: naive UTC lama 08.05 -> ISO Z -> WIB 15.05 (logika format sama settingsManager).
const instant = new Date('2026-12-22 08:05:06'.replace(' ', 'T') + 'Z');
ok(instant.toLocaleString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) === '15:05',
  '08.05 UTC tampil 15.05 WIB');
// --- Tugas A: Log Aktivitas (label, user-agent, retensi 90 hari) + E-wallet ---
ok(auditSvc.includes("datetime(created_at) < datetime('now', ?)"), 'retensi banding datetime() bukan string mentah');
ok(!auditSvc.includes("created_at < datetime('now'"), 'retensi tidak lagi banding string created_at');
ok(!auditSvc.includes('-${days} days'), 'retensi tanpa interpolasi hari ke SQL');
ok(auditSvc.includes('startAuditRetentionSchedule();'), 'retensi terjadwal mulai saat service dimuat');
ok(auditView.includes('disimpan <b>90 hari</b>') && auditView.includes('lebih tua dari 90 hari dihapus otomatis'),
  'keterangan UI retensi 90 hari');
ok(auditView.includes('log.user_agent_label') && !auditView.includes('log.user_agent ||') &&
   !auditView.includes('title="<%= log.user_agent %>"'), 'user-agent tampil ringkas, bukan Mozilla mentah');
ok(auditView.includes('log.action_label') && auditView.includes('log.entity_label') && auditView.includes('log.actor_label'),
  'label aksi/modul/pelaku dari service');

ok(ew.includes('placeholder="Contoh: GOPAY / DANA / ShopeePay"'), 'placeholder layanan GOPAY/DANA/ShopeePay');
ok(!ew.includes('Gojek'), 'placeholder tidak lagi Gojek');
ok(ew.includes("addEventListener('input', onType)") && ew.includes("addEventListener('change'"),
  'filter e-wallet langsung (ketik + ganti pilihan)');
ok(ew.includes('bindEwalletFilters();') && ew.includes('seq !== ewLoadSeq'), 'filter langsung terpasang + anti respons basi');
ok(!ew.includes('#065f46') && ew.includes('ew-amount-ok{color:var(--success)}'), 'nominal kontras ikut tema');
ok(ew.includes('ew-content{overflow-wrap:anywhere') && !ew.includes('max-width:720px;white-space:nowrap'),
  'isi pesan e-wallet wrap, tidak terpotong');
ok(ew.includes('Tagihan #') && !ew.includes('INV#') && !ew.includes('VOUCHER#'), 'label cocok e-wallet Indonesia');
const ewLogsBlock = ew.slice(ew.indexOf('<% if (logsOnly) { %>'), ew.indexOf('<% } else { %>'));
ok(!ewLogsBlock.includes('<h6'), 'judul e-wallet tidak ganda di halaman log (hanya topbar)');

// Klasifikasi e-wallet (no.3) tidak berubah: regresi perilaku lama.
const ewLog = require(path.join(root, 'utils/ewalletLog.js'));
ok(ewLog.classifyEwalletLog({ matched_invoice_id: 7, parsed_ok: 1 }).status === 'tercocok', 'klasifikasi tercocok tetap');
ok(ewLog.classifyEwalletLog({ parsed_ok: 1 }).status === 'belum_cocok', 'klasifikasi belum cocok tetap');
ok(ewLog.classifyEwalletLog({ parsed_ok: 0, content: 'Promo cashback' }).kind === 'promo', 'klasifikasi promo tetap');
ok(!ewLog.redactEwalletContent({ parsed_ok: 0, content: 'Kode OTP 123456 jangan berikan' }).includes('123456'),
  'redaksi OTP tetap');

(async () => {
  // Fixture DB sementara: service asli + SQLite temp (bukan DB live).
  let DatabaseSync = null;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {}
  if (!DatabaseSync) { console.log('lewati fixture DB: node:sqlite tidak tersedia di Node ini'); }
  else {
    const os = require('os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit-test-'));
    const raw = new DatabaseSync(path.join(tmpDir, 'fixture.db'));
    const fakeDb = {
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => {
        const st = raw.prepare(sql);
        return {
          run: (...params) => st.run(...params),
          all: (...params) => st.all(...params),
          get: (...params) => st.get(...params)
        };
      }
    };
    require.cache[require.resolve(path.join(root, 'config/database.js'))] = { exports: fakeDb };
    require.cache[require.resolve(path.join(root, 'config/logger.js'))] =
      { exports: { logger: { info() {}, warn() {}, error() {} } } };
    const audit = require(path.join(root, 'services/auditTrailService.js'));
    audit.stopAuditRetentionSchedule();

    // Label Indonesia untuk semua aksi yang benar-benar ditulis kode.
    const knownActions = ['LOGIN','LOGOUT','LOGIN_FAILED','CREATE','UPDATE','DELETE','MARK_INVOICE_PAID',
      'DELETE_INVOICE','UPDATE_SSID','UPDATE_PASSWORD','REFRESH_DEVICE','REBOOT_DEVICE',
      'REVEAL_SELLER_PASSWORD','REVEAL_SELLER_PASSWORD_FAILED','BRUTE_FORCE_BLOCKED',
      'HOTSPOT_BRUTE_FORCE_BLOCKED','HOTSPOT_BRUTE_FORCE_DETECTED','ROUTER_BRUTE_FORCE_BLOCKED',
      'ROUTER_BRUTE_FORCE_DETECTED','SECURITY_TARGET_UNBLOCKED','MASS_OUTAGE_DETECTED',
      'MASS_OUTAGE_WORSENED','MASS_OUTAGE_RECOVERED','verify_tech_stock_report','tech_stock_issue',
      'tech_stock_return','cancel_tech_stock_transfer'];
    ok(knownActions.every((a) => audit.auditActionLabel(a) && !/^[A-Z][A-Z_]+$/.test(audit.auditActionLabel(a))),
      'semua aksi dikenal berlabel Indonesia');
    ok(audit.auditActionLabel('MASS_OUTAGE_DETECTED') === 'Gangguan Massal Terdeteksi', 'label gangguan massal');
    ok(audit.auditEntityLabel('customer_login') === 'Login Pelanggan' &&
       audit.auditEntityLabel('portal_baru_login') === 'Login Portal Baru', 'label modul + portal login baru');
    ok(audit.auditActorLabel('unknown') === 'Tidak Diketahui' && audit.auditActorLabel('customer') === 'Pelanggan',
      'label pelaku Indonesia');

    // User-agent ringkas browser/OS/perangkat.
    const uaCases = [
      ['Mozilla/5.0 (Linux; Android 14; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36', 'Chrome 126 • Android 14 • HP'],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1', 'Safari 17 • iOS 17 • iPhone'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', 'Edge 126 • Windows • Komputer'],
      ['Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0', 'Firefox 127 • Linux • Komputer'],
      ['Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36', 'Samsung Internet 25 • Android 13 • HP'],
      ['Dalvik/2.1.0 (Linux; U; Android 14; Pixel 8)', 'Aplikasi Android'],
      ['curl/8.5.0', 'Alat API (curl)'],
      ['', '-']
    ];
    ok(uaCases.every(([ua, want]) => audit.summarizeUserAgent(ua) === want), 'ringkasan user-agent browser/OS/perangkat');
    ok(!audit.summarizeUserAgent('Mozilla/5.0 (compatible; BotX/1.0)').includes('Mozilla'), 'user-agent asing tanpa Mozilla mentah');

    // Retensi: 89 / tepat-bawah-90 / tepat-atas-90 / 91 hari, format lama + ISO.
    const DAY = 24 * 60 * 60 * 1000;
    const base = Date.now();
    const fmtOld = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
    const fmtIso = (t) => new Date(t).toISOString().slice(0, 19) + 'Z';
    const ins = fakeDb.prepare(
      'INSERT INTO audit_trail (action, entity_type, actor_type, actor_name, details, ip_address, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const ages = [
      ['umur89', base - 89 * DAY], ['umur90kurang', base - 90 * DAY + 60 * 1000],
      ['umur90lebih', base - 90 * DAY - 60 * 1000], ['umur91', base - 91 * DAY]
    ];
    for (const [tag, t] of ages) {
      ins.run('LOGIN', 'admin_login', 'admin', tag + '-lama', null, '127.0.0.1', 'curl/8.0', fmtOld(t));
      ins.run('LOGIN', 'admin_login', 'admin', tag + '-iso', null, '127.0.0.1', 'curl/8.0', fmtIso(t));
    }
    ins.run('LOGIN', 'admin_login', 'admin', 'tanggal-rusak', null, null, null, 'bukan-tanggal');
    ins.run('LOGIN', 'admin_login', 'admin', 'tanggal-null', null, null, null, null);
    fakeDb.exec("CREATE TABLE tabel_lain (id INTEGER PRIMARY KEY, created_at TEXT)");
    fakeDb.prepare('INSERT INTO tabel_lain (created_at) VALUES (?)').run(fmtOld(base - 365 * DAY));

    const deleted = audit.cleanupOldAuditTrail();
    ok(deleted === 4, 'retensi hapus hanya >90 hari (91 + 90-lebih, lama+ISO): ' + deleted);
    const left = fakeDb.prepare('SELECT actor_name FROM audit_trail ORDER BY actor_name').all().map((r) => r.actor_name);
    ok(JSON.stringify(left) === JSON.stringify(['tanggal-null', 'tanggal-rusak', 'umur89-iso', 'umur89-lama', 'umur90kurang-iso', 'umur90kurang-lama']),
      '89 hari, 90-kurang, tanggal rusak/null dipertahankan: ' + left.join(','));
    ok(fakeDb.prepare('SELECT COUNT(*) c FROM tabel_lain').get().c === 1, 'tabel lain tidak disentuh retensi');
    ok(audit.cleanupOldAuditTrail() === 0, 'retensi idempoten (jalan lagi hapus 0)');
    ok(audit.cleanupOldAuditTrail(0) === 0 && audit.cleanupOldAuditTrail(-5) === 0 &&
       audit.cleanupOldAuditTrail('abc') === 0 && audit.cleanupOldAuditTrail(null) === 0,
      'retensi hari tidak valid ditolak, tabel tidak ternolkan');
    ok(fakeDb.prepare('SELECT COUNT(*) c FROM audit_trail').get().c === 6, 'baris <=90 hari utuh sesudah parameter salah');

    // Dekorasi baris + statistik untuk UI.
    ins.run('LOGIN_FAILED', 'customer_login', 'customer', '0812••••123',
      JSON.stringify({ message: 'Login gagal (customer): kredensial_salah' }), '10.0.0.2',
      'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36', fmtIso(base));
    const rows = audit.getAuditTrail({ limit: 1 });
    ok(rows[0].action_label === 'Login Gagal' && rows[0].entity_label === 'Login Pelanggan' &&
       rows[0].actor_label === 'Pelanggan' && rows[0].user_agent_label === 'Chrome 126 • Android 14 • HP',
      'baris log terdekorasi label + user-agent ringkas');
    ok(rows[0].details_message_label === 'Login gagal (Pelanggan): kredensial salah', 'pesan detail tanpa kode mentah');
    const stats = audit.getAuditStats();
    ok(stats.by_action.every((r) => r.label) && stats.by_entity_type.every((r) => r.label),
      'statistik filter berlabel Indonesia');

    // Penjadwalan idempoten: start kedua tidak membuat timer dobel.
    let runs = 0;
    ok(audit.startAuditRetentionSchedule({ initialDelayMs: 5, intervalMs: 60000, runCleanup: () => { runs++; } }) === true,
      'jadwal retensi mulai');
    ok(audit.startAuditRetentionSchedule({ initialDelayMs: 5, runCleanup: () => { runs += 100; } }) === false,
      'jadwal retensi kedua ditolak (idempoten)');
    await new Promise((r) => setTimeout(r, 40));
    ok(runs === 1, 'cleanup terjadwal jalan sekali: ' + runs);
    ok(audit.stopAuditRetentionSchedule() === true && audit.stopAuditRetentionSchedule() === false,
      'jadwal retensi berhenti bersih');

    raw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log(`\n${n} tes lulus`);
})().catch((e) => { console.error(e); process.exit(1); });
