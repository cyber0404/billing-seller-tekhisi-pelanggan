'use strict';
/* Fixture tombol Update GobesNet. Jalankan: node scripts/test-gobesnet-update.js */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const svc = require('../services/gobesnetUpdateService');

let passed = 0;
function ok(name, cond) {
  assert(cond, name);
  passed++;
  console.log('OK', name);
}

function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gobesnet-update-test-'));
  const root = path.join(tmp, 'server');
  const remote = path.join(tmp, 'remote');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(remote, { recursive: true });

  // Server lama + data yang tidak boleh disentuh.
  write(root, 'routes/adminPortal.js', '// lama\n');
  write(root, 'settings.json', '{"rahasia":true}');
  write(root, '.env', 'SECRET=1');
  write(root, 'database/billing.db', 'DB-ASLI');
  write(root, 'auth_info_baileys/creds.json', 'SESI-WA');
  write(root, 'public/uploads/foto.jpg', 'FOTO');
  write(root, 'package.json', '{"name":"fixture","version":"1.0.0"}\n');
  write(remote, 'package.json', '{"name":"fixture","version":"1.0.0"}\n');

  // Remote GitHub palsu: satu file berubah, satu file baru.
  const newAdmin = '// baru\nmodule.exports = 1;\n';
  const newSvc = '// layanan baru\nmodule.exports = 2;\n';
  write(remote, 'routes/adminPortal.js', newAdmin);
  write(remote, 'services/gobesnetUpdateService.js', newSvc);
  const manifest = {
    version: '2099.01.01.0000',
    notes: 'fixture',
    appVersion: '2.0.0',
    packageJson: {
      sha256: svc.sha256(Buffer.from('{"name":"fixture","version":"1.0.0"}\n')),
      size: Buffer.byteLength('{"name":"fixture","version":"1.0.0"}\n')
    },
    files: [
      { path: 'routes/adminPortal.js', sha256: svc.sha256(Buffer.from(newAdmin)), size: Buffer.byteLength(newAdmin) },
      { path: 'services/gobesnetUpdateService.js', sha256: svc.sha256(Buffer.from(newSvc)), size: Buffer.byteLength(newSvc) },
      { path: 'gobesnet-update.json' }
    ]
  };
  write(remote, 'gobesnet-update.json', JSON.stringify(manifest));

  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0].slice(1));
    const p = path.join(remote, rel);
    if (!p.startsWith(remote) || !fs.existsSync(p)) { res.writeHead(404); return res.end('no'); }
    res.end(fs.readFileSync(p));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const rawBase = 'http://127.0.0.1:' + server.address().port;

  try {
    const check = await svc.checkForUpdate({ rootDir: root, rawBase });
    ok('cek menemukan 2 file berubah', check.needsUpdate && check.changedFiles.length === 2);
    // Hitungan dialog konsisten manifest: total 3 = 2 kode + manifest,
    // yang dipasang 2 berubah + manifest = 3.
    ok('hitungan cek konsisten manifest (total/kode/berubah/dipasang)',
      check.totalFiles === 3 && check.codeFiles === 2 &&
      check.changedCount === 2 && check.unchangedCount === 0 &&
      check.installCount === 3 &&
      check.installCount === check.changedFiles.length + 1);

    const result = await svc.runUpdate({ rootDir: root, rawBase, restartMode: 'none' });
    ok('update terpasang', result.status === 'installed-needs-restart');
    ok('file berubah jadi baru', fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8') === newAdmin);
    ok('file baru terpasang', fs.existsSync(path.join(root, 'services/gobesnetUpdateService.js')));
    ok('settings utuh', fs.readFileSync(path.join(root, 'settings.json'), 'utf8') === '{"rahasia":true}');
    ok('.env utuh', fs.readFileSync(path.join(root, '.env'), 'utf8') === 'SECRET=1');
    ok('database utuh', fs.readFileSync(path.join(root, 'database/billing.db'), 'utf8') === 'DB-ASLI');
    ok('sesi WA utuh', fs.readFileSync(path.join(root, 'auth_info_baileys/creds.json'), 'utf8') === 'SESI-WA');
    ok('upload utuh', fs.readFileSync(path.join(root, 'public/uploads/foto.jpg'), 'utf8') === 'FOTO');
    const backups = fs.readdirSync(path.join(root, 'backups')).filter((d) => d.startsWith('gobesnet-update-'));
    ok('backup kode lama ada', backups.length >= 1 &&
      fs.readFileSync(path.join(root, 'backups', backups[0], 'routes/adminPortal.js'), 'utf8') === '// lama\n');

    const again = await svc.runUpdate({ rootDir: root, rawBase, restartMode: 'none' });
    ok('update kedua = sudah terbaru, tidak dobel', again.status === 'latest');

    // Hash rusak: harus gagal dan file lama dipertahankan.
    manifest.version = '2099.01.02.0000';
    manifest.files[0].sha256 = '0'.repeat(64);
    write(remote, 'gobesnet-update.json', JSON.stringify(manifest));
    let failed = false;
    try { await svc.runUpdate({ rootDir: root, rawBase, restartMode: 'none' }); } catch (_) { failed = true; }
    ok('hash rusak ditolak', failed);
    ok('file lama dipertahankan sesudah hash rusak',
      fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8') === newAdmin);

    // Manifest jahat menyentuh settings.json: ditolak allowlist.
    manifest.files = [{ path: 'settings.json', sha256: 'a'.repeat(64), size: 10 }, { path: 'gobesnet-update.json' }];
    write(remote, 'gobesnet-update.json', JSON.stringify(manifest));
    failed = false;
    try { await svc.checkForUpdate({ rootDir: root, rawBase }); } catch (_) { failed = true; }
    ok('manifest menyentuh settings.json ditolak', failed);

    // Regresi gagal cek live: manifest berisi file kode BARU yang belum
    // dikenal allowlist versi lama harus tetap lolos cek.
    ok('file kode baru sah diterima', svc.isSafeManifestPath('services/fiturBaru.js') &&
      svc.isSafeManifestPath('views/admin/halamanBaru.ejs') &&
      svc.isSafeManifestPath('app-customer.js'));
    ok('path data/rahasia tetap ditolak', !svc.isSafeManifestPath('database/billing.db') &&
      !svc.isSafeManifestPath('.env') && !svc.isSafeManifestPath('public/uploads/foto.jpg') &&
      !svc.isSafeManifestPath('../settings.json') && !svc.isSafeManifestPath('package.json'));
    const newFeature = '// fitur baru\nmodule.exports = 3;\n';
    write(remote, 'services/fiturBaru.js', newFeature);
    manifest.files = [
      { path: 'services/fiturBaru.js', sha256: svc.sha256(Buffer.from(newFeature)), size: Buffer.byteLength(newFeature) },
      { path: 'gobesnet-update.json' }
    ];
    write(remote, 'gobesnet-update.json', JSON.stringify(manifest));
    const checkNew = await svc.checkForUpdate({ rootDir: root, rawBase });
    ok('cek manifest file baru tidak gagal', checkNew.needsUpdate &&
      checkNew.changedFiles.includes('services/fiturBaru.js'));

    // Mirror fallback: sumber pertama 404, sumber kedua berhasil.
    let mirrorCalls = 0;
    const mirrorFetch = async (url) => {
      mirrorCalls++;
      if (url.startsWith('http://mirror-gagal')) {
        return { ok: false, status: 404, arrayBuffer: async () => Buffer.from('no') };
      }
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(JSON.stringify(manifest)) };
    };
    const checkMirror = await svc.checkForUpdate({
      rootDir: root, fetchImpl: mirrorFetch,
      rawBases: ['http://mirror-gagal', 'http://mirror-ok']
    });
    ok('cek update fallback mirror berhasil', checkMirror.ok && mirrorCalls >= 2 &&
      checkMirror.rawBase === 'http://mirror-ok');
    ok('settings tetap utuh', fs.readFileSync(path.join(root, 'settings.json'), 'utf8') === '{"rahasia":true}');

    // Syntax rusak: node --check menolak, rollback.
    const broken = 'function rusak( {\n';
    write(remote, 'routes/adminPortal.js', broken);
    manifest.files = [
      { path: 'routes/adminPortal.js', sha256: svc.sha256(Buffer.from(broken)), size: Buffer.byteLength(broken) },
      { path: 'gobesnet-update.json' }
    ];
    write(remote, 'gobesnet-update.json', JSON.stringify(manifest));
    failed = false;
    try { await svc.runUpdate({ rootDir: root, rawBase, restartMode: 'none' }); } catch (_) { failed = true; }
    ok('syntax rusak ditolak node --check', failed);
    ok('file lama dipertahankan sesudah syntax rusak',
      fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8') === newAdmin);
  // CRLF: GitHub menyajikan CRLF, manifest LF (dan sebaliknya) harus lolos,
  // yang terpasang versi LF. Ini regresi gagal "ukuran tidak cocok".
  const lfContent = '<html>\n<body>halo</body>\n</html>\n';
  const crlfContent = lfContent.replace(/\n/g, '\r\n');
  write(remote, 'views/dashboard.ejs', crlfContent);
  manifest.files = [
    { path: 'views/dashboard.ejs', sha256: svc.sha256(Buffer.from(lfContent)), size: Buffer.byteLength(lfContent) },
    { path: 'gobesnet-update.json' }
  ];
  write(remote, 'gobesnet-update.json', JSON.stringify(manifest));
  const crlfResult = await svc.runUpdate({ rootDir: root, rawBase, restartMode: 'none' });
  ok('update file CRLF dari GitHub lolos manifest LF', crlfResult.status === 'installed-needs-restart');
  ok('file CRLF terpasang sebagai LF', fs.readFileSync(path.join(root, 'views/dashboard.ejs'), 'utf8') === lfContent);
  const againCrlf = await svc.runUpdate({ rootDir: root, rawBase, restartMode: 'none' });
  ok('sesudah normalisasi tidak update berulang', againCrlf.status === 'latest');
  // Manifest CRLF, GitHub LF.
  write(remote, 'views/dashboard.ejs', lfContent.replace('halo', 'halo2'));
  const lf2 = lfContent.replace('halo', 'halo2');
  const crlf2 = lf2.replace(/\n/g, '\r\n');
  manifest.files = [
    { path: 'views/dashboard.ejs', sha256: svc.sha256(Buffer.from(crlf2)), size: Buffer.byteLength(crlf2) },
    { path: 'gobesnet-update.json' }
  ];
  write(remote, 'gobesnet-update.json', JSON.stringify(manifest));
  await svc.runUpdate({ rootDir: root, rawBase, restartMode: 'none' });
  ok('manifest CRLF + GitHub LF tetap terpasang LF',
    fs.readFileSync(path.join(root, 'views/dashboard.ejs'), 'utf8') === lf2);
  // Beda isi sungguhan: error rinci menyebut ukuran GitHub vs manifest.
  let detailErr = '';
  try {
    svc.verifyDownloaded({ path: 'views/admin/update.ejs', sha256: 'a'.repeat(64), size: 9999 }, Buffer.from('abc'));
  } catch (e) { detailErr = e.message; }
  ok('error ukuran tidak cocok rinci', /views\/admin\/update\.ejs/.test(detailErr) &&
    /GitHub 3 byte/.test(detailErr) && /manifest 9999 byte/.test(detailErr));

  // Kasus nyata 103707: CDN menyajikan SVG versi lama (6187) padahal
  // manifest baru 6184. Sumber basi dilewati, sumber sehat dipakai.
  const svgBaru = '<svg>baru</svg>\n';
  const svgEntry = { path: 'docs/screenshots/dashboard-omzet.svg',
    sha256: svc.sha256(Buffer.from(svgBaru)), size: Buffer.byteLength(svgBaru) };
  const staleFetch = async (url) => ({
    ok: true, status: 200, headers: { get: () => null },
    arrayBuffer: async () => Buffer.from(
      url.startsWith('http://cdn-basi') ? '<svg>lama-lebih-panjang</svg>\n' : svgBaru)
  });
  const staleRecovered = await svc.downloadVerifiedFile(
    svgEntry, ['http://cdn-basi', 'http://cdn-sehat'], { fetchImpl: staleFetch });
  ok('file basi di sumber pertama, sumber cadangan dipakai',
    staleRecovered.buf.toString('utf8') === svgBaru &&
    staleRecovered.rawBase === 'http://cdn-sehat' && staleRecovered.staleSources === 1);
  // BOM UTF-8 dari CDN (3 byte ekstra) bukan isi file teks.
  const bomVerified = svc.verifyDownloaded(svgEntry,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(svgBaru)]));
  ok('BOM teks dinormalkan, hash cocok',
    bomVerified.buf.toString('utf8') === svgBaru && bomVerified.normalized === true);
  let staleErr = '';
  try {
    await svc.downloadVerifiedFile(svgEntry, ['http://cdn-basi'], { fetchImpl: staleFetch });
  } catch (e) { staleErr = e.message; }
  ok('semua sumber basi: error rinci upload ulang manifest terakhir',
    /dashboard-omzet\.svg/.test(staleErr) && /manifest paling akhir/.test(staleErr));

  } finally {
    server.close();
  }

  // Helper: health OK dan rollback bila tidak sehat.
  const { spawn } = require('child_process');
  async function runHelper(healthy) {
    const hRoot = path.join(tmp, 'helper-' + String(healthy));
    const backupDir = path.join(hRoot, 'backups', 'gobesnet-update-x');
    write(hRoot, 'routes/adminPortal.js', '// baru\n');
    write(backupDir, 'routes/adminPortal.js', '// lama\n');
    let hits = 0;
    const hs = http.createServer((req, res) => {
      hits++;
      // Sesudah rollback, restart palsu membuat sehat lagi pada skenario bad.
      const rolledBack = fs.readFileSync(path.join(hRoot, 'routes/adminPortal.js'), 'utf8') === '// lama\n';
      if (healthy === 'wrong-version' && !rolledBack) {
        // Proses lama masih menjawab 200 tetapi versi aplikasi lama.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'ok', version: '1.0.0' }));
      }
      res.writeHead(healthy === true || rolledBack ? 200 : 500,
        { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: rolledBack ? '1.0.0' : '2.0.0' }));
    });
    await new Promise((r) => hs.listen(0, '127.0.0.1', r));
    const cfg = {
      rootDir: hRoot, backupDir,
      installed: [{ path: 'routes/adminPortal.js', existed: true }],
      restartMode: 'command', restartCommand: [process.execPath, '-e', 'process.exit(0)'],
      healthUrl: 'http://127.0.0.1:' + hs.address().port + '/admin/login',
      healthTimeoutMs: 4000, version: 'fixture', changedFiles: ['routes/adminPortal.js'], log: [],
      expectedAppVersion: '2.0.0', previousAppVersion: '1.0.0',
      lockDir: path.join(hRoot, 'backups', '.gobesnet-update.lockdir')
    };
    const cfgPath = path.join(backupDir, 'helper-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    fs.mkdirSync(cfg.lockDir, { recursive: true });
    fs.writeFileSync(path.join(cfg.lockDir, 'info.json'),
      JSON.stringify({ pid: 1, owner: 'updater', at: new Date().toISOString() }));
    const status = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath,
        [path.join(__dirname, '..', 'services', 'gobesnetUpdateHelper.js'), cfgPath],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(code) : reject(new Error(err)));
    });
    hs.close();
    assert.strictEqual(status, 0);
    return {
      result: JSON.parse(fs.readFileSync(path.join(hRoot, 'backups', 'gobesnet-update-last.json'), 'utf8')),
      content: fs.readFileSync(path.join(hRoot, 'routes/adminPortal.js'), 'utf8'),
      lockExists: fs.existsSync(cfg.lockDir),
      hits
    };
  }

  const good = await runHelper(true);
  ok('helper health OK versi cocok = success, file baru tetap', good.result.status === 'success' && good.content === '// baru\n');
  ok('helper melepas kunci anti-dobel sesudah selesai', good.lockExists === false);
  const bad = await runHelper(false);
  ok('helper tidak sehat = rollback, file lama kembali', bad.result.status === 'rolled-back' && bad.content === '// lama\n');
  const wrongVersion = await runHelper('wrong-version');
  ok('health 200 tetapi versi lama = rollback', wrongVersion.result.status === 'rolled-back' &&
    wrongVersion.content === '// lama\n');

  // Anti klik dobel: dua run bersamaan, yang kedua ditolak.
  const concRoot = path.join(tmp, 'conc');
  fs.mkdirSync(concRoot, { recursive: true });
  write(concRoot, 'package.json', '{"name":"fixture","version":"1.0.0"}\n');
  const slowFetch = async () => {
    await new Promise((r) => setTimeout(r, 300));
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(JSON.stringify(manifest)) };
  };
  const first = svc.runUpdate({ rootDir: concRoot, fetchImpl: slowFetch, spawnHelper: false }).catch((e) => e);
  let secondRejected = false;
  try { await svc.runUpdate({ rootDir: concRoot, fetchImpl: slowFetch, spawnHelper: false }); }
  catch (e) { secondRejected = /sedang berjalan/.test(e.message); }
  await first;
  ok('anti klik dobel bersamaan ditolak', secondRejected);

  // Guard restart: helper masih memegang kunci -> ditolak walau lama.
  write(concRoot, 'backups/gobesnet-update-last.json',
    JSON.stringify({ status: 'restarting', at: new Date().toISOString() }));
  fs.mkdirSync(path.join(concRoot, 'backups', '.gobesnet-update.lockdir'), { recursive: true });
  fs.writeFileSync(path.join(concRoot, 'backups', '.gobesnet-update.lockdir', 'info.json'),
    JSON.stringify({ pid: 1, owner: 'updater', at: new Date().toISOString() }));
  let restartRejected = false;
  try { await svc.runUpdate({ rootDir: concRoot, fetchImpl: slowFetch, spawnHelper: false }); }
  catch (e) { restartRejected = /sedang restart/.test(e.message); }
  ok('klik dobel saat restart ditolak', restartRejected);

  // Log update tertulis sebagai file.
  ok('log update file ada', fs.existsSync(path.join(root, 'backups', 'gobesnet-update.log')) &&
    fs.readFileSync(path.join(root, 'backups', 'gobesnet-update.log'), 'utf8').length > 0);
  ok('log helper tertulis', fs.existsSync(path.join(tmp, 'helper-true', 'backups', 'gobesnet-update.log')));


  // Update upstream sudah dihapus: hanya tombol Update GobesNet.
  const pkg = path.join(__dirname, '..');
  const readPkg = (rel) => fs.readFileSync(path.join(pkg, rel), 'utf8');
  const adminPortal = readPkg('routes/adminPortal.js');
  ok('endpoint update upstream hilang', !adminPortal.includes("'/update/run'") &&
    !adminPortal.includes("'/api/system/update'") && !adminPortal.includes('getUpdateInfo'));
  ok('endpoint Update GobesNet tetap ada', adminPortal.includes("'/update/gobesnet/run'") &&
    adminPortal.includes("'/update/gobesnet/check'"));
  const updateView = readPkg('views/admin/update.ejs');
  ok('halaman Update hanya GobesNet', updateView.includes('Update GobesNet Sekarang') && updateView.includes('Sudah Versi Terbaru') &&
    !/upstream/i.test(updateView) && !updateView.includes('/admin/update/run'));
  const updateSh = readPkg('update.sh');
  ok('update.sh tidak menarik kode remote', !/git (pull|fetch|reset)/.test(updateSh) &&
    updateSh.includes('Update GobesNet'));
  ok('update.sh + label menu masuk file permanen updater',
    svc.PERMANENT_FILES.includes('update.sh') &&
    svc.PERMANENT_FILES.includes('services/sidebarMenuService.js') &&
    svc.PERMANENT_FILES.includes('locales/id.json'));

  // Konfirmasi dalam halaman: dialog bawaan browser tidak dipakai.
  ok('tidak ada dialog konfirmasi bawaan', !/\bconfirm\s*\(/.test(updateView));
  ok('konfirmasi Ya/Batal dalam halaman ada',
    updateView.includes('id="gobesnetConfirm"') &&
    updateView.includes('Ya, Update Sekarang') && updateView.includes('id="gobesnetCancelBtn"'));

  // Simulasi klik persis script halaman dengan DOM + fetch palsu.
  const vm = require('vm');
  // Script tema anti-blank kini di head; ambil script yang berisi tombol update.
  const scriptMatch = [...updateView.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .find((m) => m[1].includes('gobesnetRunBtn'));
  assert(scriptMatch, 'script halaman update ada');
  const pageScript = scriptMatch[1].replace('<%= gobesnetToken %>', 'token-fixture');
  function fakeEl(id) {
    return {
      id, style: {}, textContent: '', disabled: false, handlers: {},
      addEventListener(type, fn) { this.handlers[type] = fn; },
      focus() { this.focused = true; },
      async click() { if (this.handlers.click) await this.handlers.click(); }
    };
  }
  const els = {};
  ['gobesnetStatus', 'gobesnetLog', 'gobesnetCheckBtn', 'gobesnetRunBtn',
   'gobesnetConfirm', 'gobesnetConfirmBtn', 'gobesnetCancelBtn', 'gobesnetRunText',
   'gobesnetConfirmText', 'gobesnetRelogin']
    .forEach((id) => { els[id] = fakeEl(id); });
  els.gobesnetConfirm.style.display = 'none';
  let fetchCalls = [];
  let runAttempts = 0;
  const sandbox = {
    document: { getElementById: (id) => els[id] },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, method: (opts && opts.method) || 'GET', cache: opts && opts.cache, body: opts && opts.body ? String(opts.body) : '' });
      const jsonRes = (status, data) => ({
        ok: status >= 200 && status < 300, status, url,
        text: async () => JSON.stringify(data),
        json: async () => data
      });
      if (url === '/admin/update/gobesnet/run') {
        runAttempts++;
        // Percobaan pertama: token lama ditolak, server kirim token baru.
        if (runAttempts === 1) {
          return jsonRes(403, { ok: false, gobesnetToken: 'token-baru', error: 'Token update diperbarui, pencet Ya sekali lagi' });
        }
        return jsonRes(200, { ok: true, status: 'latest', version: 'fixture', log: [], gobesnetToken: 'token-baru-2' });
      }
      if (url.startsWith('/admin/update/gobesnet/check')) return jsonRes(200, { ok: true, needsUpdate: true, manifestOnly: true, localVersion: 'fixture-lama', remoteVersion: 'fixture-baru', changedFiles: [], totalFiles: 3, codeFiles: 2, changedCount: 0, unchangedCount: 2, installCount: 1, notes: '' });
      return jsonRes(200, { ok: true, status: 'latest', version: 'fixture', log: [] });
    },
    URLSearchParams, setInterval, clearInterval, setTimeout, location: { reload() {} }, console
  };
  ok('halaman Update memuat gobes-error-text eksplisit',
    updateView.includes('/js/gobes-error-text.js'));
  sandbox.window = sandbox;
  vm.runInNewContext(readPkg('public/js/gobes-error-text.js'), sandbox);
  vm.runInNewContext(pageScript, sandbox);
  ok('tombol Update nonaktif sebelum cek menemukan update', els.gobesnetRunBtn.disabled === true || els.gobesnetConfirm.style.display === 'none');
  await new Promise((resolve) => setTimeout(resolve, 350));
  ok('cek otomatis menemukan update dan mengaktifkan tombol', els.gobesnetRunBtn.disabled === false && fetchCalls.length === 1);
  ok('status cek hitungan konsisten manifest, bukan 0 file berubah polos',
    els.gobesnetStatus.textContent.includes(
      '0 dari 2 file kode berubah + manifest = 1 file dipasang (manifest berisi 3 file)') &&
    els.gobesnetLog.textContent.includes('gobesnet-update.json (manifest, dipasang terakhir)'));
  fetchCalls = [];
  await els.gobesnetRunBtn.click();
  ok('klik Update membuka konfirmasi dalam halaman, belum mengirim',
    els.gobesnetConfirm.style.display === 'block' && fetchCalls.length === 0);
  ok('dialog konfirmasi menampilkan hitungan file yang sama dengan status',
    els.gobesnetConfirmText.textContent.includes(
      '0 dari 2 file kode berubah + manifest = 1 file dipasang (manifest berisi 3 file)'));
  await els.gobesnetCancelBtn.click();
  ok('klik Batal menutup konfirmasi, tidak mengirim',
    els.gobesnetConfirm.style.display === 'none' && fetchCalls.length === 0 &&
    /dibatalkan/.test(els.gobesnetStatus.textContent));
  await els.gobesnetRunBtn.click();
  await els.gobesnetConfirmBtn.click();
  ok('token ditolak: konfirmasi dibuka lagi tanpa reload',
    fetchCalls.length === 1 && els.gobesnetConfirm.style.display === 'block' &&
    /Token/.test(els.gobesnetStatus.textContent));
  await els.gobesnetConfirmBtn.click();
  ok('pencet Ya lagi memakai token baru dari server',
    fetchCalls.length === 2 && /token=token-baru/.test(fetchCalls[1].body) &&
    /terbaru/.test(els.gobesnetStatus.textContent));
  ok('versi sama sesudah selesai tombol nonaktif', els.gobesnetRunBtn.disabled === true);
  const adminSrc = readPkg('routes/adminPortal.js');
  ok('server mengembalikan token baru sukses+gagal',
    (adminSrc.match(/gobesnetToken/g) || []).length >= 4 &&
    adminSrc.includes('timingSafeEqual'));


  // ===== Perbaikan updater/instal 2026-12-20 =====
  const { spawnSync, spawn: spawnAsync } = require('child_process');
  const runAsync = (cmd, args, opts) => new Promise((resolve, reject) => {
    const child = spawnAsync(cmd, args, opts);
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  const pkgRoot = path.join(__dirname, '..');

  // (1) PERMANENT_FILES = semua kode aman hasil penemuan otomatis.
  const discovered = svc.discoverPermanentFiles(pkgRoot);
  ok('PERMANENT_FILES sama persis hasil discovery otomatis',
    JSON.stringify([...svc.PERMANENT_FILES].sort()) === JSON.stringify(discovered) &&
    svc.PERMANENT_FILES.length >= 200);
  for (const rel of ['routes/techPortal.js', 'services/whatsappService.js',
    'views/admin/settings.ejs', 'config/settingsManager.js',
    'middleware/rateLimiter.js', 'utils/tokenUtil.js', 'locales/en.json',
    'scripts/generate-gobesnet-update-manifest.js', 'public/css/style.css',
    'public/js/soundbox.js', 'public/img/logo-gn.png', 'public/privacy.html',
    'app-customer.js', 'gobesnet-branding.sh', 'update.sh', 'README.md',
    'docs/DEPLOY-STB.md', 'settings.example.json', '.env.example']) {
    ok('permanen termasuk ' + rel, svc.PERMANENT_FILES.includes(rel));
  }
  ok('permanen mengecualikan data/rahasia/android/APK',
    !svc.PERMANENT_FILES.some((f) => /^(database|data|android|auth_info|backups|logs)\//.test(f) ||
      f.startsWith('public/uploads/') || f.startsWith('public/downloads/') ||
      f === 'settings.json' || f === 'package.json' || f.endsWith('.apk')));
  ok('.html dan file public/root aman diterima',
    svc.isSafeManifestPath('public/halaman-baru.html') &&
    svc.isSafeManifestPath('public/sw.js') &&
    svc.isSafeManifestPath('.env.example') &&
    svc.isSafeManifestPath('settings.example.json'));
  ok('bootstrap updater lama menolak .env.example dan sekelasnya',
    !svc.isLegacyUpdaterSafePath('.env.example') &&
    !svc.isLegacyUpdaterSafePath('.gitignore') &&
    !svc.isLegacyUpdaterSafePath('LICENSE') &&
    !svc.isLegacyUpdaterSafePath('public/privacy.html') &&
    !svc.isLegacyUpdaterSafePath('public/manifest.webmanifest') &&
    !svc.isLegacyUpdaterSafePath('.env') &&
    !svc.isLegacyUpdaterSafePath('settings.json'));
  ok('bootstrap updater lama menerima file inti sidebar/updater',
    svc.isLegacyUpdaterSafePath('services/gobesnetUpdateService.js') &&
    svc.isLegacyUpdaterSafePath('public/css/admin.css') &&
    svc.isLegacyUpdaterSafePath('public/js/gobes-ui.js') &&
    svc.isLegacyUpdaterSafePath('views/admin/partials/sidebar.ejs') &&
    svc.isLegacyUpdaterSafePath('env-example.txt') &&
    svc.isLegacyUpdaterSafePath('public/sw.js') &&
    svc.isLegacyUpdaterSafePath('gobesnet-update.json'));
  ok('path berbahaya tetap ditolak',
    !svc.isSafeManifestPath('public/downloads/GobesNet-Billing-v144.apk') &&
    !svc.isSafeManifestPath('android-app/app/build.gradle') &&
    !svc.isSafeManifestPath('settings.json') &&
    !svc.isSafeManifestPath('.env') && !svc.isSafeManifestPath('.env.local') &&
    !svc.isSafeManifestPath('database/billing.db'));

  // Server remote kedua untuk skenario versi/package/encode/symlink.
  const root2 = path.join(tmp, 'server2');
  const remote2 = path.join(tmp, 'remote2');
  const pkgContent = '{"name":"fixture","version":"1.0.0"}\n';
  const pkgFp = { sha256: svc.sha256(Buffer.from(pkgContent)), size: Buffer.byteLength(pkgContent) };
  write(root2, 'package.json', pkgContent);
  write(remote2, 'package.json', pkgContent);
  write(root2, 'routes/a.js', '// sama\n');
  write(remote2, 'routes/a.js', '// sama\n');
  const entryA = { path: 'routes/a.js', sha256: svc.sha256(Buffer.from('// sama\n')), size: 8 };
  const localManifest2 = { version: '2026.01.01.000000', notes: 'lama', packageJson: pkgFp, files: [entryA, { path: 'gobesnet-update.json' }] };
  write(root2, 'gobesnet-update.json', JSON.stringify(localManifest2));
  let remote2Manifest = { ...localManifest2, version: '2026.01.02.000000', notes: 'baru' };
  write(remote2, 'gobesnet-update.json', JSON.stringify(remote2Manifest));
  const seenUrls = [];
  const server2 = http.createServer((req, res) => {
    seenUrls.push(req.url);
    const rel = decodeURIComponent(req.url.split('?')[0].slice(1));
    const p = path.join(remote2, rel);
    if (!p.startsWith(remote2) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) {
      res.writeHead(404); return res.end('no');
    }
    res.end(fs.readFileSync(p));
  });
  await new Promise((r) => server2.listen(0, '127.0.0.1', r));
  const rawBase2 = 'http://127.0.0.1:' + server2.address().port;
  try {
    // (3) Versi lebih baru, file sama: manifest saja dipasang.
    const checkOnly = await svc.checkForUpdate({ rootDir: root2, rawBase: rawBase2 });
    ok('versi baru file sama = needsUpdate manifestOnly',
      checkOnly.needsUpdate && checkOnly.manifestOnly && checkOnly.changedFiles.length === 0);
    // Manifest-saja bukan "0 file dipasang": 0 kode berubah + manifest = 1.
    ok('hitungan manifest-saja konsisten (0 berubah, 1 dipasang)',
      checkOnly.totalFiles === 2 && checkOnly.codeFiles === 1 &&
      checkOnly.changedCount === 0 && checkOnly.unchangedCount === 1 &&
      checkOnly.installCount === 1);
    const onlyResult = await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' });
    ok('log pasang manifest-saja menyebut 1 file (0 kode + manifest)',
      onlyResult.installCount === 1 && onlyResult.changedCount === 0 &&
      onlyResult.log.includes('Terpasang: 1 file (0 file kode berubah + manifest)'));
    ok('manifest baru terpasang walau file sama',
      onlyResult.status === 'installed-needs-restart' &&
      JSON.parse(fs.readFileSync(path.join(root2, 'gobesnet-update.json'), 'utf8')).version === '2026.01.02.000000');
    const latest2 = await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' });
    ok('sesudah manifest baru = terbaru', latest2.status === 'latest');

    // (3) Downgrade ditolak jelas, file tidak berubah.
    remote2Manifest = { ...localManifest2, version: '2025.01.01.000000' };
    write(remote2, 'gobesnet-update.json', JSON.stringify(remote2Manifest));
    let downgradeErr = '';
    try { await svc.checkForUpdate({ rootDir: root2, rawBase: rawBase2 }); }
    catch (e) { downgradeErr = e.message; }
    ok('downgrade ditolak jelas', /lebih lama/.test(downgradeErr) && /downgrade/.test(downgradeErr));
    downgradeErr = '';
    try { await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' }); }
    catch (e) { downgradeErr = e.message; }
    ok('run downgrade ditolak, manifest lokal utuh', /lebih lama/.test(downgradeErr) &&
      JSON.parse(fs.readFileSync(path.join(root2, 'gobesnet-update.json'), 'utf8')).version === '2026.01.02.000000');

    // (7) package.json beda metadata/rentang versi: BOLEH (kasus live
    // upstream vs GitHub GobesNet). Dependensi baru: tolak jelas.
    write(root2, 'package.json', '{"name":"botlokal-customer-portal","version":"1.0.0","dependencies":{"express":"^4.18.2","better-sqlite3":"^11.3.0"}}\n');
    write(remote2, 'package.json', '{"name":"gobesnet-billing","version":"1.0.0","author":"Cyber 004","dependencies":{"express":"^4.18.2","better-sqlite3":"^12.11.1"}}\n');
    remote2Manifest = {
      version: '2026.01.03.000000', notes: 'package beda metadata',
      packageJson: { sha256: 'b'.repeat(64), size: 10 },
      packageLock: { sha256: 'c'.repeat(64), size: 10 },
      packageCompatibility: {
        dependencyNames: ['better-sqlite3', 'express'],
        acceptedPackageJsonSha256: ['b'.repeat(64)],
        acceptedPackageLockSha256: ['c'.repeat(64)]
      },
      files: [entryA, { path: 'gobesnet-update.json' }]
    };
    write(remote2, 'gobesnet-update.json', JSON.stringify(remote2Manifest));
    const pkgMetaCheck = await svc.checkForUpdate({ rootDir: root2, rawBase: rawBase2 });
    ok('package.json beda metadata/rentang versi tidak menolak',
      pkgMetaCheck.ok && /beda/.test(pkgMetaCheck.packageWarning || ''));
    // Manifest lama tanpa kompatibilitas: package GitHub dicek semantik.
    remote2Manifest = { version: '2026.01.03.000000', notes: 'x', files: [entryA, { path: 'gobesnet-update.json' }] };
    write(remote2, 'gobesnet-update.json', JSON.stringify(remote2Manifest));
    const pkgLegacyCheck = await svc.checkForUpdate({ rootDir: root2, rawBase: rawBase2 });
    ok('manifest lama package beda metadata tetap boleh', pkgLegacyCheck.ok);
    // Dependensi runtime baru di GitHub: tolak + petunjuk npm install.
    write(remote2, 'package.json', '{"name":"gobesnet-billing","dependencies":{"express":"^4.18.2","better-sqlite3":"^12.11.1","paket-baru":"^1.0.0"}}\n');
    let pkgErr = '';
    try { await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' }); }
    catch (e) { pkgErr = e.message; }
    ok('dependensi baru ditolak jelas + nama paket + npm install',
      /dependensi baru \(paket-baru\)/.test(pkgErr) && /npm install/.test(pkgErr));
    // Baseline dikenal: sidik jari upstream live diterima walau manifest
    // packageJson menunjuk baseline itu (bootstrap updater lama).
    ok('baseline package upstream dikenal',
      svc.KNOWN_PACKAGE_JSON_BASELINES[0].sha256 ===
        '7e13df7d701495849da6a29ae1f5fe6928e8134d7f30ddb5c1d5147eb6740854' &&
      svc.assessPackageCompatibility(
        { dependencies: { express: '^4', 'better-sqlite3': '^11' } },
        ['better-sqlite3', 'express']).ok &&
      !svc.assessPackageCompatibility({ dependencies: {} }, ['express']).ok);
    write(root2, 'package.json', pkgContent);
    write(remote2, 'package.json', pkgContent);

    // (6) URL encode + .html + .sh CRLF jadi LF + mode +x dipertahankan.
    const spaceContent = '// fitur spasi\nmodule.exports = 9;\n';
    const htmlContent = '<html><body>halo</body></html>\n';
    const shLf = '#!/bin/bash\necho halo\n';
    write(remote2, 'services/fitur baru.js', spaceContent);
    write(remote2, 'public/halaman.html', htmlContent);
    write(remote2, 'update.sh', shLf.replace(/\n/g, '\r\n'));
    write(root2, 'update.sh', '#!/bin/bash\necho lama\n');
    fs.chmodSync(path.join(root2, 'update.sh'), 0o644);
    remote2Manifest = {
      version: '2026.01.04.000000', notes: 'encode', packageJson: pkgFp,
      files: [
        { path: 'services/fitur baru.js', sha256: svc.sha256(Buffer.from(spaceContent)), size: Buffer.byteLength(spaceContent) },
        { path: 'public/halaman.html', sha256: svc.sha256(Buffer.from(htmlContent)), size: Buffer.byteLength(htmlContent) },
        { path: 'update.sh', sha256: svc.sha256(Buffer.from(shLf)), size: Buffer.byteLength(shLf) },
        { path: 'gobesnet-update.json' }
      ]
    };
    write(remote2, 'gobesnet-update.json', JSON.stringify(remote2Manifest));
    seenUrls.length = 0;
    await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' });
    ok('file nama spasi terunduh via URL encode',
      fs.existsSync(path.join(root2, 'services/fitur baru.js')) &&
      seenUrls.some((u) => u.includes('fitur%20baru.js')));
    ok('.html terpasang', fs.readFileSync(path.join(root2, 'public/halaman.html'), 'utf8') === htmlContent);
    ok('.sh CRLF terpasang LF + executable',
      fs.readFileSync(path.join(root2, 'update.sh'), 'utf8') === shLf &&
      (fs.statSync(path.join(root2, 'update.sh')).mode & 0o111) !== 0);

    // (6) Symlink tujuan ditolak, file di luar tidak disentuh.
    const outside = path.join(tmp, 'outside.js');
    fs.writeFileSync(outside, '// luar\n');
    fs.mkdirSync(path.join(root2, 'routes'), { recursive: true });
    try { fs.symlinkSync(outside, path.join(root2, 'routes/link.js')); } catch (_) {}
    const linkContent = '// jahat\n';
    write(remote2, 'routes/link.js', linkContent);
    remote2Manifest = {
      version: '2026.01.05.000000', notes: 'symlink', packageJson: pkgFp,
      files: [
        { path: 'routes/link.js', sha256: svc.sha256(Buffer.from(linkContent)), size: Buffer.byteLength(linkContent) },
        { path: 'gobesnet-update.json' }
      ]
    };
    write(remote2, 'gobesnet-update.json', JSON.stringify(remote2Manifest));
    let symlinkErr = '';
    try { await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' }); }
    catch (e) { symlinkErr = e.message; }
    ok('symlink tujuan ditolak, file luar utuh',
      /symlink/.test(symlinkErr) && fs.readFileSync(outside, 'utf8') === '// luar\n');
    fs.unlinkSync(path.join(root2, 'routes/link.js'));

    // (6) Pruning backup simpan 5.
    for (let i = 0; i < 7; i++) {
      const d = path.join(root2, 'backups', 'gobesnet-update-lama-' + i);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'x.txt'), 'x');
      const old = new Date(Date.now() - (10 - i) * 86400000);
      fs.utimesSync(d, old, old);
    }
    remote2Manifest = { ...localManifest2, version: '2026.01.06.000000', notes: 'prune' };
    write(remote2, 'gobesnet-update.json', JSON.stringify(remote2Manifest));
    await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' });
    const backupDirs = fs.readdirSync(path.join(root2, 'backups'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('gobesnet-update-'));
    ok('backup update dipangkas simpan 5', backupDirs.length <= 5);

    // (6) Kunci segar menolak, kunci basi dibersihkan.
    const lockDir2 = path.join(root2, 'backups', '.gobesnet-update.lockdir');
    fs.mkdirSync(lockDir2, { recursive: true });
    fs.writeFileSync(path.join(lockDir2, 'info.json'),
      JSON.stringify({ pid: 1, owner: 'helper', at: new Date().toISOString() }));
    let lockErr = '';
    try { await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' }); }
    catch (e) { lockErr = e.message; }
    ok('kunci helper segar menolak update dobel', /sedang berjalan/.test(lockErr));
    fs.writeFileSync(path.join(lockDir2, 'info.json'),
      JSON.stringify({ pid: 1, owner: 'helper', at: new Date(Date.now() - 20 * 60000).toISOString() }));
    const staleResult = await svc.runUpdate({ rootDir: root2, rawBase: rawBase2, restartMode: 'none' });
    ok('kunci basi dibersihkan, update jalan lagi',
      staleResult.status === 'latest' && !fs.existsSync(lockDir2));
  } finally {
    server2.close();
  }

  ok('compareVersions numerik per segmen',
    svc.compareVersions('2026.12.20.201245', '2026.12.20.1309') > 0 &&
    svc.compareVersions('2026.1.1', '2026.01.01.000000') === 0 &&
    svc.compareVersions('x', '2026.1.1') === null);

  // (2) Generator: help/flag asing tidak menulis, notes gabung, versi
  // Jakarta+detik anti mundur, >8MB ditolak, discovery otomatis.
  const genRoot = path.join(tmp, 'gen');
  write(genRoot, 'app-customer.js', "const VERSION = '9.9.9';\n");
  write(genRoot, 'package.json', pkgContent);
  write(genRoot, 'package-lock.json', '{"lockfileVersion":3}\n');
  write(genRoot, 'routes/a.js', '// a\n');
  write(genRoot, 'views/a.ejs', '<p>a</p>\n');
  write(genRoot, 'public/x.html', '<p>x</p>\n');
  write(genRoot, '.env.example', 'PORT=3001\n');
  write(genRoot, '.gitignore', 'node_modules/\n');
  write(genRoot, 'public/downloads/GobesNet-Billing-v1.apk', 'APK');
  write(genRoot, 'android-app/x.js', '// android\n');
  write(genRoot, 'settings.json', '{"rahasia":true}');
  write(genRoot, 'database/billing.db', 'DB');
  const genScript = path.join(pkgRoot, 'scripts/generate-gobesnet-update-manifest.js');
  const runGen = (args, env) => spawnSync(process.execPath, [genScript, ...args],
    { encoding: 'utf8', env: { ...process.env, ...(env || {}) } });
  let gen = runGen(['--root', genRoot, 'catatan', 'rilis', 'baru']);
  ok('generator jalan di root tes', gen.status === 0);
  let genManifest = JSON.parse(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'), 'utf8'));
  ok('notes generator menggabung semua argumen', genManifest.notes === 'catatan rilis baru');
  ok('versi generator Jakarta sampai detik',
    /^\d{4}\.\d{2}\.\d{2}\.\d{6}$/.test(genManifest.version));
  ok('generator discovery otomatis + pengecualian benar',
    genManifest.files.some((f) => f.path === 'public/x.html') &&
    genManifest.files.some((f) => f.path === 'routes/a.js') &&
    !genManifest.files.some((f) => f.path.includes('downloads') ||
      f.path.startsWith('android') || f.path === 'settings.json' ||
      f.path.startsWith('database')) &&
    genManifest.appVersion === '9.9.9' &&
    genManifest.packageJson.sha256 === pkgFp.sha256);
  const manifestHashBefore = svc.sha256(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json')));
  gen = runGen(['--root', genRoot, '--help']);
  ok('generator --help exit 0 tidak menulis', gen.status === 0 &&
    svc.sha256(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'))) === manifestHashBefore);
  gen = runGen(['--root', genRoot, '--ngawur']);
  ok('generator flag asing exit bukan nol tidak menulis', gen.status !== 0 &&
    svc.sha256(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'))) === manifestHashBefore);
  genManifest.version = '2099.01.01.000000';
  fs.writeFileSync(path.join(genRoot, 'gobesnet-update.json'), JSON.stringify(genManifest));
  gen = runGen(['--root', genRoot, 'anti', 'mundur']);
  genManifest = JSON.parse(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'), 'utf8'));
  ok('versi generator anti mundur', gen.status === 0 &&
    svc.compareVersions(genManifest.version, '2099.01.01.000000') > 0);
  write(genRoot, 'services/big.js', Buffer.alloc(8 * 1024 * 1024 + 1, 97));
  const hashBeforeBig = svc.sha256(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json')));
  gen = runGen(['--root', genRoot, 'besar']);
  ok('generator menolak file >8MB tanpa menulis manifest', gen.status !== 0 &&
    /melebihi batas/.test(gen.stderr + gen.stdout) &&
    svc.sha256(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'))) === hashBeforeBig);
  fs.unlinkSync(path.join(genRoot, 'services/big.js'));
  gen = runGen(['--root', genRoot, 'bersih', 'lagi']);
  ok('generator pulih sesudah file besar dihapus', gen.status === 0);
  gen = runGen(['--root', genRoot, '--legacy-bootstrap', 'bootstrap', 'updater', 'lama']);
  genManifest = JSON.parse(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'), 'utf8'));
  ok('generator bootstrap tanpa .env.example/sekelasnya', gen.status === 0 &&
    !genManifest.files.some((f) => f.path === '.env.example' || f.path === '.gitignore' || f.path === 'public/x.html') &&
    genManifest.files.some((f) => f.path === 'routes/a.js') &&
    genManifest.files.every((f) => svc.isLegacyUpdaterSafePath(f.path)));
  ok('generator bootstrap sidik jari baseline live + kompatibilitas',
    genManifest.packageJson.sha256 === svc.KNOWN_PACKAGE_JSON_BASELINES[0].sha256 &&
    genManifest.packageLock.sha256 === svc.KNOWN_PACKAGE_LOCK_BASELINES[0].sha256 &&
    Array.isArray(genManifest.packageCompatibility.dependencyNames) &&
    genManifest.packageCompatibility.acceptedPackageJsonSha256.includes(pkgFp.sha256));
  gen = runGen(['--root', genRoot, '--live-package-baseline', 'baseline', 'live']);
  genManifest = JSON.parse(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'), 'utf8'));
  ok('generator live-package-baseline manifest penuh sidik jari upstream',
    gen.status === 0 &&
    genManifest.files.some((f) => f.path === '.env.example') &&
    genManifest.packageJson.sha256 === svc.KNOWN_PACKAGE_JSON_BASELINES[0].sha256 &&
    genManifest.packageCompatibility.acceptedPackageJsonSha256.includes(pkgFp.sha256));
  gen = runGen(['--root', genRoot, 'penuh', 'lagi']);
  genManifest = JSON.parse(fs.readFileSync(path.join(genRoot, 'gobesnet-update.json'), 'utf8'));
  ok('generator penuh sesudah bootstrap memasukkan lagi file tertunda', gen.status === 0 &&
    genManifest.files.some((f) => f.path === '.env.example') &&
    genManifest.files.some((f) => f.path === 'public/x.html'));

  // (2) --verify-github: bandingkan manifest GitHub + timeout.
  const verifyRemote = path.join(tmp, 'verify-remote');
  fs.cpSync(genRoot, verifyRemote, { recursive: true });
  let verifyDelay = 0;
  const verifyServer = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0].slice(1));
    const p = path.join(verifyRemote, rel);
    const send = () => {
      if (!p.startsWith(verifyRemote) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) {
        res.writeHead(404); return res.end('no');
      }
      res.end(fs.readFileSync(p));
    };
    if (verifyDelay) setTimeout(send, verifyDelay); else send();
  });
  await new Promise((r) => verifyServer.listen(0, '127.0.0.1', r));
  const verifyBase = 'http://127.0.0.1:' + verifyServer.address().port;
  try {
    gen = await runAsync(process.execPath,
      [genScript, '--root', genRoot, '--verify-github'],
      { env: { ...process.env, GOBESNET_GITHUB_RAW_BASE: verifyBase } });
    ok('--verify-github cocok = OK', gen.status === 0 && /OK:/.test(gen.stdout));
    write(verifyRemote, 'routes/a.js', '// beda\n');
    gen = await runAsync(process.execPath,
      [genScript, '--root', genRoot, '--verify-github'],
      { env: { ...process.env, GOBESNET_GITHUB_RAW_BASE: verifyBase } });
    ok('--verify-github file beda = gagal', gen.status !== 0 &&
      /BEDA DARI MANIFEST/.test(gen.stdout));
    write(verifyRemote, 'routes/a.js', '// a\n');
    const remoteManifest = JSON.parse(fs.readFileSync(path.join(verifyRemote, 'gobesnet-update.json'), 'utf8'));
    remoteManifest.version = '2000.01.01.000000';
    fs.writeFileSync(path.join(verifyRemote, 'gobesnet-update.json'), JSON.stringify(remoteManifest));
    gen = await runAsync(process.execPath,
      [genScript, '--root', genRoot, '--verify-github'],
      { env: { ...process.env, GOBESNET_GITHUB_RAW_BASE: verifyBase } });
    ok('--verify-github manifest GitHub beda versi = gagal', gen.status !== 0 &&
      /VERSI MANIFEST BEDA/.test(gen.stdout));
    verifyDelay = 2000;
    gen = await runAsync(process.execPath,
      [genScript, '--root', genRoot, '--verify-github'],
      { env: { ...process.env, GOBESNET_GITHUB_RAW_BASE: verifyBase, GOBESNET_VERIFY_TIMEOUT_MS: '300' } });
    ok('--verify-github timeout = gagal jelas', gen.status !== 0);
  } finally {
    verifyServer.close();
  }

  // (5) Branding: dir salah exit !=0, default dir script, baca manifest,
  // hash+cache-bust, URL encode, +x, kunci, hash gagal tidak memasang.
  const brandingScript = path.join(pkgRoot, 'gobesnet-branding.sh');
  let brandRun = spawnSync('bash', [brandingScript], {
    encoding: 'utf8', cwd: tmp,
    env: { ...process.env, GOBESNET_BILLING_DIR: path.join(tmp, 'tidak-ada') }
  });
  ok('branding folder salah exit bukan nol', brandRun.status !== 0 &&
    /tidak valid/.test(brandRun.stderr));
  const brandRoot = path.join(tmp, 'brand-server');
  const brandRemote = path.join(tmp, 'brand-remote');
  const brandApp = "const VERSION = '9.9.9';\n// baru\n";
  const brandSh = fs.readFileSync(brandingScript, 'utf8');
  write(brandRoot, 'app-customer.js', "const VERSION = '1.0.0';\n// lama\n");
  write(brandRoot, 'package.json', pkgContent);
  write(brandRoot, 'gobesnet-branding.sh', brandSh);
  write(brandRemote, 'app-customer.js', brandApp);
  write(brandRemote, 'package.json', pkgContent);
  write(brandRemote, 'gobesnet-branding.sh', brandSh);
  write(brandRemote, 'update.sh', '#!/bin/bash\necho update\n');
  const spaceContent = '// fitur spasi\nmodule.exports = 9;\n';
  const htmlContent = '<html><body>halo</body></html>\n';
  write(brandRemote, 'services/fitur baru.js', spaceContent);
  write(brandRemote, 'public/halaman.html', htmlContent);
  const brandEntry = (rel, content) => ({
    path: rel, sha256: svc.sha256(Buffer.from(content)), size: Buffer.byteLength(content)
  });
  const brandManifest = {
    version: '2026.01.01.000000', notes: 'brand', appVersion: '9.9.9', packageJson: pkgFp,
    files: [
      brandEntry('app-customer.js', brandApp),
      brandEntry('gobesnet-branding.sh', brandSh),
      brandEntry('update.sh', '#!/bin/bash\necho update\n'),
      brandEntry('services/fitur baru.js', spaceContent),
      brandEntry('public/halaman.html', htmlContent),
      { path: 'gobesnet-update.json' }
    ]
  };
  write(brandRemote, 'gobesnet-update.json', JSON.stringify(brandManifest));
  const brandUrls = [];
  const brandServer = http.createServer((req, res) => {
    brandUrls.push(req.url);
    const rel = decodeURIComponent(req.url.split('?')[0].slice(1));
    const p = path.join(brandRemote, rel);
    if (!p.startsWith(brandRemote) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) {
      res.writeHead(404); return res.end('no');
    }
    res.end(fs.readFileSync(p));
  });
  await new Promise((r) => brandServer.listen(0, '127.0.0.1', r));
  const brandBase = 'http://127.0.0.1:' + brandServer.address().port;
  const runBranding = (env) => runAsync('bash',
    [path.join(brandRoot, 'gobesnet-branding.sh')], {
      cwd: tmp,
      env: { ...process.env, GOBESNET_GITHUB_RAW_BASE: brandBase, ...(env || {}) }
    });
  try {
    brandRun = await runBranding();
    ok('branding default dir script + baca manifest berhasil',
      brandRun.status === 0 && fs.readFileSync(path.join(brandRoot, 'app-customer.js'), 'utf8') === brandApp);
    ok('branding cache-bust + URL encode',
      brandUrls.length > 0 && brandUrls.every((u) => u.includes('gobesnet=')) &&
      brandUrls.some((u) => u.includes('fitur%20baru.js')));
    ok('branding memasang html + update.sh executable',
      fs.existsSync(path.join(brandRoot, 'public/halaman.html')) &&
      (fs.statSync(path.join(brandRoot, 'update.sh')).mode & 0o111) !== 0 &&
      (fs.statSync(path.join(brandRoot, 'gobesnet-branding.sh')).mode & 0o111) !== 0);
    ok('branding memasang manifest paling akhir',
      JSON.parse(fs.readFileSync(path.join(brandRoot, 'gobesnet-update.json'), 'utf8')).version === '2026.01.01.000000');
    ok('branding tidak memakai daftar file manual',
      !brandSh.includes('GOBESNET_PERMANENT_FILES=(') &&
      brandSh.includes('gobesnet-update.json'));
    // Hash gagal: file lokal beda, unduhan tidak cocok manifest ->
    // exit bukan nol dan file lokal tidak diubah.
    write(brandRoot, 'app-customer.js', "const VERSION = '1.0.0';\n// lama\n");
    write(brandRemote, 'app-customer.js', '// rusak tanpa manifest baru\n');
    brandRun = await runBranding();
    ok('branding hash gagal exit bukan nol, file lama utuh',
      brandRun.status !== 0 &&
      fs.readFileSync(path.join(brandRoot, 'app-customer.js'), 'utf8').includes('// lama'));
    write(brandRemote, 'app-customer.js', brandApp);
    brandRun = await runBranding();
    ok('branding memulihkan lagi sesudah hash benar',
      brandRun.status === 0 &&
      fs.readFileSync(path.join(brandRoot, 'app-customer.js'), 'utf8') === brandApp);
    // Kunci segar menolak branding bersamaan.
    const brandLock = path.join(brandRoot, 'backups', '.gobesnet-update.lockdir');
    fs.mkdirSync(brandLock, { recursive: true });
    brandRun = await runBranding();
    ok('branding ditolak saat kunci update aktif', brandRun.status !== 0);
    fs.rmSync(brandLock, { recursive: true, force: true });
    brandRun = await runBranding();
    ok('branding idempoten jalan lagi', brandRun.status === 0);
  } finally {
    brandServer.close();
  }

  // (4) README/config selaras: cd, cp, port 3001, PM2 billing-rtrw, APK, restore.
  const readme = readPkg('README.md');
  const deploy = readPkg('docs/DEPLOY-STB.md');
  const envExample = readPkg('.env.example');
  ok('contoh .env identik', envExample === readPkg('env-example.txt'));
  ok('contoh config port+PM2 selaras',
    envExample.includes('PORT=3001') && envExample.includes('PM2_APP_NAME=billing-rtrw') &&
    JSON.parse(readPkg('settings.example.json')).server_port === 3001 &&
    JSON.parse(readPkg('settings.example.json')).pm2_app_name === 'billing-rtrw');
  ok('README instal benar',
    readme.includes('cd billing-rtrw') && readme.includes('cp .env.example .env') &&
    readme.includes('cp settings.example.json settings.json') &&
    readme.includes('pm2 start app-customer.js --name billing-rtrw') &&
    readme.includes('pm2 save') && readme.includes('pm2 startup') &&
    readme.includes('/downloads/gobesnet-billing.apk') &&
    readme.includes('public/downloads/GobesNet-Billing-v') &&
    readme.includes('Restore data') && !readme.includes('billing-rtrw.apk') &&
    !readme.includes('cp env-example.txt'));
  ok('DEPLOY-STB selaras', deploy.includes('cd billing-rtrw') &&
    deploy.includes('pm2 start app-customer.js --name billing-rtrw') &&
    deploy.includes('cp .env.example .env') &&
    !deploy.includes('--name gobesnet-billing'));
  // (8) .gitignore pengecualian APK downloads sesudah pola *.apk.
  const gitignore = readPkg('.gitignore');
  ok('.gitignore pengecualian public/downloads/*.apk',
    gitignore.indexOf('!public/downloads/*.apk') > gitignore.indexOf('*.apk'));


  // ===== Self-healing restarting basi + error cek rinci (2026-12-20) =====
  // Pid yang pasti mati: anak proses yang sudah selesai dan di-reap.
  const deadPid = await new Promise((resolve, reject) => {
    const child = spawnAsync(process.execPath, ['-e', 'process.exit(0)']);
    child.on('error', reject);
    child.on('close', () => resolve(child.pid));
  });
  ok('pid anak selesai terdeteksi mati', svc.isPidAlive(deadPid) === false &&
    svc.isPidAlive(process.pid) === true);

  function restartingFixture(name, { localVersion, resultVersion, ageMs, lock }) {
    const rRoot = path.join(tmp, name);
    write(rRoot, 'package.json', pkgContent);
    write(rRoot, 'gobesnet-update.json', JSON.stringify({
      version: localVersion, notes: 'fixture', packageJson: pkgFp,
      files: [{ path: 'gobesnet-update.json' }]
    }));
    write(rRoot, 'backups/gobesnet-update-last.json', JSON.stringify({
      ok: true, status: 'restarting', version: resultVersion,
      changedFiles: ['routes/a.js'],
      at: new Date(Date.now() - ageMs).toISOString(), log: ['Terpasang: 1 file']
    }));
    if (lock) {
      const lockDir = path.join(rRoot, 'backups', '.gobesnet-update.lockdir');
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, 'info.json'), JSON.stringify(lock));
    }
    return rRoot;
  }
  const lockDirOf = (rRoot) => path.join(rRoot, 'backups', '.gobesnet-update.lockdir');
  const persisted = (rRoot) => JSON.parse(
    fs.readFileSync(path.join(rRoot, 'backups', 'gobesnet-update-last.json'), 'utf8'));

  // Lock hilang + versi manifest sama + sudah lewat tenggang = success.
  let rRoot = restartingFixture('recon-success', {
    localVersion: '2026.12.20.033400', resultVersion: '2026.12.20.033400',
    ageMs: 10 * 60000, lock: null
  });
  let recon = svc.getLastResult(rRoot);
  ok('restarting basi lock hilang versi sama = success terekonsiliasi',
    recon.status === 'success' && recon.ok === true && recon.reconciled === true &&
    persisted(rRoot).status === 'success' &&
    recon.log.some((l) => /direkonsiliasi/.test(l)));
  ok('rekonsiliasi tidak berulang sesudah success',
    svc.getLastResult(rRoot).status === 'success' &&
    persisted(rRoot).log.filter((l) => /direkonsiliasi/.test(l)).length === 1);

  // Lock hilang + versi beda = failed jujur rinci.
  rRoot = restartingFixture('recon-failed', {
    localVersion: '2026.12.20.025500', resultVersion: '2026.12.20.033400',
    ageMs: 10 * 60000, lock: null
  });
  recon = svc.getLastResult(rRoot);
  ok('restarting basi versi beda = failed jujur rinci',
    recon.status === 'failed' && recon.ok === false &&
    /2026\.12\.20\.025500/.test(recon.error) && /2026\.12\.20\.033400/.test(recon.error) &&
    persisted(rRoot).status === 'failed');

  // Baru restarting + lock hilang sesaat: jangan balapan dengan helper.
  rRoot = restartingFixture('recon-grace', {
    localVersion: '2026.12.20.033400', resultVersion: '2026.12.20.033400',
    ageMs: 5000, lock: null
  });
  ok('restarting segar lock hilang belum direkonsiliasi (tenggang)',
    svc.getLastResult(rRoot).status === 'restarting');

  // Pid helper mati di lock (heartbeat baru sekalipun) = rekonsiliasi +
  // lock basi dilepas.
  rRoot = restartingFixture('recon-dead-helper', {
    localVersion: '2026.12.20.033400', resultVersion: '2026.12.20.033400',
    ageMs: 60000,
    lock: { pid: deadPid, owner: 'helper', version: '2026.12.20.033400',
      at: new Date(Date.now() - 60000).toISOString(),
      heartbeatAt: new Date().toISOString() }
  });
  recon = svc.getLastResult(rRoot);
  ok('pid helper mati = success + lock basi dilepas',
    recon.status === 'success' && !fs.existsSync(lockDirOf(rRoot)) &&
    recon.log.some((l) => /pid helper/.test(l)));

  // Helper benar-benar jalan (pid hidup + heartbeat segar): jangan ganggu.
  rRoot = restartingFixture('recon-alive-helper', {
    localVersion: '2026.12.20.033400', resultVersion: '2026.12.20.033400',
    ageMs: 10 * 60000,
    lock: { pid: process.pid, owner: 'helper', version: '2026.12.20.033400',
      at: new Date(Date.now() - 60000).toISOString(),
      heartbeatAt: new Date().toISOString() }
  });
  recon = svc.getLastResult(rRoot);
  ok('helper hidup heartbeat segar tidak diganggu',
    recon.status === 'restarting' && fs.existsSync(lockDirOf(rRoot)));

  // Lock legacy: pid server lama mati tetapi umur <5 menit, helper lama
  // mungkin masih health-check -> tunggu. Lewat 5 menit -> rekonsiliasi.
  rRoot = restartingFixture('recon-legacy-young', {
    localVersion: '2026.12.20.033400', resultVersion: '2026.12.20.033400',
    ageMs: 60000,
    lock: { pid: deadPid, owner: 'updater', at: new Date(Date.now() - 60000).toISOString() }
  });
  ok('lock legacy muda tidak diganggu (helper lama mungkin jalan)',
    svc.getLastResult(rRoot).status === 'restarting' && fs.existsSync(lockDirOf(rRoot)));
  rRoot = restartingFixture('recon-legacy-old', {
    localVersion: '2026.12.20.033400', resultVersion: '2026.12.20.033400',
    ageMs: 10 * 60000,
    lock: { pid: deadPid, owner: 'updater', at: new Date(Date.now() - 10 * 60000).toISOString() }
  });
  recon = svc.getLastResult(rRoot);
  ok('lock legacy tua pid mati = direkonsiliasi + lock dilepas',
    recon.status === 'success' && !fs.existsSync(lockDirOf(rRoot)));

  // Kunci helper mati tidak mengunci update berikutnya 15 menit.
  const deadLockRoot = path.join(tmp, 'dead-lock');
  fs.mkdirSync(path.join(deadLockRoot, 'backups', '.gobesnet-update.lockdir'), { recursive: true });
  fs.writeFileSync(path.join(deadLockRoot, 'backups', '.gobesnet-update.lockdir', 'info.json'),
    JSON.stringify({ pid: deadPid, owner: 'helper', at: new Date().toISOString(),
      heartbeatAt: new Date().toISOString() }));
  svc.acquireLock(deadLockRoot, { owner: 'updater' });
  const acquired = JSON.parse(fs.readFileSync(
    path.join(deadLockRoot, 'backups', '.gobesnet-update.lockdir', 'info.json'), 'utf8'));
  ok('kunci helper mati dibersihkan, kunci baru catat pid+heartbeat',
    acquired.pid === process.pid && Boolean(acquired.heartbeatAt));
  svc.releaseLock(deadLockRoot);

  // Helper claim/heartbeat/release guard.
  const helper = require('../services/gobesnetUpdateHelper');
  const hCfgRoot = path.join(tmp, 'helper-claim');
  const hCfg = { rootDir: hCfgRoot, version: '2099.01.01.0000',
    lockDir: path.join(hCfgRoot, 'backups', '.gobesnet-update.lockdir') };
  fs.mkdirSync(hCfg.lockDir, { recursive: true });
  fs.writeFileSync(path.join(hCfg.lockDir, 'info.json'),
    JSON.stringify({ pid: 1, owner: 'updater', at: '2026-12-20T00:00:00.000Z' }));
  helper.claimLock(hCfg);
  let lockInfo = helper.readLockInfo(hCfg);
  ok('helper claim lock: pid helper + heartbeat, at awal dipertahankan',
    lockInfo.pid === process.pid && lockInfo.owner === 'helper' &&
    Boolean(lockInfo.heartbeatAt) && lockInfo.at === '2026-12-20T00:00:00.000Z');
  const firstHeartbeat = lockInfo.heartbeatAt;
  await new Promise((r) => setTimeout(r, 10));
  helper.heartbeatLock(hCfg);
  lockInfo = helper.readLockInfo(hCfg);
  ok('helper heartbeat memperbarui lock', lockInfo.heartbeatAt >= firstHeartbeat);
  fs.writeFileSync(path.join(hCfg.lockDir, 'info.json'),
    JSON.stringify({ ...lockInfo, pid: 1, owner: 'updater' }));
  helper.releaseLock(hCfg);
  ok('helper tidak menghapus kunci milik proses lain', fs.existsSync(hCfg.lockDir));
  fs.writeFileSync(path.join(hCfg.lockDir, 'info.json'),
    JSON.stringify({ ...lockInfo, pid: process.pid, owner: 'helper' }));
  helper.releaseLock(hCfg);
  ok('helper melepas kunci miliknya sendiri', !fs.existsSync(hCfg.lockDir));

  // Cek update gagal: error rinci semua mirror, bukan generik.
  const failFetch = async (url) => {
    if (url.startsWith('http://mirror-404')) {
      return { ok: false, status: 404, statusText: 'Not Found',
        headers: { get: () => null }, arrayBuffer: async () => Buffer.from('no') };
    }
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:443');
    cause.code = 'ECONNREFUSED';
    throw Object.assign(new TypeError('fetch failed'), { cause });
  };
  let checkErr = '';
  try {
    await svc.checkForUpdate({ rootDir: root2, fetchImpl: failFetch,
      rawBases: ['http://mirror-404', 'http://mirror-mati'] });
  } catch (e) { checkErr = e.message; }
  ok('gagal cek rinci: semua mirror + HTTP + cause jaringan',
    /mirror-404/.test(checkErr) && /HTTP 404/.test(checkErr) &&
    /mirror-mati/.test(checkErr) && /ECONNREFUSED/.test(checkErr) &&
    checkErr !== 'Gagal cek update');
  // Manifest rusak di mirror pertama, mirror kedua sehat: tetap berhasil.
  const badThenGoodFetch = async (url) => {
    if (url.startsWith('http://mirror-rusak')) {
      return { ok: true, status: 200, headers: { get: () => null },
        arrayBuffer: async () => Buffer.from('<html>502 Bad Gateway</html>') };
    }
    return { ok: true, status: 200, headers: { get: () => null },
      arrayBuffer: async () => Buffer.from(JSON.stringify(remote2Manifest)) };
  };
  const mirrorRecovered = await svc.checkForUpdate({ rootDir: root2,
    fetchImpl: badThenGoodFetch, rawBases: ['http://mirror-rusak', 'http://mirror-sehat'] });
  ok('manifest non-JSON mirror pertama, mirror kedua dipakai',
    mirrorRecovered.ok && mirrorRecovered.rawBase === 'http://mirror-sehat');

  // Route: sesi habis JSON 401 + no-store + error cek tidak generik.
  ok('route sesi habis endpoint update = JSON 401 rinci',
    adminSrc.includes('SESSION_EXPIRED') && adminSrc.includes('Sesi admin habis'));
  ok('route update cache no-store', adminSrc.includes("no-store, no-cache, must-revalidate") &&
    (adminSrc.match(/noStoreUpdate\(res\)/g) || []).length >= 4);
  ok('route cek error rinci berkode', adminSrc.includes('GOBESNET_CHECK_FAILED') &&
    adminSrc.includes('Gagal cek GitHub GobesNet: '));

  // UI: non-JSON/sesi habis/error server tampil rinci, fetch no-store.
  function makeUpdatePage(fetchImpl) {
    const pageEls = {};
    ['gobesnetStatus', 'gobesnetLog', 'gobesnetCheckBtn', 'gobesnetRunBtn',
     'gobesnetConfirm', 'gobesnetConfirmBtn', 'gobesnetCancelBtn', 'gobesnetRunText']
      .forEach((id) => { pageEls[id] = fakeEl(id); });
    pageEls.gobesnetConfirm.style.display = 'none';
    const calls = [];
    const pageSandbox = {
      document: { getElementById: (id) => pageEls[id] },
      fetch: async (url, opts) => { calls.push({ url, opts }); return fetchImpl(url, opts); },
      URLSearchParams, setInterval, clearInterval, setTimeout,
      location: { reload() {} }, console
    };
    pageSandbox.window = pageSandbox;
    vm.runInNewContext(readPkg('public/js/gobes-error-text.js'), pageSandbox);
    vm.runInNewContext(pageScript, pageSandbox);
    return { els: pageEls, calls };
  }
  const htmlRes = (status, url, body) => ({ ok: status < 300, status, url, text: async () => body });
  const jsonRes2 = (status, url, data) => ({ ok: status < 300, status, url, text: async () => JSON.stringify(data) });

  let page = makeUpdatePage(async (url) =>
    htmlRes(200, 'http://stb/admin/login', '<html><body>Login Admin</body></html>'));
  await page.els.gobesnetCheckBtn.click();
  ok('UI cek sesi habis (HTML login) tampil rinci, bukan generik',
    /Sesi admin habis/.test(page.els.gobesnetStatus.textContent) &&
    /HTTP 200/.test(page.els.gobesnetStatus.textContent) &&
    page.calls[0].opts.cache === 'no-store');
  page = makeUpdatePage(async (url) =>
    jsonRes2(502, url, { ok: false, error: 'Gagal cek GitHub GobesNet: HTTP 404 saat mengambil manifest' }));
  await page.els.gobesnetCheckBtn.click();
  ok('UI cek error server rinci ditampilkan apa adanya',
    /HTTP 404 saat mengambil manifest/.test(page.els.gobesnetStatus.textContent));
  page = makeUpdatePage(async (url) => htmlRes(502, url, 'Bad Gateway dari proxy'));
  await page.els.gobesnetCheckBtn.click();
  ok('UI cek non-JSON tampil HTTP + cuplikan respons',
    /bukan JSON \(HTTP 502/.test(page.els.gobesnetStatus.textContent) &&
    /Bad Gateway dari proxy/.test(page.els.gobesnetStatus.textContent));
  page = makeUpdatePage(async () => { throw new TypeError('Failed to fetch'); });
  await page.els.gobesnetCheckBtn.click();
  ok('UI cek jaringan putus tampil rinci',
    /Tidak bisa menghubungi server/.test(page.els.gobesnetStatus.textContent) &&
    /Failed to fetch/.test(page.els.gobesnetStatus.textContent));
  ok('UI tidak punya pesan generik Gagal cek update',
    !updateView.includes("'Gagal cek update'") && updateView.includes("cache: 'no-store'"));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nSEMUA LULUS: ' + passed + ' pemeriksaan fixture Update GobesNet');
}

main().catch((e) => { console.error('GAGAL:', e); process.exit(1); });
