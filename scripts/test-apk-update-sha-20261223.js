'use strict';
// Update online APK: chunk docs/apk versi tertinggi harus merakit APK
// yang sha256-nya sama persis public/app-version.json (akar gagal
// sha256 2026-12-23: app-version v154, chunk masih v153).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.join(__dirname, '..');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; } else { fail++; console.log('FAIL', m); } };
const av = JSON.parse(fs.readFileSync(path.join(root, 'public/app-version.json'), 'utf8'));
const data = av.data || av;
const metas = fs.readdirSync(path.join(root, 'docs/apk'))
  .filter(f => /^gobesnet-billing-v\d+\.json$/.test(f))
  .sort((a, b) => parseInt(b.match(/v(\d+)/)[1], 10) - parseInt(a.match(/v(\d+)/)[1], 10));
ok(metas.length > 0, 'meta chunk ada');
const metaName = metas[0].replace(/\.json$/, '');
const meta = JSON.parse(fs.readFileSync(path.join(root, 'docs/apk', metas[0]), 'utf8'));
ok(meta.sha256 === data.sha256, `meta ${metaName} sha == app-version sha`);
ok(meta.file === data.apkFileName, 'meta file == apkFileName app-version');
let b64 = '';
for (let i = 1; i <= meta.parts; i++) {
  const p = path.join(root, 'docs/apk', `${metaName}.b64.${String(i).padStart(2, '0')}.txt`);
  ok(fs.existsSync(p), `part ${i} ada`);
  b64 += fs.readFileSync(p, 'utf8').trim();
}
const buf = Buffer.from(b64, 'base64');
ok(buf.length === meta.size, 'ukuran rakitan == meta.size');
ok(crypto.createHash('sha256').update(buf).digest('hex') === data.sha256, 'sha256 rakitan == app-version');
ok(buf.slice(0, 2).toString() === 'PK', 'rakitan APK zip valid');
const app = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
ok(app.includes('expectedSha'), 'route download pengaman sha app-version');
console.log(`test-apk-update-sha-20261223: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
