'use strict';
/**
 * Penjaga router voucher (keputusan Imam 22 Des 2026, koreksi):
 * - Voucher TIDAK dikunci satu router: bisa dipilih dan diarahkan
 *   ke MikroTik Voucher mana pun (antisipasi tambah MikroTik
 *   Voucher baru).
 * - Default aman = MikroTik Voucher utama bila pemanggil tidak
 *   memilih / memilih "Semua Router".
 * - MikroTik PPPoE tidak boleh terpilih tanpa peringatan dan
 *   konfirmasi jelas (confirmPppoeRouter). Tanpa konfirmasi itu
 *   server menolak, bukan diam-diam membuat voucher di PPPoE.
 * - Router yang perannya belum teridentifikasi juga butuh
 *   konfirmasi yang sama, agar router baru tidak salah tebak.
 */

function routerRoleKeyword(router) {
  const text = `${String((router && router.name) || '')} ${String((router && router.description) || '')}`.toLowerCase();
  const isVoucher = /voucher|hotspot/.test(text);
  const isPppoe = /pppoe|rumahan|pelanggan/.test(text);
  if (isVoucher && !isPppoe) return 'voucher';
  if (isPppoe && !isVoucher) return 'pppoe';
  if (isVoucher && isPppoe) return 'dual';
  return null;
}

function isActiveRouter(r) {
  return r && (r.is_active === undefined || r.is_active === null
    || r.is_active === 1 || r.is_active === true
    || String(r.is_active) === '1' || String(r.is_active).toLowerCase() === 'true');
}

function idList(...vals) {
  const out = [];
  for (const v of vals) {
    if (Array.isArray(v)) out.push(...v);
    else if (v !== undefined && v !== null && String(v).trim() !== '') {
      out.push(...String(v).split(','));
    }
  }
  return [...new Set(out.map((x) => String(x).trim()).filter(Boolean))];
}

/**
 * Klasifikasi semua router: daftar MikroTik Voucher, daftar
 * MikroTik PPPoE, dan bawaan aman (Voucher utama).
 * usage: { voucherRouterIds:Set, pppoeRouterIds:Set }
 */
function classifyVoucherRouters(routers, settings, usage) {
  const list = (Array.isArray(routers) ? routers : [])
    .filter((r) => r && r.id !== undefined && r.id !== null);
  const active = list.filter(isActiveRouter);
  const pool = active.length ? active : list;
  const s = settings || {};
  const explicitVoucherIds = idList(
    s.noc_voucher_router_ids, s.voucher_router_ids,
    s.noc_voucher_router_id, s.voucher_router_id, s.mikrotik_voucher_router_id);
  const explicitPppoeIds = idList(
    s.noc_pppoe_router_ids, s.pppoe_router_ids,
    s.noc_pppoe_router_id, s.pppoe_router_id);
  const voucherUsage = (usage && usage.voucherRouterIds) || new Set();
  const pppoeUsage = (usage && usage.pppoeRouterIds) || new Set();

  const voucherRouters = [];
  const pppoeRouters = [];
  const unknownRouters = [];
  for (const r of pool) {
    const id = String(r.id);
    const keyword = routerRoleKeyword(r);
    let role = null;
    if (explicitVoucherIds.includes(id) && !explicitPppoeIds.includes(id)) role = 'voucher';
    else if (explicitPppoeIds.includes(id) && !explicitVoucherIds.includes(id)) role = 'pppoe';
    else if (explicitVoucherIds.includes(id) && explicitPppoeIds.includes(id)) role = 'dual';
    else if (keyword) role = keyword;
    else if (voucherUsage.has(id) && !pppoeUsage.has(id)) role = 'voucher';
    else if (pppoeUsage.has(id) && !voucherUsage.has(id)) role = 'pppoe';
    // Bukti pemakaian bertabrakan tanpa nama/eksplisit: belum dikenal,
    // wajib konfirmasi, jangan ditebak. Batch lama yang terlanjur di
    // router PPPoE tidak menandai PPPoE sebagai Voucher.
    const shaped = { id: r.id, name: r.name || null, role };
    if (role === 'voucher' || role === 'dual') voucherRouters.push(shaped);
    if (role === 'pppoe' || role === 'dual') pppoeRouters.push(shaped);
    if (!role) unknownRouters.push(shaped);
  }

  // Dua router, satu jelas PPPoE, satu belum dikenal: yang lain itu
  // MikroTik Voucher (pola instalasi Imam), bukan tebakan bebas.
  if (!voucherRouters.length && pool.length === 2 && pppoeRouters.length === 1
      && unknownRouters.length === 1) {
    const other = unknownRouters.pop();
    other.role = 'voucher';
    voucherRouters.push(other);
  }

  // Bawaan aman: Voucher eksplisit pertama, lalu Voucher pertama.
  const defaultVoucher = explicitVoucherIds
    .map((id) => voucherRouters.find((r) => String(r.id) === id))
    .find(Boolean) || voucherRouters[0] || null;
  return { voucherRouters, pppoeRouters, unknownRouters, defaultVoucher, pool };
}

/** Kompatibilitas label lama: Voucher utama + PPPoE utama. */
function resolveVoucherPppoeRouters(routers, settings, usage) {
  const c = classifyVoucherRouters(routers, settings, usage);
  return {
    voucher: c.defaultVoucher,
    pppoe: c.pppoeRouters[0] || null,
    voucherRouters: c.voucherRouters,
    pppoeRouters: c.pppoeRouters,
    unknownRouters: c.unknownRouters,
    pool: c.pool
  };
}

function guardError(message, code) {
  const e = new Error(message);
  e.code = code || 'VOUCHER_ROUTER_GUARD';
  return e;
}

function confirmError(router, kind) {
  const label = kind === 'pppoe'
    ? `MikroTik PPPoE${router && router.name ? ` (${router.name})` : ''}`
    : `router yang belum teridentifikasi sebagai MikroTik Voucher${router && router.name ? ` (${router.name})` : ''}`;
  return guardError(
    `PERINGATAN: tujuan terpilih adalah ${label}, bukan MikroTik Voucher. `
    + 'Voucher yang dibuat di sana tidak akan bisa dipakai di jaringan voucher. '
    + 'Pilih MikroTik Voucher, atau konfirmasi dengan sadar bila memang disengaja.',
    'VOUCHER_ROUTER_CONFIRM_REQUIRED');
}

/**
 * Router tujuan pembuatan/stok voucher.
 * opts.confirmPppoeRouter: konfirmasi jelas sesudah peringatan.
 */
function resolveVoucherRouterId(requestedId, context, opts) {
  const confirm = !!(opts && (opts.confirmPppoeRouter || opts.confirmNonVoucherRouter));
  const c = classifyVoucherRouters(
    context && context.routers, context && context.settings,
    context && context.usage);
  const raw = String(requestedId ?? '').trim();
  const hasRequest = raw !== '' && raw !== 'all' && raw !== 'null'
    && raw !== 'undefined' && raw !== '0';

  if (!hasRequest) {
    if (c.defaultVoucher) return c.defaultVoucher.id;
    if (c.pool.length === 1) return c.pool[0].id;
    throw guardError('MikroTik Voucher belum teridentifikasi. Pilih router tujuan voucher dulu agar tidak masuk ke MikroTik PPPoE.');
  }
  if (raw === 'settings_json' || raw === 'settings') {
    // settings.json adalah MikroTik PPPoE Imam.
    if (confirm) return requestedId;
    throw confirmError({ name: 'settings.json' }, 'pppoe');
  }
  const voucher = c.voucherRouters.find((r) => String(r.id) === raw);
  if (voucher) return voucher.id; // MikroTik Voucher mana pun boleh
  const pppoe = c.pppoeRouters.find((r) => String(r.id) === raw);
  if (pppoe) {
    if (confirm) return pppoe.id;
    throw confirmError(pppoe, 'pppoe');
  }
  const unknown = c.unknownRouters.find((r) => String(r.id) === raw);
  if (unknown) {
    if (confirm || c.pool.length === 1) return unknown.id;
    throw confirmError(unknown, 'unknown');
  }
  throw guardError('Router tujuan voucher tidak ditemukan. Pembuatan voucher dihentikan agar tidak salah router.');
}

module.exports = {
  routerRoleKeyword,
  classifyVoucherRouters,
  resolveVoucherPppoeRouters,
  resolveVoucherRouterId
};
