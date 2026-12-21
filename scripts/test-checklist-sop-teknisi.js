'use strict';
// Checklist SOP wajib sebelum tiket teknisi selesai, di semua pintu.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const sop = require('../utils/techSopChecklist');
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; };

const full = sop.SOP_CHECKLIST_ITEMS.map(label => ({ label, done: true }));
ok(sop.SOP_CHECKLIST_ITEMS.length === 8, 'SOP baku 8 item');
ok(sop.validateSopChecklist(full).ok, 'checklist lengkap lolos');
ok(!sop.validateSopChecklist([]).ok, 'kosong ditolak');
ok(!sop.validateSopChecklist([{ label: 'Sembarang', done: true }]).ok,
  'satu item sembarang ditolak');
const partial = full.map((x, i) => i === 3 ? { ...x, done: false } : x);
const partialResult = sop.validateSopChecklist(partial);
ok(!partialResult.ok && partialResult.missing.length === 1 &&
  partialResult.missing[0] === sop.SOP_CHECKLIST_ITEMS[3],
  'satu belum dicentang ditolak dan disebut namanya');
ok(sop.validateSopChecklist(JSON.stringify(full)).ok, 'JSON tersimpan lolos');
ok(!sop.savedSopChecklist('').ok, 'tersimpan kosong ditolak');
ok(!sop.savedSopChecklist('{rusak').ok, 'tersimpan rusak ditolak');
ok(sop.validateSopChecklist(full.map(x => ({ label: x.label, checked: 'on' }))).ok,
  'checked=on diterima');
ok(!sop.validateSopChecklist([...full, { label: 'Item tambahan', done: false }]).ok,
  'item tambahan belum selesai ditolak');
ok(sop.validateSopChecklist([...full, { label: 'Item tambahan', done: true }]).ok,
  'item tambahan selesai diterima');
assert.throws(() => sop.assertSopChecklistComplete(partial), /Checklist SOP wajib lengkap/); n++;
ok(sop.checklistFromWebForm({ sop_checklist: ['0','1','2','3','4','5','6','7'] })
  .every(x => x.done), 'form web semua dicentang');
ok(!sop.validateSopChecklist(
  sop.checklistFromWebForm({ sop_checklist: ['0','1','2'] })).ok,
  'form web sebagian ditolak');
ok(sop.sopChecklistTemplate().length === 8 &&
  sop.sopChecklistTemplate().every(x => !x.done), 'template SOP baku');

// Label APK harus sama persis dengan SOP baku server.
const kt = fs.readFileSync(path.join(root,
  'android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt'), 'utf8');
for (const label of sop.SOP_CHECKLIST_ITEMS) {
  ok(kt.includes(`"${label}"`), `label APK sama: ${label}`);
}
ok(kt.includes('Checklist SOP Pasang / Perbaikan'), 'judul checklist SOP di APK');
ok(kt.includes('checklist belum dicentang'), 'APK mengunci tombol selesai');

// Semua pintu penyelesaian memakai validasi SOP yang sama.
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
ok(read('services/ticketService.js').includes('assertSavedSopChecklistComplete'),
  'guard ticketService (admin)');
ok(read('services/techService.js').includes('assertSavedSopChecklistComplete'),
  'guard techService (portal/API lama)');
const api = read('routes/customerAPI.js');
ok((api.match(/validateSopChecklist\(sopInput\)/g) || []).length >= 2,
  'completeTicketCore + jalur lama memvalidasi SOP');
ok(api.includes('sopChecklistTemplate()'), 'template checklist default SOP baku');
const portal = read('routes/techPortal.js');
const updateRoute = portal.slice(portal.indexOf("router.post('/tickets/:id/update'"));
ok(updateRoute.includes('checklistFromWebForm') &&
  updateRoute.indexOf('checklistFromWebForm') < updateRoute.indexOf('createTechStockReport'),
  'portal web validasi SOP sebelum stok dipotong');
const view = read('views/tech/dashboard.ejs');
ok((view.match(/name="sop_checklist"/g) || []).length === 8,
  'modal web 8 checkbox SOP wajib');
ok(read('services/whatsappBot.mjs').includes('savedSopChecklist(r.checklist_json)'),
  'WhatsApp selesaiket memvalidasi SOP');
ok(read('services/gobesnetUpdateService.js').includes("'utils/techSopChecklist.js'") &&
  read('services/gobesnetUpdateService.js').includes("'scripts/test-checklist-sop-teknisi.js'"),
  'file permanen updater terdaftar');

console.log(`test-checklist-sop-teknisi: ${n} pemeriksaan lulus`);
