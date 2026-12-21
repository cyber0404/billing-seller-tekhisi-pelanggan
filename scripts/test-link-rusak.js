'use strict';
// Cek link rusak statis: href /admin... di views + sidebar vs route terdaftar.
// Tanpa jaringan, tanpa menyentuh pembayaran.
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
function walk(dir, ext, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (e.name.endsWith(ext)) out.push(p);
  } return out;
}
const routeFiles = [...walk(path.join(root, 'routes'), '.js'), path.join(root, 'app-customer.js')];
const patterns = [];
for (const f of routeFiles) {
  const src = fs.readFileSync(f, 'utf8');
  const isAdmin = f.endsWith('adminPortal.js');
  for (const m of src.matchAll(/router\.(?:get|post|put|delete|patch)\(\s*['"`]([^'"`]+)['"`]/g)) {
    patterns.push((isAdmin ? '/admin' : '') + m[1]);
  }
  for (const m of src.matchAll(/app\.(?:get|post|put|delete|patch|use)\(\s*['"`](\/[^'"`]*)['"`]/g)) patterns.push(m[1]);
}
function matches(href) {
  const clean = href.split('?')[0].split('#')[0].replace(/\/$/, '') || '/';
  return patterns.some((p) => {
    const rx = new RegExp('^' + p.replace(/\/$/, '').replace(/:[^/]+/g, '[^/]+').replace(/\*/g, '.*') + '(/.*)?$');
    return rx.test(clean);
  });
}
const hrefs = new Map();
for (const f of [...walk(path.join(root, 'views'), '.ejs'), path.join(root, 'services/sidebarMenuService.js')]) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/href\s*[:=]\s*["'](\/admin[^"'<>\s]*)/g)) {
    const h = m[1].replace(/<%[\s\S]*?%>/g, '1');
    if (!hrefs.has(h)) hrefs.set(h, path.relative(root, f));
  }
}
const broken = [...hrefs].filter(([h]) => !matches(h));
if (broken.length) {
  console.error('LINK RUSAK:', broken.map(([h, f]) => `${h} (${f})`).join('\n'));
  process.exit(1);
}
console.log(`test-link-rusak: ${hrefs.size} link admin cocok route, 0 rusak`);
