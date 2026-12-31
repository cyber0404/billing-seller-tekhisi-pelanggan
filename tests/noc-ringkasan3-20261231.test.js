'use strict';
const fs = require('fs');
const path = require('path');
const s = fs.readFileSync(path.join(__dirname, '..', 'views/admin/mikrotik_display.ejs'), 'utf8');
const must = [
  '3 Bandwidth PPPoE Terbanyak Hari Ini',
  '3 PPPoE Sering Terputus Hari Ini',
  'topPanelRows((data.topBandwidth || []).slice(0, 3)',
  'topPanelRows((data.frequentOffline || []).slice(0, 3)',
  'grid-template-rows:minmax(0,.68fr) minmax(0,1.86fr) minmax(0,.56fr)'
];
for (const m of must) {
  if (!s.includes(m)) throw new Error('hilang: ' + m);
}
if (s.includes('5 Bandwidth PPPoE Terbanyak Hari Ini')) throw new Error('judul 5 masih ada');
console.log('noc-ringkasan3-20261231: OK');
