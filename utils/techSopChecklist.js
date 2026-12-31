'use strict';

// Checklist SOP baku penyelesaian tiket teknisi (perbaikan/pemasangan).
// Satu sumber kebenaran untuk APK, portal web teknisi, API, admin, dan
// WhatsApp: tiket tidak boleh selesai sebelum semua item ini dicentang.
// Label harus sama persis dengan checklistItems di TechOpsFragment.kt.
const SOP_CHECKLIST_ITEMS = [
  'Kabel dropcore & konektor diperiksa / diganti bila rusak',
  'Redaman RX dicek dan dalam batas wajar',
  'Modem/ONU online, lampu PON/LOS normal',
  'PPPoE terhubung, IP didapat',
  'WiFi SSID & password sesuai permintaan pelanggan',
  'Internet dites di HP pelanggan (browsing / speed test)',
  'Kabel dirapikan, ODP ditutup kembali',
  'Pelanggan diberi tahu hasil & cara lapor bila gangguan lagi'
];

function normalizeLabel(label) {
  // Alias label APK lama: "terhubung" = "online" untuk item modem/ONU
  // dan "kata sandi" = "password" untuk item WiFi, agar antrean
  // offline APK versi lama (v161) tidak ditolak selamanya saat sync
  // ke server baru (audit akhir v162: alias kata sandi dulu hilang).
  return String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    .replace('modem onu terhubung', 'modem onu online')
    .replace('wifi ssid kata sandi', 'wifi ssid password');
}

function isDone(value) {
  if (value === true || value === 1) return true;
  // Audit45 #11: tanda centang/ok/beres/sudah = selesai;
  // 'belum'/'tidak' tetap belum.
  // Audit46 #8: 'sudah selesai'/'tuntas'/'[x]' sama selesai;
  // tanda baca akhir tidak menggagalkan.
  return ['true', '1', 'on', 'yes', 'ya', 'done', 'selesai',
    'checked', 'ok', 'beres', 'sudah', '✓', '✔', '☑', 'x',
    'sudah selesai', 'tuntas', 'selesai dikerjakan', '[x]', '(x)']
    .includes(String(value ?? '').trim().toLowerCase()
      .replace(/[.!]+$/, '').trim());
}

function parseChecklistInput(input) {
  let list = input;
  if (typeof list === 'string') {
    const text = list.trim();
    if (!text) return [];
    try { list = JSON.parse(text); } catch (_) { return null; }
  }
  // Audit46 #8: bentuk peta {label: true/status} sama daftar.
  if (list && typeof list === 'object' && !Array.isArray(list)) {
    list = Object.entries(list).map(([label, v]) =>
      (v && typeof v === 'object') ? { label, ...v } : { label, done: v });
  }
  if (!Array.isArray(list)) return null;
  return list.map((item) => {
    if (typeof item === 'string') {
      // Audit46 #8: "[x] Label"/"✓ Label" = sudah dicentang;
      // "[ ] Label" = belum.
      const m = item.trim().match(/^\[(x|✓|✔| )\]\s*(.+)$/i) ||
        item.trim().match(/^(✓|✔|☑)\s*(.+)$/);
      if (m) return { label: m[2].trim(), done: m[1].trim() !== '', note: '' };
      return { label: item.trim(), done: false, note: '' };
    }
    if (!item || typeof item !== 'object') return { label: '', done: false, note: '' };
    return {
      label: String(item.label || item.title || item.name ||
        item.text || item.item || item.nama || '').trim(),
      // Audit45 #11: status/is_done/selesai sama done.
      done: isDone(item.done ?? item.checked ?? item.completed ??
        item.is_done ?? item.isDone ?? item.selesai ?? item.status),
      note: String(item.note || item.catatan || '').trim().slice(0, 500)
    };
  }).filter(x => x.label);
}

// Hasil: { ok, missing: [label...], checklist: daftar baku + item tambahan }.
// Item tambahan di luar SOP baku boleh ada, tetapi bila dikirim dalam
// keadaan belum selesai, penyelesaian tetap ditolak.
function extraRequiredLabels(extra) {
  const raw = Array.isArray(extra) ? extra : [];
  const seen = new Set(SOP_CHECKLIST_ITEMS.map(normalizeLabel));
  const out = [];
  for (const item of raw) {
    const label = String(typeof item === 'string' ? item
      : (item && (item.label || item.title || item.name)) || '').trim();
    if (!label || seen.has(normalizeLabel(label))) continue;
    seen.add(normalizeLabel(label)); out.push(label);
  }
  return out;
}
function validateSopChecklist(input, extraRequired = []) {
  const parsed = parseChecklistInput(input);
  if (parsed === null) {
    return { ok: false, missing: [...SOP_CHECKLIST_ITEMS, ...extraRequiredLabels(extraRequired)], checklist: [], invalid: true };
  }
  const byLabel = new Map();
  for (const item of parsed) {
    const key = normalizeLabel(item.label);
    const prev = byLabel.get(key);
    // Duplikat: yang sudah dicentang menang, tidak bisa ditimpa yang kosong.
    if (!prev || (item.done && !prev.done)) byLabel.set(key, item);
  }
  const missing = [];
  const checklist = SOP_CHECKLIST_ITEMS.map((label) => {
    const found = byLabel.get(normalizeLabel(label));
    if (!found || !found.done) missing.push(label);
    return { label, done: !!(found && found.done), note: found ? found.note : '' };
  });
  const required = [...SOP_CHECKLIST_ITEMS, ...extraRequiredLabels(extraRequired)];
  for (const label of extraRequiredLabels(extraRequired)) {
    const found = byLabel.get(normalizeLabel(label));
    if (!found || !found.done) missing.push(label);
    checklist.push({ label, done: !!(found && found.done), note: found ? found.note : '' });
  }
  for (const item of parsed) {
    if (required.some(l => normalizeLabel(l) === normalizeLabel(item.label))) continue;
    checklist.push(item);
    if (!item.done) missing.push(item.label);
  }
  return { ok: missing.length === 0, missing, checklist, invalid: false };
}

// ── Checklist per jenis tugas (APK v187) ─────────────────────
// SATU definisi (anomali teknisi 31 Des): tiket BERPELANGGAN
// (keluhan/perbaikan/pemasangan, kecuali kategori umum eksplisit
// umum/pemeliharaan/cek-jalur/stok) = checklist pelanggan 8 item
// (+ ekstra admin, termasuk RX/PPPoE/WiFi/internet HP pelanggan).
// Tiket TANPA pelanggan (termasuk kategori 'keluhan' tanpa
// customer_id) = checklist umum 5 item, TANPA item pelanggan dan
// tanpa ekstra template pelanggan. Definisi persis
// techTaskSop.isConsumerTicket agar admin web, portal teknisi,
// API/APK, dan gerbang akhir service tidak pernah berbeda.
const techTaskSop = require('./techTaskSop');
function checklistKindForTicket(ticket) {
  const kind = techTaskSop.normalizeTaskKind(ticket && ticket.category, ticket);
  const isConsumer = techTaskSop.isConsumerTicket(ticket);
  return { kind, kindLabel: techTaskSop.taskKindLabel(ticket && ticket.category, ticket),
    isConsumer,
    checklistType: isConsumer ? 'pelanggan' : 'umum' };
}
function checklistLabelsForTicket(ticket, extraRequired = []) {
  const info = checklistKindForTicket(ticket);
  return info.isConsumer
    ? [...SOP_CHECKLIST_ITEMS, ...extraRequiredLabels(extraRequired)]
    : [...techTaskSop.GENERAL_CHECKLIST_ITEMS];
}
function validateGeneralChecklist(input) {
  const labels = techTaskSop.GENERAL_CHECKLIST_ITEMS;
  const parsed = parseChecklistInput(input);
  if (parsed === null) {
    return { ok: false, missing: [...labels], checklist: [], invalid: true };
  }
  const alias = techTaskSop.GENERAL_CHECKLIST_ALIASES || {};
  const byLabel = new Map();
  for (const item of parsed) {
    const canonical = alias[normalizeLabel(item.label)] || item.label;
    const key = normalizeLabel(canonical);
    const prev = byLabel.get(key);
    if (!prev || (item.done && !prev.done)) {
      byLabel.set(key, { ...item, label: canonical });
    }
  }
  const missing = [];
  const checklist = labels.map((label) => {
    const found = byLabel.get(normalizeLabel(label));
    if (!found || !found.done) missing.push(label);
    return { label, done: !!(found && found.done), note: found ? found.note : '' };
  });
  // Item tambahan yang dikirim belum selesai tetap menghalangi,
  // sama aturan checklist pelanggan; item pelanggan lama yang
  // ikut terkirim dari APK lama diabaikan (bukan kewajiban umum).
  const consumerKeys = new Set(SOP_CHECKLIST_ITEMS.map(normalizeLabel));
  for (const item of parsed) {
    const canonical = alias[normalizeLabel(item.label)] || item.label;
    if (labels.some(l => normalizeLabel(l) === normalizeLabel(canonical))) continue;
    if (consumerKeys.has(normalizeLabel(item.label))) continue;
    checklist.push(item);
    if (!item.done) missing.push(item.label);
  }
  return { ok: missing.length === 0, missing, checklist, invalid: false };
}
function validateChecklistForTicket(input, ticket, extraRequired = []) {
  const info = checklistKindForTicket(ticket);
  const result = info.isConsumer
    ? validateSopChecklist(input, extraRequired)
    : validateGeneralChecklist(input);
  return { ...result, ...info,
    template: checklistLabelsForTicket(ticket, extraRequired)
      .map(label => ({ label, done: false })) };
}
function savedChecklistForTicket(checklistJson, ticket, extraRequired = []) {
  const info = checklistKindForTicket(ticket);
  if (!checklistJson) {
    return { ok: false, checklist: [], ...info,
      missing: checklistLabelsForTicket(ticket, extraRequired),
      template: checklistLabelsForTicket(ticket, extraRequired)
        .map(label => ({ label, done: false })) };
  }
  return validateChecklistForTicket(checklistJson, ticket, extraRequired);
}
function checklistTemplateForTicket(ticket, extraRequired = []) {
  return checklistLabelsForTicket(ticket, extraRequired)
    .map(label => ({ label, done: false }));
}
function assertChecklistForTicketComplete(input, ticket, extraRequired = []) {
  const result = validateChecklistForTicket(input, ticket, extraRequired);
  if (!result.ok) throw new Error(sopChecklistError(result.missing));
  return result.checklist;
}
function assertSavedChecklistForTicketComplete(checklistJson, ticket, extraRequired = []) {
  const result = savedChecklistForTicket(checklistJson, ticket, extraRequired);
  if (!result.ok) throw new Error(sopChecklistError(result.missing));
  return result.checklist;
}

function sopChecklistError(missing) {
  const list = (missing && missing.length ? missing : SOP_CHECKLIST_ITEMS)
    .map((label, i) => `${i + 1}. ${label}`).join('; ');
  return `Checklist SOP wajib lengkap sebelum tiket selesai. Belum dicentang: ${list}`;
}

function assertSopChecklistComplete(input, extraRequired = []) {
  const result = validateSopChecklist(input, extraRequired);
  if (!result.ok) throw new Error(sopChecklistError(result.missing));
  return result.checklist;
}

// Checklist yang tersimpan di tickets.checklist_json (JSON teks).
function savedSopChecklist(checklistJson, extraRequired = []) {
  if (!checklistJson) return { ok: false, missing: [...SOP_CHECKLIST_ITEMS, ...extraRequiredLabels(extraRequired)], checklist: [] };
  return validateSopChecklist(checklistJson, extraRequired);
}

function assertSavedSopChecklistComplete(checklistJson, extraRequired = []) {
  const result = savedSopChecklist(checklistJson, extraRequired);
  if (!result.ok) throw new Error(sopChecklistError(result.missing));
  return result.checklist;
}

// Label ekstra admin dari template tersimpan (settings
// tech_checklist_template): SATU sumber untuk APK/API, portal web,
// pengaman akhir service, dan WhatsApp. Audit 20: dulu hanya
// customerAPI yang membacanya, jalur lain menimpa/mengabaikannya.
function extraLabelsFromTemplate(raw) {
  let parsed = raw;
  if (typeof parsed === 'string') {
    if (!parsed.trim()) return [];
    try { parsed = JSON.parse(parsed); } catch (_) { return []; }
  }
  if (!Array.isArray(parsed)) return [];
  return extraRequiredLabels(parsed.slice(0, 100));
}
function configuredExtraLabels() {
  try {
    const { getSetting } = require('../config/settingsManager');
    return extraLabelsFromTemplate(getSetting('tech_checklist_template', ''));
  } catch (_) { return []; }
}

// Form web teknisi: checkbox name="sop_checklist" value="<indeks item>"
// untuk item sesuai jenis tiket (pelanggan 8 / umum 5, definisi
// checklistKindForTicket) dan name="sop_checklist_extra"
// value="<indeks ekstra>" untuk label ekstra admin (hanya tiket
// berpelanggan). Keduanya wajib; ekstra tidak pernah tertimpa
// hilang oleh kiriman form web. Tanpa tiket (pemanggil lama)
// perilaku lama checklist pelanggan dipertahankan.
function checklistFromWebForm(body, extraLabels = [], ticket = null) {
  const raw = body ? (body.sop_checklist ?? body.sopChecklist) : null;
  const values = raw === undefined || raw === null ? [] : (Array.isArray(raw) ? raw : [raw]);
  const checked = new Set(values.map(v => String(v).trim()));
  const rawExtra = body ? (body.sop_checklist_extra ?? body.sopChecklistExtra) : null;
  const extraValues = rawExtra === undefined || rawExtra === null ? []
    : (Array.isArray(rawExtra) ? rawExtra : [rawExtra]);
  const checkedExtra = new Set(extraValues.map(v => String(v).trim()));
  const info = ticket ? checklistKindForTicket(ticket) : null;
  const baseItems = info && !info.isConsumer
    ? techTaskSop.GENERAL_CHECKLIST_ITEMS : SOP_CHECKLIST_ITEMS;
  const extras = info && !info.isConsumer
    ? [] : extraRequiredLabels(extraLabels);
  return [
    ...baseItems.map((label, index) => ({
      label,
      done: checked.has(String(index)) || checked.has(label) ||
        checked.has(normalizeLabel(label))
    })),
    ...extras.map((label, index) => ({
      label,
      done: checkedExtra.has(String(index)) || checkedExtra.has(label) ||
        checkedExtra.has(normalizeLabel(label)) ||
        checked.has(label) || checked.has(normalizeLabel(label))
    }))
  ];
}

function sopChecklistTemplate() {
  return SOP_CHECKLIST_ITEMS.map(label => ({ label, done: false }));
}

module.exports = {
  SOP_CHECKLIST_ITEMS,
  normalizeLabel,
  validateSopChecklist,
  isDone, parseChecklistInput, // Audit45 #11
  assertSopChecklistComplete,
  savedSopChecklist,
  assertSavedSopChecklistComplete,
  checklistFromWebForm,
  sopChecklistTemplate,
  checklistKindForTicket, checklistLabelsForTicket,
  validateGeneralChecklist, validateChecklistForTicket,
  savedChecklistForTicket, checklistTemplateForTicket,
  assertChecklistForTicketComplete,
  assertSavedChecklistForTicketComplete,
  sopChecklistError,
  extraRequiredLabels,
  extraLabelsFromTemplate,
  configuredExtraLabels
};
