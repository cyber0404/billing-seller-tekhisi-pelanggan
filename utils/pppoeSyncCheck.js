'use strict';
/**
 * Cek sinkron PPPoE BACA-SAJA: membandingkan pelanggan Billing dengan
 * secret PPPoE MikroTik tanpa mengubah apa pun dan tanpa password.
 * Secret kosong/error tidak boleh disimpulkan "semua hilang":
 * pemanggil menandai readable=false bila MikroTik belum terbaca.
 */
function norm(v) { return String(v == null ? '' : v).trim(); }
function isDisabled(v) { return v === true || v === 1 || v === '1' || v === 'true' || v === 'yes'; }

function checkPppoeSync(customers, secrets, opts = {}) {
  const readable = opts.readable !== false;
  const routerId = opts.routerId == null || opts.routerId === '' ? null : Number(opts.routerId);
  const cust = (Array.isArray(customers) ? customers : [])
    .filter(c => norm(c.pppoe_username))
    .filter(c => routerId == null || Number(c.router_id || 0) === routerId || !c.router_id);
  const secs = (Array.isArray(secrets) ? secrets : []).filter(s => norm(s.name));
  const result = {
    readable,
    note: readable
      ? 'Cek saja, tidak mengubah MikroTik. Secret tanpa pelanggan tagihan bisa AP voucher.'
      : 'Secret PPPoE MikroTik belum terbaca, jadi belum bisa disimpulkan cocok/tidak. Coba lagi saat router terhubung.',
    counts: { customers: cust.length, secrets: secs.length, matched: 0, missing: 0, extra: 0, profileDiff: 0, disabledDiff: 0, duplicates: 0 },
    matched: [], missing: [], extra: [], profileDiff: [], disabledDiff: [], duplicates: [],
  };
  if (!readable) return result;

  const byName = new Map();
  for (const s of secs) {
    const k = norm(s.name).toLowerCase();
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(s);
  }
  const custNames = new Set();
  for (const c of cust) {
    const username = norm(c.pppoe_username);
    const k = username.toLowerCase();
    custNames.add(k);
    const found = byName.get(k) || [];
    if (found.length > 1) {
      result.duplicates.push({ name: c.name || '', username, count: found.length });
      continue;
    }
    if (!found.length) {
      result.missing.push({ name: c.name || '', username, status: c.status || '' });
      continue;
    }
    const s = found[0];
    const expectedProfile = norm(c.pppoe_profile || c.profile_name || c.package_profile || '');
    const secretProfile = norm(s.profile || '');
    const secretDisabled = isDisabled(s.disabled);
    const status = norm(c.status || 'active').toLowerCase();
    let ok = true;
    if (expectedProfile && secretProfile && expectedProfile !== secretProfile) {
      ok = false;
      result.profileDiff.push({ name: c.name || '', username, billingProfile: expectedProfile, mikrotikProfile: secretProfile });
    }
    if ((status === 'active' && secretDisabled) || ((status === 'isolated' || status === 'inactive' || status === 'suspended') && !secretDisabled)) {
      ok = false;
      result.disabledDiff.push({ name: c.name || '', username, status, mikrotikDisabled: secretDisabled });
    }
    if (ok) result.matched.push({ name: c.name || '', username, profile: secretProfile });
  }
  for (const s of secs) {
    const username = norm(s.name);
    if (!custNames.has(username.toLowerCase())) {
      result.extra.push({ username, profile: norm(s.profile || ''), disabled: isDisabled(s.disabled),
        note: 'tanpa pelanggan tagihan (bisa AP voucher)' });
    }
  }
  result.counts.matched = result.matched.length;
  result.counts.missing = result.missing.length;
  result.counts.extra = result.extra.length;
  result.counts.profileDiff = result.profileDiff.length;
  result.counts.disabledDiff = result.disabledDiff.length;
  result.counts.duplicates = result.duplicates.length;
  return result;
}
module.exports = { checkPppoeSync };
