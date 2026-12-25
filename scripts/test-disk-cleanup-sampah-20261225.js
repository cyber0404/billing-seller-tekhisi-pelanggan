#!/usr/bin/env node
'use strict';
/**
 * Tes pembersihan sampah backup/instalasi Billing (fixture dummy saja,
 * tidak menyentuh database/data/sesi/backup asli):
 * chunk APK lama, APK rakitan lama, pre-upgrade, rollback gagal,
 * branding, tmp yatim, cap log.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const cleanup = require('../services/diskCleanupService');
const updateSvc = require('../services/gobesnetUpdateService');
const helper = require('../services/gobesnetUpdateHelper');

let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; console.log('ok -', msg); };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gobesnet-cleanup-test-'));
let seq = 0;
function fixture() {
  const root = path.join(tmpRoot, 'fx' + (++seq));
  fs.mkdirSync(root, { recursive: true });
  return root;
}
function write(root, rel, content = 'x') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}
function age(abs, msAgo) {
  const t = new Date(Date.now() - msAgo);
  fs.utimesSync(abs, t, t);
}
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const HOUR = 3600000;
const DAY = 86400000;

async function main() {
  // 1) filterLatestApkChunks + discovery: hanya chunk terbaru per prefix.
  {
    const filtered = cleanup.filterLatestApkChunks([
      'routes/a.js',
      'docs/apk/gobesnet-billing-v153.b64.01.txt',
      'docs/apk/gobesnet-billing-v153.json',
      'docs/apk/gobesnet-billing-v168.b64.01.txt',
      'docs/apk/gobesnet-billing-v168.json',
      'docs/apk/gobesnet-noc-tv-v109.b64.01.txt',
      'docs/apk/gobesnet-noc-tv-v110.b64.01.txt',
      'docs/apk/gobesnet-noc-tv-v110.json',
      'docs/PANDUAN.md'
    ]);
    ok(JSON.stringify(filtered) === JSON.stringify([
      'routes/a.js',
      'docs/apk/gobesnet-billing-v168.b64.01.txt',
      'docs/apk/gobesnet-billing-v168.json',
      'docs/apk/gobesnet-noc-tv-v110.b64.01.txt',
      'docs/apk/gobesnet-noc-tv-v110.json',
      'docs/PANDUAN.md'
    ]), 'filter chunk hanya terbaru Billing + NOC, path lain utuh');

    const root = fixture();
    write(root, 'routes/a.js', '// a\n');
    write(root, 'docs/apk/gobesnet-billing-v10.b64.01.txt', 'lama');
    write(root, 'docs/apk/gobesnet-billing-v11.b64.01.txt', 'baru');
    write(root, 'docs/apk/gobesnet-billing-v11.json', '{}');
    write(root, 'docs/apk/gobesnet-noc-tv-v3.b64.01.txt', 'lama');
    write(root, 'docs/apk/gobesnet-noc-tv-v4.b64.01.txt', 'baru');
    const discovered = updateSvc.discoverPermanentFiles(root);
    ok(discovered.includes('docs/apk/gobesnet-billing-v11.b64.01.txt') &&
      discovered.includes('docs/apk/gobesnet-noc-tv-v4.b64.01.txt') &&
      !discovered.some((f) => /v10|noc-tv-v3/.test(f)),
      'discovery manifest hanya chunk terbaru per prefix');
  }

  // 2) prune chunk: tidak di manifest dipangkas, rujukan app-version
  //    (rollback) dan versi terbaru dilindungi.
  {
    const root = fixture();
    for (const v of [10, 11, 12]) {
      write(root, `docs/apk/gobesnet-billing-v${v}.b64.01.txt`, 'chunk' + v);
      write(root, `docs/apk/gobesnet-billing-v${v}.json`, '{}');
    }
    write(root, 'public/app-version.json', JSON.stringify({
      data: { apkFileName: 'GobesNet-Billing-v11.apk', sha256: sha('apk11') }
    }));
    const manifest = ['docs/apk/gobesnet-billing-v12.b64.01.txt',
      'docs/apk/gobesnet-billing-v12.json'];
    let deleted = cleanup.pruneStaleApkChunks(root, { manifestPaths: manifest });
    ok(deleted.length === 2 && !exists(root, 'docs/apk/gobesnet-billing-v10.json') &&
      exists(root, 'docs/apk/gobesnet-billing-v11.json') &&
      exists(root, 'docs/apk/gobesnet-billing-v12.json'),
      'chunk tidak di manifest dipangkas, rujukan app-version selamat');
    write(root, 'public/app-version.json', JSON.stringify({
      data: { apkFileName: 'GobesNet-Billing-v12.apk', sha256: sha('apk12') }
    }));
    deleted = cleanup.pruneStaleApkChunks(root, { manifestPaths: manifest });
    ok(deleted.length === 2 && !exists(root, 'docs/apk/gobesnet-billing-v11.json'),
      'sesudah app-version naik, chunk lama ikut dipangkas');
    // Manifest lama yang masih memuat chunk lama: tidak ada yang dihapus.
    write(root, 'docs/apk/gobesnet-billing-v9.b64.01.txt', 'lama');
    deleted = cleanup.pruneStaleApkChunks(root, {
      manifestPaths: [...manifest, 'docs/apk/gobesnet-billing-v9.b64.01.txt']
    });
    ok(deleted.length === 0 && exists(root, 'docs/apk/gobesnet-billing-v9.b64.01.txt'),
      'chunk yang masih ada di manifest tidak dipangkas');
  }

  // 3) APK rakitan: Billing sha cocok app-version, NOC 2 terbaru.
  {
    const root = fixture();
    write(root, 'public/downloads/GobesNet-Billing-v10.apk', 'apk10');
    write(root, 'public/downloads/GobesNet-Billing-v11.apk', 'apk11');
    write(root, 'public/downloads/GobesNet-Billing-v12.apk', 'apk12-salah');
    write(root, 'public/downloads/gobesnet-billing.apk', 'alias-lama');
    write(root, 'public/downloads/logo-billing-rtrw.png', 'logo');
    write(root, 'public/app-version.json', JSON.stringify({
      data: { apkFileName: 'GobesNet-Billing-v11.apk', sha256: sha('apk11') }
    }));
    for (const v of [101, 102, 103, 104]) {
      write(root, `public/downloads/GobesNet-NOC-TV-v${v}.apk`, 'noc' + v);
    }
    write(root, 'public/downloads/gobesnet-noc-tv.apk', 'noc-alias-lama');
    write(root, 'public/noc-app-version.json', JSON.stringify({
      data: { apkFileName: 'GobesNet-NOC-TV-v104.apk', sha256: sha('noc104') }
    }));
    cleanup.pruneAssembledApks(root);
    ok(exists(root, 'public/downloads/GobesNet-Billing-v11.apk') &&
      !exists(root, 'public/downloads/GobesNet-Billing-v10.apk') &&
      !exists(root, 'public/downloads/GobesNet-Billing-v12.apk') &&
      !exists(root, 'public/downloads/gobesnet-billing.apk'),
      'APK Billing hanya yang sha cocok app-version yang disimpan');
    ok(exists(root, 'public/downloads/GobesNet-NOC-TV-v104.apk') &&
      exists(root, 'public/downloads/GobesNet-NOC-TV-v103.apk') &&
      !exists(root, 'public/downloads/GobesNet-NOC-TV-v102.apk') &&
      !exists(root, 'public/downloads/gobesnet-noc-tv.apk'),
      'APK NOC simpan terbaru + 1, alias lama dipangkas');
    ok(exists(root, 'public/downloads/logo-billing-rtrw.png'),
      'file non-APK di downloads tidak disentuh');
    // Tidak ada sha cocok: simpan terbaru saja, jangan hapus semua.
    write(root, 'public/downloads/GobesNet-Billing-v13.apk', 'apk13');
    write(root, 'public/app-version.json', JSON.stringify({
      data: { apkFileName: 'GobesNet-Billing-v13.apk', sha256: sha('belum-ada') }
    }));
    cleanup.pruneAssembledApks(root);
    ok(exists(root, 'public/downloads/GobesNet-Billing-v13.apk') &&
      !exists(root, 'public/downloads/GobesNet-Billing-v11.apk'),
      'tanpa sha cocok APK Billing terbaru tetap disimpan satu');
  }

  // 4) Pre-upgrade simpan 1 + sidecar.
  {
    const root = fixture();
    for (let i = 1; i <= 4; i++) {
      const abs = write(root, `backups/billing_pre_upgrade_2026122${i}_000000.db`, 'db' + i);
      write(root, `backups/billing_pre_upgrade_2026122${i}_000000.db-wal`, 'wal');
      age(abs, (5 - i) * DAY);
    }
    write(root, 'backups/billing_pre_upgrade_yatim.db-wal', 'wal-yatim');
    cleanup.prunePreUpgradeBackups(root);
    const left = fs.readdirSync(path.join(root, 'backups')).sort();
    ok(JSON.stringify(left) === JSON.stringify([
      'billing_pre_upgrade_20261224_000000.db',
      'billing_pre_upgrade_20261224_000000.db-wal'
    ]), 'pre-upgrade simpan 1 terbaru + sidecar-nya, yatim dibuang');
  }

  // 5) Rollback simpan 2 (keepDir di dalam kuota), branding 2/prefix.
  {
    const root = fixture();
    const dirs = [];
    for (let i = 0; i < 5; i++) {
      const abs = write(root, `backups/gobesnet-update-2026-12-2${i}/x.txt`, 'x');
      age(path.dirname(abs), (5 - i) * DAY);
      dirs.push(path.dirname(abs));
    }
    cleanup.pruneRollbackDirs(root, { keepDir: dirs[0] });
    let left = fs.readdirSync(path.join(root, 'backups'))
      .filter((d) => d.startsWith('gobesnet-update-'));
    ok(left.length === 2 && left.includes('gobesnet-update-2026-12-20') &&
      left.includes('gobesnet-update-2026-12-24'),
      'rollback simpan 2 termasuk folder yang sedang dipakai');
    for (const prefix of ['gobesnet-permanent-', 'gobesnet-branding-']) {
      for (let i = 0; i < 5; i++) {
        const abs = write(root, `backups/${prefix}2026122${i}/x.txt`, 'x');
        age(path.dirname(abs), (5 - i) * DAY);
      }
    }
    cleanup.pruneBrandingDirs(root);
    for (const prefix of ['gobesnet-permanent-', 'gobesnet-branding-']) {
      left = fs.readdirSync(path.join(root, 'backups'))
        .filter((d) => d.startsWith(prefix));
      ok(left.length === 2, 'branding ' + prefix + ' simpan 2');
    }
    // Helper pruneBackups: kuota sama.
    const root2 = fixture();
    let keepDir = null;
    for (let i = 0; i < 4; i++) {
      const abs = write(root2, `backups/gobesnet-update-lama-${i}/x.txt`, 'x');
      age(path.dirname(abs), (4 - i) * DAY);
      if (i === 0) keepDir = path.dirname(abs);
    }
    helper.pruneBackups({ rootDir: root2, backupDir: keepDir });
    left = fs.readdirSync(path.join(root2, 'backups'));
    ok(left.length === 2 && left.includes('gobesnet-update-lama-0'),
      'helper pruneBackups simpan 2 termasuk backupDir aktif');
  }

  // 6) Tmp yatim > 1 jam, hanya bila tidak ada kunci update berjalan.
  {
    const root = fixture();
    const oldRestore = write(root, 'backups/.restore-uploads-111-1-abc/public/uploads/a.txt', 'x');
    age(oldRestore, 2 * HOUR);
    age(path.join(root, 'backups/.restore-uploads-111-1-abc/public/uploads'), 2 * HOUR);
    age(path.join(root, 'backups/.restore-uploads-111-1-abc/public'), 2 * HOUR);
    age(path.join(root, 'backups/.restore-uploads-111-1-abc'), 2 * HOUR);
    const freshRestore = write(root, 'public/uploads/.restore-uploads-222-2-def/b.txt', 'x');
    const oldTmp = write(root, 'services/foo.js.gobesnet-tmp-123-abcd', 'x');
    age(oldTmp, 2 * HOUR);
    const youngTmp = write(root, 'routes/bar.js.gobesnet-tmp-123-abcd', 'x');
    const oldSettingsTmp = write(root, 'settings.json.restore-123.tmp', 'x');
    age(oldSettingsTmp, 2 * HOUR);
    const dataTmp = write(root, 'data/sesi.tmp', 'jangan-sentuh');
    age(dataTmp, 2 * HOUR);
    const uploadReal = write(root, 'public/uploads/foto-pelanggan.jpg', 'foto');
    age(uploadReal, 30 * DAY);

    let deleted = cleanup.sweepOrphanTmp(root, { updateLockRunning: true });
    ok(deleted.length === 0 && exists(root, 'services/foo.js.gobesnet-tmp-123-abcd'),
      'kunci update berjalan: sapuan tmp yatim dilewati utuh');
    deleted = cleanup.sweepOrphanTmp(root, { updateLockRunning: false });
    ok(!exists(root, 'backups/.restore-uploads-111-1-abc') &&
      !exists(root, 'services/foo.js.gobesnet-tmp-123-abcd') &&
      !exists(root, 'settings.json.restore-123.tmp'),
      'tmp/restore-uploads yatim > 1 jam disapu');
    ok(exists(root, 'public/uploads/.restore-uploads-222-2-def/b.txt') &&
      exists(root, 'routes/bar.js.gobesnet-tmp-123-abcd') &&
      exists(root, 'data/sesi.tmp') &&
      exists(root, 'public/uploads/foto-pelanggan.jpg'),
      'tmp segar, data, dan upload asli tidak disentuh');
    void freshRestore; void youngTmp;
    // Kunci segar terdeteksi, kunci basi tidak menghalangi.
    const lockDir = path.join(root, 'backups/.gobesnet-update.lockdir');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'info.json'), JSON.stringify({
      pid: process.pid, owner: 'helper', at: new Date().toISOString(),
      heartbeatAt: new Date().toISOString()
    }));
    ok(cleanup.updateLockRunning(root) === true, 'kunci segar terdeteksi berjalan');
    fs.writeFileSync(path.join(lockDir, 'info.json'), JSON.stringify({
      pid: 999999, owner: 'helper',
      at: new Date(Date.now() - 2 * HOUR).toISOString(),
      heartbeatAt: new Date(Date.now() - 2 * HOUR).toISOString()
    }));
    age(lockDir, 2 * HOUR);
    ok(cleanup.updateLockRunning(root) === false, 'kunci basi tidak menghalangi sapuan');
  }

  // 7) Cap log + rotasi winston.
  {
    const root = fixture();
    const big = write(root, 'logs/combined.log',
      'baris-lama\n'.repeat(2000) + 'BARIS-TERAKHIR\n');
    write(root, 'logs/error4.log', 'rotasi-4');
    write(root, 'logs/error5.log', 'rotasi-5');
    write(root, 'logs/error9.log', 'rotasi-9');
    write(root, 'logs/kecil.log', 'kecil\n');
    write(root, 'logs/settings-audit/settings-changes.jsonl',
      '{"lama":true}\n'.repeat(2000) + '{"terakhir":true}\n');
    const result = cleanup.capLogs(root, { maxBytes: 4096, tailBytes: 1024 });
    const combined = fs.readFileSync(big, 'utf8');
    ok(combined.length <= 1024 && combined.includes('BARIS-TERAKHIR'),
      'log besar di-cap simpan ekornya');
    ok(exists(root, 'logs/error4.log') && !exists(root, 'logs/error5.log') &&
      !exists(root, 'logs/error9.log'),
      'rotasi log melebihi base+4 dibuang');
    ok(fs.readFileSync(path.join(root, 'logs/kecil.log'), 'utf8') === 'kecil\n',
      'log kecil tidak disentuh');
    ok(fs.statSync(path.join(root,
      'logs/settings-audit/settings-changes.jsonl')).size <= 1024,
      'audit log settings ikut di-cap');
    ok(result.truncated.length === 2, 'cap log melaporkan file yang dipotong');
  }

  // 8) sweepDisk utuh + dryRun + yang tidak boleh disentuh.
  {
    const root = fixture();
    write(root, 'database/billing.db', 'DB-ASLI');
    write(root, 'data/noc.json', '{}');
    write(root, 'auth_info_baileys/creds.json', '{}');
    write(root, 'settings.json', '{}');
    write(root, 'backups/billing_db_20261225_000000.db', 'pasangan-db');
    write(root, 'backups/settings_20261225_000000.json', '{}');
    write(root, 'public/uploads/foto.jpg', 'foto');
    write(root, 'docs/apk/gobesnet-billing-v10.b64.01.txt', 'lama');
    write(root, 'docs/apk/gobesnet-billing-v11.b64.01.txt', 'baru');
    write(root, 'public/downloads/GobesNet-Billing-v10.apk', 'apk10');
    write(root, 'public/downloads/GobesNet-Billing-v11.apk', 'apk11');
    write(root, 'public/app-version.json', JSON.stringify({
      data: { apkFileName: 'GobesNet-Billing-v11.apk', sha256: sha('apk11') }
    }));
    for (let i = 0; i < 4; i++) {
      const abs = write(root, `backups/gobesnet-update-lama-${i}/x.txt`, 'x');
      age(path.dirname(abs), (4 - i) * DAY);
    }
    const dry = cleanup.sweepDisk(root, { dryRun: true, updateLockRunning: false });
    ok(dry.deleted.length > 0 && exists(root, 'docs/apk/gobesnet-billing-v10.b64.01.txt'),
      'dryRun melaporkan tanpa menghapus');
    const swept = cleanup.sweepDisk(root, { updateLockRunning: false });
    ok(swept.errors.length === 0 && !exists(root, 'docs/apk/gobesnet-billing-v10.b64.01.txt') &&
      exists(root, 'docs/apk/gobesnet-billing-v11.b64.01.txt') &&
      !exists(root, 'public/downloads/GobesNet-Billing-v10.apk'),
      'sweepDisk memangkas chunk + APK lama');
    for (const rel of ['database/billing.db', 'data/noc.json',
      'auth_info_baileys/creds.json', 'settings.json',
      'backups/billing_db_20261225_000000.db',
      'backups/settings_20261225_000000.json', 'public/uploads/foto.jpg']) {
      ok(exists(root, rel), 'tidak disentuh sapuan: ' + rel);
    }
    const again = cleanup.sweepDisk(root, { updateLockRunning: false });
    ok(again.deleted.length === 0 && again.errors.length === 0,
      'sapuan kedua idempoten, tidak ada yang terhapus lagi');
  }

  // 9) Jalur update GAGAL: folder rollback dipangkas simpan 2,
  //    chunk lama tidak disentuh.
  {
    const root = fixture();
    write(root, 'package.json', JSON.stringify({ name: 'fixture', dependencies: {} }));
    write(root, 'app-customer.js', "const VERSION = '1.0.0';\n");
    write(root, 'routes/a.js', '// lama\n');
    write(root, 'docs/apk/gobesnet-billing-v10.b64.01.txt', 'chunk-lama');
    write(root, 'docs/apk/gobesnet-billing-v11.b64.01.txt', 'chunk-baru');
    for (let i = 0; i < 4; i++) {
      const abs = write(root, `backups/gobesnet-update-gagal-${i}/x.txt`, 'x');
      age(path.dirname(abs), (4 - i) * DAY);
    }
    const newContent = '// baru\n';
    const manifest = {
      version: '2099.01.01.000000', notes: 'fixture gagal',
      packageCompatibility: { dependencyNames: [] },
      files: [
        { path: 'routes/a.js', sha256: sha(newContent), size: Buffer.byteLength(newContent) },
        { path: 'gobesnet-update.json' }
      ]
    };
    const fetchImpl = async (url) => {
      const body = url.includes('gobesnet-update.json')
        ? JSON.stringify(manifest) : 'isi-salah-hash';
      return {
        ok: true, status: 200, headers: { get: () => null },
        arrayBuffer: async () => Buffer.from(body)
      };
    };
    let failed = false;
    try {
      await updateSvc.runUpdate({
        rootDir: root, rawBase: 'https://fixture.invalid',
        fetchImpl, restartMode: 'none', spawnHelper: false
      });
    } catch (_) { failed = true; }
    ok(failed, 'update fixture gagal karena hash tidak cocok');
    const rollbackDirs = fs.readdirSync(path.join(root, 'backups'))
      .filter((d) => d.startsWith('gobesnet-update-') &&
        fs.statSync(path.join(root, 'backups', d)).isDirectory());
    ok(rollbackDirs.length === 2,
      'jalur gagal: folder rollback dipangkas simpan 2 (dapat ' +
      rollbackDirs.length + ')');
    ok(exists(root, 'docs/apk/gobesnet-billing-v10.b64.01.txt'),
      'jalur gagal: chunk lama tidak dipangkas');
    ok(fs.readFileSync(path.join(root, 'routes/a.js'), 'utf8') === '// lama\n',
      'jalur gagal: file lama utuh');
  }

  // 10) Wiring statis jalur sehat/startup/sysadmin.
  {
    const pkgRoot = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(pkgRoot, rel), 'utf8');
    ok(read('services/gobesnetUpdateHelper.js').includes('sweepDiskSafe(cfg, true, log)'),
      'helper sehat memangkas chunk/APK lama');
    ok(read('services/gobesnetUpdateHelper.js').includes('sweepDiskSafe(cfg, false, log)'),
      'helper rollback/gagal tidak memangkas chunk/APK');
    ok(read('app-customer.js').includes("last.status !== 'restarting'"),
      'startup tidak memangkas APK saat helper masih restarting');
    ok(read('services/sysadminService.js').includes('prunePreUpgradeBackups'),
      'sysadmin merotasi pre-upgrade sesudah snapshot');
    ok(read('scripts/sysadmin-upgrade.sh').includes('billing_pre_upgrade_*.db'),
      'script upgrade merotasi pre-upgrade');
    ok(read('services/backupService.js').includes('diskCleanup.sweepDisk'),
      'rotasi backup berkala ikut menyapu sampah instalasi');
    ok(read('config/logger.js').includes("rejections.log'), maxsize"),
      'log rejections winston di-cap');
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log(`\n${n} tes lulus`);
}

main().catch((e) => {
  console.error('GAGAL:', e && e.stack || e);
  process.exit(1);
});
