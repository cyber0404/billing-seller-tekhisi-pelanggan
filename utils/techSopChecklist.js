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
  return String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function isDone(value) {
  if (value === true || value === 1) return true;
  return ['true', '1', 'on', 'yes', 'ya', 'done', 'selesai'].includes(
    String(value ?? '').trim().toLowerCase());
}

function parseChecklistInput(input) {
  let list = input;
  if (typeof list === 'string') {
    const text = list.trim();
    if (!text) return [];
    try { list = JSON.parse(text); } catch (_) { return null; }
  }
  if (!Array.isArray(list)) return null;
  return list.map((item) => {
    if (typeof item === 'string') return { label: item.trim(), done: false, note: '' };
    if (!item || typeof item !== 'object') return { label: '', done: false, note: '' };
    return {
      label: String(item.label || item.title || item.name || '').trim(),
      done: isDone(item.done ?? item.checked ?? item.completed),
      note: String(item.note || '').trim().slice(0, 500)
    };
  }).filter(x => x.label);
}

// Hasil: { ok, missing: [label...], checklist: daftar baku + item tambahan }.
// Item tambahan di luar SOP baku boleh ada, tetapi bila dikirim dalam
// keadaan belum selesai, penyelesaian tetap ditolak.
function validateSopChecklist(input) {
  const parsed = parseChecklistInput(input);
  if (parsed === null) {
    return { ok: false, missing: [...SOP_CHECKLIST_ITEMS], checklist: [], invalid: true };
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
  for (const item of parsed) {
    if (SOP_CHECKLIST_ITEMS.some(l => normalizeLabel(l) === normalizeLabel(item.label))) continue;
    checklist.push(item);
    if (!item.done) missing.push(item.label);
  }
  return { ok: missing.length === 0, missing, checklist, invalid: false };
}

function sopChecklistError(missing) {
  const list = (missing && missing.length ? missing : SOP_CHECKLIST_ITEMS)
    .map((label, i) => `${i + 1}. ${label}`).join('; ');
  return `Checklist SOP wajib lengkap sebelum tiket selesai. Belum dicentang: ${list}`;
}

function assertSopChecklistComplete(input) {
  const result = validateSopChecklist(input);
  if (!result.ok) throw new Error(sopChecklistError(result.missing));
  return result.checklist;
}

// Checklist yang tersimpan di tickets.checklist_json (JSON teks).
function savedSopChecklist(checklistJson) {
  if (!checklistJson) return { ok: false, missing: [...SOP_CHECKLIST_ITEMS], checklist: [] };
  return validateSopChecklist(checklistJson);
}

function assertSavedSopChecklistComplete(checklistJson) {
  const result = savedSopChecklist(checklistJson);
  if (!result.ok) throw new Error(sopChecklistError(result.missing));
  return result.checklist;
}

// Form web teknisi: checkbox name="sop_checklist" value="<indeks item>".
function checklistFromWebForm(body) {
  const raw = body ? (body.sop_checklist ?? body.sopChecklist) : null;
  const values = raw === undefined || raw === null ? [] : (Array.isArray(raw) ? raw : [raw]);
  const checked = new Set(values.map(v => String(v).trim()));
  return SOP_CHECKLIST_ITEMS.map((label, index) => ({
    label,
    done: checked.has(String(index)) || checked.has(label) ||
      checked.has(normalizeLabel(label))
  }));
}

function sopChecklistTemplate() {
  return SOP_CHECKLIST_ITEMS.map(label => ({ label, done: false }));
}

module.exports = {
  SOP_CHECKLIST_ITEMS,
  normalizeLabel,
  validateSopChecklist,
  assertSopChecklistComplete,
  savedSopChecklist,
  assertSavedSopChecklistComplete,
  checklistFromWebForm,
  sopChecklistTemplate,
  sopChecklistError
};
