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

  // Remote GitHub palsu: satu file berubah, satu file baru.
  const newAdmin = '// baru\nmodule.exports = 1;\n';
  const newSvc = '// layanan baru\nmodule.exports = 2;\n';
  write(remote, 'routes/adminPortal.js', newAdmin);
  write(remote, 'services/gobesnetUpdateService.js', newSvc);
  const manifest = {
    version: '2099.01.01.0000',
    notes: 'fixture',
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

  } finally {
    server.close();
  }

  // Helper: health OK dan rollback bila tidak sehat.
  const { spawn } = require('child_process');
  async function runHelper(healthy) {
    const hRoot = path.join(tmp, healthy ? 'helper-ok' : 'helper-bad');
    const backupDir = path.join(hRoot, 'backups', 'gobesnet-update-x');
    write(hRoot, 'routes/adminPortal.js', '// baru\n');
    write(backupDir, 'routes/adminPortal.js', '// lama\n');
    let hits = 0;
    const hs = http.createServer((req, res) => {
      hits++;
      // Sesudah rollback, restart palsu membuat sehat lagi pada skenario bad.
      const rolledBack = fs.readFileSync(path.join(hRoot, 'routes/adminPortal.js'), 'utf8') === '// lama\n';
      res.writeHead(healthy || rolledBack ? 200 : 500);
      res.end('x');
    });
    await new Promise((r) => hs.listen(0, '127.0.0.1', r));
    const cfg = {
      rootDir: hRoot, backupDir,
      installed: [{ path: 'routes/adminPortal.js', existed: true }],
      restartMode: 'command', restartCommand: [process.execPath, '-e', 'process.exit(0)'],
      healthUrl: 'http://127.0.0.1:' + hs.address().port + '/admin/login',
      healthTimeoutMs: 4000, version: 'fixture', changedFiles: ['routes/adminPortal.js'], log: []
    };
    const cfgPath = path.join(backupDir, 'helper-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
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
      hits
    };
  }

  const good = await runHelper(true);
  ok('helper health OK = success, file baru tetap', good.result.status === 'success' && good.content === '// baru\n');
  const bad = await runHelper(false);
  ok('helper tidak sehat = rollback, file lama kembali', bad.result.status === 'rolled-back' && bad.content === '// lama\n');

  // Anti klik dobel: dua run bersamaan, yang kedua ditolak.
  const concRoot = path.join(tmp, 'conc');
  fs.mkdirSync(concRoot, { recursive: true });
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

  // Guard restart: hasil terakhir restarting baru saja -> ditolak.
  write(concRoot, 'backups/gobesnet-update-last.json',
    JSON.stringify({ status: 'restarting', at: new Date().toISOString() }));
  let restartRejected = false;
  try { await svc.runUpdate({ rootDir: concRoot, fetchImpl: slowFetch, spawnHelper: false }); }
  catch (e) { restartRejected = /sedang restart/.test(e.message); }
  ok('klik dobel saat restart ditolak', restartRejected);

  // Log update tertulis sebagai file.
  ok('log update file ada', fs.existsSync(path.join(root, 'backups', 'gobesnet-update.log')) &&
    fs.readFileSync(path.join(root, 'backups', 'gobesnet-update.log'), 'utf8').length > 0);
  ok('log helper tertulis', fs.existsSync(path.join(tmp, 'helper-ok', 'backups', 'gobesnet-update.log')));


  // Update upstream sudah dihapus: hanya tombol Update GobesNet.
  const pkg = path.join(__dirname, '..');
  const readPkg = (rel) => fs.readFileSync(path.join(pkg, rel), 'utf8');
  const adminPortal = readPkg('routes/adminPortal.js');
  ok('endpoint update upstream hilang', !adminPortal.includes("'/update/run'") &&
    !adminPortal.includes("'/api/system/update'") && !adminPortal.includes('getUpdateInfo'));
  ok('endpoint Update GobesNet tetap ada', adminPortal.includes("'/update/gobesnet/run'") &&
    adminPortal.includes("'/update/gobesnet/check'"));
  const updateView = readPkg('views/admin/update.ejs');
  ok('halaman Update hanya GobesNet', updateView.includes('Update GobesNet Sekarang') &&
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
  const scriptMatch = updateView.match(/<script>([\s\S]*?)<\/script>/);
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
   'gobesnetConfirm', 'gobesnetConfirmBtn', 'gobesnetCancelBtn']
    .forEach((id) => { els[id] = fakeEl(id); });
  els.gobesnetConfirm.style.display = 'none';
  let fetchCalls = [];
  let runAttempts = 0;
  const sandbox = {
    document: { getElementById: (id) => els[id] },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, method: (opts && opts.method) || 'GET', body: opts && opts.body ? String(opts.body) : '' });
      if (url === '/admin/update/gobesnet/run') {
        runAttempts++;
        // Percobaan pertama: token lama ditolak, server kirim token baru.
        if (runAttempts === 1) {
          return { json: async () => ({ ok: false, gobesnetToken: 'token-baru', error: 'Token update diperbarui, pencet Ya sekali lagi' }) };
        }
        return { json: async () => ({ ok: true, status: 'latest', version: 'fixture', log: [], gobesnetToken: 'token-baru-2' }) };
      }
      return { json: async () => ({ ok: true, status: 'latest', version: 'fixture', log: [] }) };
    },
    URLSearchParams, setInterval, clearInterval, location: { reload() {} }, console
  };
  vm.runInNewContext(pageScript, sandbox);
  await els.gobesnetRunBtn.click();
  ok('klik Update membuka konfirmasi dalam halaman, belum mengirim',
    els.gobesnetConfirm.style.display === 'block' && fetchCalls.length === 0);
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
  ok('tombol aktif lagi sesudah selesai', els.gobesnetRunBtn.disabled === false);
  const adminSrc = readPkg('routes/adminPortal.js');
  ok('server mengembalikan token baru sukses+gagal',
    (adminSrc.match(/gobesnetToken/g) || []).length >= 4 &&
    adminSrc.includes('timingSafeEqual'));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nSEMUA LULUS: ' + passed + ' pemeriksaan fixture Update GobesNet');
}

main().catch((e) => { console.error('GAGAL:', e); process.exit(1); });
