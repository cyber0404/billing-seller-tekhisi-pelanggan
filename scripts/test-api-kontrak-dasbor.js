// Kontrak alamat API APK <-> server: sapuan Bahasa Indonesia tidak
// boleh menerjemahkan alamat API (dasbor/cadangan/putuskan/kata sandi/
// mulai ulang pernah membuat dashboard semua peran 404).
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; } else { fail++; console.log('FAIL', m); } };
const api = fs.readFileSync(path.join(root, 'routes/customerAPI.js'), 'utf8');
// Alias server agar APK lama (v162) sembuh tanpa update APK.
for (const a of ['/app/admin/dasbor', '/app/admin/dasbor/full', '/app/collector/dasbor',
  '/app/tech/dasbor', '/agent/dasbor', '/app/admin/cadangan/create',
  '/app/tech/mikrotik/secret/putuskan', '/app/tech/tr069/device/kata sandi',
  '/app/tech/tr069/device/mulai ulang'])
  ok(api.includes("'" + a + "'"), 'alias server ' + a);
// APK memakai alamat resmi.
function walk(d) { return fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]); }
const kt = walk(path.join(root, 'android-app/app/src/main/java'))
  .filter(f => f.endsWith('.kt')).map(f => fs.readFileSync(f, 'utf8')).join('\n');
for (const bad of ['/dasbor', 'cadangan/create', 'secret/putuskan', 'device/kata', 'device/mulai'])
  ok(!kt.includes(bad), 'APK bersih ' + bad);
for (const good of ['/app/admin/dashboard', '/app/admin/dashboard/full',
  '/agent/dashboard', '/app/collector/dashboard', '/app/tech/dashboard',
  '/app/admin/backup/create', '/secret/kick', '/device/password', '/device/reboot'])
  ok(kt.includes(good), 'APK resmi ' + good);
// Semua alamat statis APK punya route server.
const pats = [];
for (const m of api.matchAll(/router\.(?:get|post|put|delete|patch)\((\[[^\]]+\]|'[^']+')/g)) {
  for (const q of m[1].matchAll(/'([^']+)'/g))
    pats.push(new RegExp('^' + q[1].replace(/:[A-Za-z0-9_]+/g, '[^/]+') + '$'));
}
const urls = new Set([...kt.matchAll(/\/api\/customer\/[A-Za-z0-9_/${}.-]+/g)].map(m => m[0]));
let checked = 0;
for (const u of urls) {
  if (u.includes('$') || u.includes('...') || u.endsWith('/')) continue;
  checked++;
  ok(pats.some(r => r.test(u.replace('/api/customer', ''))), 'route ada ' + u);
}
console.log(`kontrak API: ${pass} lulus, ${fail} gagal, ${checked} alamat statis diperiksa`);
process.exit(fail ? 1 : 0);
