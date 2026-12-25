'use strict';
/**
 * Audit39 #4 + Audit40 #2: SATU definisi status uang & pelanggan
 * (tagihan/order/topup/pengajuan/review/kolektor/payroll dan
 * status pelanggan). Data lama bisa berisi ' Unpaid ' / 'PENDING'
 * / ' Paid ' / 'FULFILLED' / ' Approved ' / ' Active ' /
 * 'SUSPENDED' (huruf besar/spasi); perbandingan mentah
 * status='paid' membuat permukaan satu menghitung, permukaan
 * lain tidak (order lunas tidak terpenuhi, pelanggan aktif
 * dianggap isolir, setoran kolektor tidak terhitung).
 * Semua perbandingan status uang/pelanggan WAJIB lewat definisi
 * ini:
 * SQL  LOWER(TRIM(COALESCE(<kolom>,''))) = '<status>'
 * JS   normalizeMoneyStatus(status) === '<status>'
 * Penulisan status baru tetap huruf kecil persis ('paid' dst).
 * Normalisasi HANYA huruf/spasi: status berbeda tetap berbeda
 * (suspended != isolated != inactive; paid != fulfilled),
 * pengelompokan hanya lewat daftar eksplisit di bawah.
 */
function normalizeMoneyStatus(status) {
  return String(status ?? '').trim().toLowerCase();
}
const normalizeCustomerStatus = normalizeMoneyStatus;
function isMoneyStatus(status, wanted) {
  return normalizeMoneyStatus(status) === normalizeMoneyStatus(wanted);
}
const isUnpaidStatus = (status) => isMoneyStatus(status, 'unpaid');
const isPendingStatus = (status) => isMoneyStatus(status, 'pending');
const isPaidStatus = (status) => isMoneyStatus(status, 'paid');
const isFulfillingStatus = (status) => isMoneyStatus(status, 'fulfilling');
const isFulfilledStatus = (status) => isMoneyStatus(status, 'fulfilled');
const isApprovedStatus = (status) => isMoneyStatus(status, 'approved');
const isRefundedStatus = (status) => isMoneyStatus(status, 'refunded');
/* Audit41: hutang uang (money_debts) definisi yang sama. */
const isDebtOpenStatus = (status) => isMoneyStatus(status, 'open');
const isDebtSettledStatus = (status) => isMoneyStatus(status, 'settled');
const PAID_INVOICE_STATUSES = ['paid', 'lunas'];
/* Audit45 #4: topup pelanggan/seller legacy 'lunas'/'success'
 * adalah uang masuk yang sama dengan 'paid' (sama donasi
 * Audit44 #4); kas/refund/rekonsiliasi restore memakai daftar
 * ini, bukan 'paid' saja. */
const PAID_TOPUP_STATUSES = ['paid', 'lunas', 'success'];
const isPaidTopupStatus = (status) =>
  PAID_TOPUP_STATUSES.includes(normalizeMoneyStatus(status));
const isPaidInvoiceStatus = (status) =>
  PAID_INVOICE_STATUSES.includes(normalizeMoneyStatus(status));
/* Order voucher publik yang uangnya sudah masuk/terpenuhi.
 * Audit46 #5: legacy 'lunas'/'success' = uang masuk yang sama
 * dengan 'paid' (belum tentu fulfilled); kas/refund/
 * rekonsiliasi/status info memakai daftar ini. */
const PAID_VOUCHER_ORDER_STATUSES = ['paid', 'lunas', 'success', 'fulfilling', 'fulfilled'];
/* Audit46 #4: status polling web/API dinormalkan ke kanonis
 * 'paid' agar klien lama yang hanya mengenal paid berhenti
 * polling untuk topup/donasi/voucher legacy lunas/success. */
function canonicalPaidStatus46(status) {
  const st = normalizeMoneyStatus(status);
  return ['paid', 'lunas', 'success'].includes(st) ? 'paid' : st;
}
const isPaidVoucherOrderStatus = (status) =>
  PAID_VOUCHER_ORDER_STATUSES.includes(normalizeMoneyStatus(status));
/* Status pelanggan: nilai kanonis yang ditulis aplikasi. */
/* Audit45 #3: alias status pelanggan legacy SATU definisi di
 * sini (dulu hanya peta tulis customerService; broadcast/
 * kolektor/buka/generate/prorata membaca daftar sendiri
 * sehingga 'aktif' tidak kebroadcast/tergenerate dan
 * 'deferred'/'paused'/'isolir' ditolak prorata). Nilai asing
 * tetap tidak ditebak (null). */
const CUSTOMER_STATUS_ALIASES45 = {
  active: 'active', aktif: 'active',
  suspended: 'suspended', isolir: 'suspended', terisolir: 'suspended',
  isolated: 'isolated',
  inactive: 'inactive', nonaktif: 'inactive',
  ditangguhkan: 'ditangguhkan', deferred: 'ditangguhkan',
  paused: 'ditangguhkan',
};
function normalizeCustomerStatusAlias45(raw) {
  if (typeof raw !== 'string') return null;
  return CUSTOMER_STATUS_ALIASES45[raw.trim().toLowerCase()] || null;
}
const CUSTOMER_ACTIVE_STATUSES = ['active', 'aktif'];
const CUSTOMER_SUSPENDED_STATUSES = ['suspended'];
/* Isolir: permukaan yang memang mengelompokkan suspended +
 * isolated (+ ejaan lama isolir bila permukaan itu sudah
 * memakainya) memakai daftar ini, bukan tebakan baru. */
const CUSTOMER_ISOLATED_STATUSES = ['suspended', 'isolated'];
const CUSTOMER_ISOLATED_LEGACY_STATUSES = ['suspended', 'isolated', 'isolir', 'terisolir']; // Audit44 integrasi: alias tulis #5
const CUSTOMER_INACTIVE_STATUSES = ['inactive', 'nonaktif'];
const CUSTOMER_DEFERRED_STATUSES = ['ditangguhkan', 'deferred', 'paused'];
const isCustomerActiveStatus = (status) =>
  CUSTOMER_ACTIVE_STATUSES.includes(normalizeMoneyStatus(status));
const isCustomerSuspendedStatus = (status) =>
  CUSTOMER_SUSPENDED_STATUSES.includes(normalizeMoneyStatus(status));
const isCustomerIsolatedStatus = (status) =>
  CUSTOMER_ISOLATED_STATUSES.includes(normalizeMoneyStatus(status));
const isCustomerIsolatedLegacyStatus = (status) =>
  CUSTOMER_ISOLATED_LEGACY_STATUSES.includes(normalizeMoneyStatus(status));
const isCustomerInactiveStatus = (status) =>
  CUSTOMER_INACTIVE_STATUSES.includes(normalizeMoneyStatus(status));
const isCustomerDeferredStatus = (status) =>
  CUSTOMER_DEFERRED_STATUSES.includes(normalizeMoneyStatus(status));
/* Kelompok pelanggan dashboard SATU definisi (web/APK/NOC/
 * monitoring): active=active+aktif, suspended=suspended+
 * isolated+isolir+terisolir (label Suspend/Isolir), deferred=
 * ditangguhkan+deferred+paused, inactive=inactive+nonaktif,
 * selain itu other (termasuk kosong/asing, tidak ditebak aktif).
 * Rekonsiliasi: total = active+suspended+deferred+inactive+other. */
function customerStatusGroup(status) {
  if (isCustomerActiveStatus(status)) return 'active';
  if (isCustomerIsolatedLegacyStatus(status)) return 'suspended';
  if (isCustomerDeferredStatus(status)) return 'deferred';
  if (isCustomerInactiveStatus(status)) return 'inactive';
  return 'other';
}
/* Keadaan presence monitoring dari kelompok yang sama: aktif
 * dinilai dari sesi PPPoE; suspend/isolir DAN ditangguhkan
 * sama-sama 'isolated' untuk presence (tidak memicu alert
 * offline), tetapi hitungan dashboard tetap memisahkan
 * suspended vs deferred lewat customerStatusGroup. Status
 * kosong/asing/nonaktif = unknown, bukan aktif tebakan. */
function customerPresenceState(customer, onlineUsernames) {
  const group = customerStatusGroup(customer && customer.status);
  if (group === 'suspended' || group === 'deferred') return 'isolated';
  if (group !== 'active') return 'unknown';
  const uname = String((customer && customer.pppoe_username) || '')
    .trim().toLowerCase();
  if (!uname) return 'unknown';
  const online = onlineUsernames instanceof Set ? onlineUsernames
    : new Set((Array.isArray(onlineUsernames) ? onlineUsernames : [])
      .map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
  return online.has(uname) ? 'online' : 'offline';
}

function safeColumn(column) {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(String(column || ''))
    ? column : 'status';
}
/** Potongan SQL status sama persis definisi JS di atas. */
function moneyStatusSql(column, wanted) {
  const w = normalizeMoneyStatus(wanted);
  if (!/^[a-z_]+$/.test(w)) throw new Error('Status uang tidak dikenal.');
  return `LOWER(TRIM(COALESCE(${safeColumn(column)}, ''))) = '${w}'`;
}
function moneyStatusInSql(column, wantedList) {
  const list = (wantedList || []).map((w) => normalizeMoneyStatus(w));
  if (!list.length || list.some((w) => !/^[a-z_]+$/.test(w))) {
    throw new Error('Daftar status uang tidak dikenal.');
  }
  return `LOWER(TRIM(COALESCE(${safeColumn(column)}, ''))) IN (${list.map((w) => `'${w}'`).join(', ')})`;
}
const unpaidSql = (column) => moneyStatusSql(column, 'unpaid');
const pendingSql = (column) => moneyStatusSql(column, 'pending');
const paidSql = (column) => moneyStatusSql(column, 'paid');
const fulfillingSql = (column) => moneyStatusSql(column, 'fulfilling');
const fulfilledSql = (column) => moneyStatusSql(column, 'fulfilled');
const approvedSql = (column) => moneyStatusSql(column, 'approved');
const refundedSql = (column) => moneyStatusSql(column, 'refunded');
const debtOpenSql = (column) => moneyStatusSql(column, 'open');
const debtSettledSql = (column) => moneyStatusSql(column, 'settled');
const paidInvoiceSql = (column) =>
  moneyStatusInSql(column, PAID_INVOICE_STATUSES);
const paidTopupSql = (column) =>
  moneyStatusInSql(column, PAID_TOPUP_STATUSES);
const paidVoucherOrderSql = (column) =>
  moneyStatusInSql(column, PAID_VOUCHER_ORDER_STATUSES);
const customerActiveSql = (column) =>
  moneyStatusInSql(column, CUSTOMER_ACTIVE_STATUSES);
const customerSuspendedSql = (column) =>
  moneyStatusInSql(column, CUSTOMER_SUSPENDED_STATUSES);
const customerIsolatedSql = (column) =>
  moneyStatusInSql(column, CUSTOMER_ISOLATED_STATUSES);
const customerIsolatedLegacySql = (column) =>
  moneyStatusInSql(column, CUSTOMER_ISOLATED_LEGACY_STATUSES);
const customerInactiveSql = (column) =>
  moneyStatusInSql(column, CUSTOMER_INACTIVE_STATUSES);
const customerDeferredSql = (column) =>
  moneyStatusInSql(column, CUSTOMER_DEFERRED_STATUSES);

/* Audit42: token uang legacy (type/kind/entity_type/gateway),
 * boolean string, owner_type hutang, dan billing_type memakai
 * SATU normalisasi. Huruf/spasi/alias yang jelas disamakan;
 * nilai asing tidak ditebak. */
function normalizeMoneyToken(value) {
  return String(value ?? '').trim().toLowerCase();
}
function moneyTokenSql(column, wanted) {
  const w = normalizeMoneyToken(wanted);
  if (!/^[a-z0-9_]+$/.test(w)) throw new Error('Token uang tidak dikenal.');
  return `LOWER(TRIM(COALESCE(${safeColumn(column)}, ''))) = '${w}'`;
}
function moneyTokenInSql(column, wantedList) {
  const list = (wantedList || []).map(normalizeMoneyToken);
  if (!list.length || list.some((w) => !/^[a-z0-9_]+$/.test(w))) {
    throw new Error('Daftar token uang tidak dikenal.');
  }
  return `LOWER(TRIM(COALESCE(${safeColumn(column)}, ''))) IN (${list.map((w) => `'${w}'`).join(', ')})`;
}
// Audit46 #1/#4: bentuk boolean wajar legacy/Indonesia
// (enabled/disabled, hidup/mati, nyala, iya/benar, y/t, n/f,
// non-aktif/tidak aktif) satu definisi; 'disabled' TIDAK lagi
// jatuh ke default pemanggil (briefing mati tetap mati).
const TRUE_TOKENS = new Set(['1', 'true', 'on', 'yes', 'ya', 'aktif',
  'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't']);
const FALSE_TOKENS = new Set(['0', 'false', 'off', 'no', 'tidak',
  'nonaktif', 'disabled', 'disable', 'mati', 'nggak', 'enggak',
  'n', 'f', 'non aktif', 'tidak aktif']);
/** true/false untuk nilai yang jelas; null untuk kosong/asing. */
function parseMoneyBoolean(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value !== 'string') return null;
  const token = value.trim().toLowerCase().replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');
  if (TRUE_TOKENS.has(token)) return true;
  if (FALSE_TOKENS.has(token)) return false;
  return null;
}
/* Audit45 #2: is_active/auto_approve SATU definisi JS + SQL.
 * Token benar = TRUE_TOKENS di atas; '0'/'false'/'tidak'/
 * 'nonaktif' mati (bukan truthy string), 'ya'/'aktif'/'true'
 * hidup (bukan hanya ===1 / is_active=1 SQL). Nilai asing/
 * kosong = fallback pemanggil (fail-closed default false);
 * nullAs=true hanya untuk kolom yang memang COALESCE(...,1). */
function isMoneyBooleanTrue(value, fallback = false) {
  const parsed = parseMoneyBoolean(value);
  return parsed === null ? fallback === true : parsed;
}
function moneyBooleanSql(column, { nullAs = false } = {}) {
  const col = safeColumn(column);
  const core = `LOWER(TRIM(COALESCE(${col}, ''))) IN ('1','true','on','yes','ya','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')`;
  return nullAs ? `(${col} IS NULL OR ${core})` : `(${core})`;
}
/* Audit45 #5: nominal ketat satu definisi (angka bulat aman
 * atau string digit polos; boolean/array/'1e2'/'1.0'/pecahan
 * ditolak, tidak diubah Number() jadi nominal lain). */
function strictMoneyAmount45(raw, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  let n = null;
  if (typeof raw === 'number') n = Number.isSafeInteger(raw) ? raw : null;
  else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    const v = Number(raw.trim());
    n = Number.isSafeInteger(v) ? v : null;
  }
  return n === null || n < min || n > max ? null : n;
}
// Audit43 #6: SATU definisi boolean settings untuk web/API/APK/
// middleware. Token sah = parseMoneyBoolean di atas; nilai asing
// ('mungkin', 2, [], {}) ditolak di jalur tulis, tidak diam-diam
// jadi false/default/string truthy. Pengecualian sah dipertahankan:
// donation_qris_enabled='disabled', whatsapp_ai_enabled=
// 'admin_only', multi_router_mode='active'/'disabled', dan string
// kosong form checkbox web = false.
const BOOLEAN_SETTING_FIELDS = [
  'whatsapp_enabled', 'telegram_enabled', 'telegram_group_ai_enabled',
  'telegram_welcome_enabled', 'telegram_notify_outage_enabled',
  'telegram_notify_bruteforce_enabled', 'morning_briefing_enabled',
  'hourly_report_enabled', 'tech_daily_admin_report_enabled',
  'security_auto_block_enabled', 'use_builtin_acs',
  'portal_banner_enabled', 'login_otp_enabled', 'qris_static_enabled',
  'donation_qris_enabled', 'tripay_enabled', 'midtrans_enabled',
  'xendit_enabled', 'duitku_enabled', 'auto_backup_enabled',
  'attendance_geofencing', 'whatsapp_ai_enabled', 'qris_enabled',
  'auto_isolate_enabled', 'wa_send_paused', 'multi_router_mode',
  // Audit44 #2: saklar automation/report/WA yang pembacanya
  // disamakan di atas ikut ditolak asing di jalur tulis.
  'automation_enabled', 'whatsapp_auto_billing_enabled',
  'whatsapp_billing_to_customer_enabled', 'usage_tracking_enabled',
  'ai_self_healing_enabled', 'genieacs_monitoring_enabled',
];
// Audit44 #7: ID aksi uang ketat — '1e2'/true/[1]/'1.0' tidak
// boleh berubah jadi ID entitas lain lewat Number().
function strictPositiveId44(raw) {
  if (typeof raw === 'number')
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  // Audit45 #5: boolean/array/objek tidak boleh jadi ID lewat
  // String()/Number() ([1] -> '1', true -> 1).
  if (typeof raw !== 'string') return null;
  const token = raw.trim();
  if (!/^[1-9]\d*$/.test(token)) return null;
  const n = Number(token);
  return Number.isSafeInteger(n) ? n : null;
}
function normalizeBooleanSetting(field, value) {
  const key = String(field || '');
  if (!BOOLEAN_SETTING_FIELDS.includes(key))
    return { ok: true, boolean: false, value };
  const token = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (key === 'donation_qris_enabled' && token === 'disabled')
    return { ok: true, boolean: true, value: 'disabled' };
  if (key === 'whatsapp_ai_enabled' && token === 'admin_only')
    return { ok: true, boolean: true, value: 'admin_only' };
  if (key === 'multi_router_mode') {
    if (token === '' || token === null || token === undefined)
      return { ok: true, boolean: true, value: 'disabled' };
    if (token === 'active' || token === 'disabled')
      return { ok: true, boolean: true, value: token };
    const parsedMode = parseMoneyBoolean(value);
    if (parsedMode !== null)
      return { ok: true, boolean: true, value: parsedMode ? 'active' : 'disabled' };
    return { ok: false, boolean: true, value: null };
  }
  if (typeof value === 'string' && value.trim() === '')
    return { ok: true, boolean: true, value: false };
  const parsed = parseMoneyBoolean(value);
  if (parsed === null) return { ok: false, boolean: true, value: null };
  return { ok: true, boolean: true, value: parsed };
}
function moneyBooleanInt(value, fallback = 0) {
  const parsed = parseMoneyBoolean(value);
  if (parsed !== null) return parsed ? 1 : 0;
  const fb = parseMoneyBoolean(fallback);
  return fb === null ? (fallback ? 1 : 0) : (fb ? 1 : 0);
}
function strictMoneyBooleanInt(value, label, fallback) {
  if (value === undefined || value === null ||
      (typeof value === 'string' && value.trim() === '')) {
    if (fallback !== undefined) return moneyBooleanInt(fallback, 0);
    const e = new Error(label + ' wajib 0 atau 1.');
    e.statusCode = 400; throw e;
  }
  const parsed = parseMoneyBoolean(value);
  if (parsed === null) {
    const e = new Error(label + ' wajib 0 atau 1 (true/false). Nilai tidak ditebak.');
    e.statusCode = 400; throw e;
  }
  return parsed ? 1 : 0;
}
const OWNER_TYPE_ALIASES = {
  agent: ['agent', 'agents', 'seller', 'sellers'],
  customer: ['customer', 'customers', 'pelanggan'],
};
function normalizeOwnerType(value) {
  const token = normalizeMoneyToken(value);
  for (const [canonical, aliases] of Object.entries(OWNER_TYPE_ALIASES)) {
    if (aliases.includes(token)) return canonical;
  }
  return null;
}
function ownerTypeSql(column, canonical) {
  const normalized = normalizeOwnerType(canonical);
  if (!normalized) throw new Error('Tipe pemilik hutang tidak dikenal.');
  return moneyTokenInSql(column, OWNER_TYPE_ALIASES[normalized]);
}
function normalizeBillingType(value) {
  const token = normalizeMoneyToken(value).replace(/[\s_-]+/g, '');
  if (token === 'prepaid' || token === 'prabayar') return 'prepaid';
  if (token === 'postpaid' || token === 'pascabayar') return 'postpaid';
  return null;
}
function isPrepaidBillingType(value) {
  return normalizeBillingType(value) === 'prepaid';
}
function billingTypeSql(column, wanted) {
  const normalized = normalizeBillingType(wanted);
  if (!normalized) throw new Error('Tipe billing tidak dikenal.');
  const aliases = normalized === 'prepaid'
    ? ['prepaid', 'prabayar', 'pre-paid', 'pre_paid', 'pra bayar']
    : ['postpaid', 'pascabayar', 'post-paid', 'post_paid', 'pasca bayar'];
  return `LOWER(TRIM(COALESCE(${safeColumn(column)}, ''))) IN (${aliases.map((w) => `'${w}'`).join(', ')})`;
}

module.exports = {
  normalizeMoneyStatus, normalizeCustomerStatus, isMoneyStatus,
  isUnpaidStatus, isPendingStatus, isPaidStatus,
  isFulfillingStatus, isFulfilledStatus, isApprovedStatus,
  isRefundedStatus, isDebtOpenStatus, isDebtSettledStatus,
  PAID_INVOICE_STATUSES, isPaidInvoiceStatus,
  PAID_TOPUP_STATUSES, isPaidTopupStatus,
  CUSTOMER_STATUS_ALIASES45, normalizeCustomerStatusAlias45,
  PAID_VOUCHER_ORDER_STATUSES, isPaidVoucherOrderStatus, canonicalPaidStatus46,
  CUSTOMER_ACTIVE_STATUSES, CUSTOMER_SUSPENDED_STATUSES,
  CUSTOMER_ISOLATED_STATUSES, CUSTOMER_ISOLATED_LEGACY_STATUSES,
  CUSTOMER_INACTIVE_STATUSES, CUSTOMER_DEFERRED_STATUSES,
  isCustomerActiveStatus, isCustomerSuspendedStatus,
  isCustomerIsolatedStatus, isCustomerIsolatedLegacyStatus,
  isCustomerInactiveStatus, isCustomerDeferredStatus,
  customerStatusGroup, customerPresenceState,
  moneyStatusSql, moneyStatusInSql, unpaidSql, pendingSql,
  paidSql, fulfillingSql, fulfilledSql, approvedSql, refundedSql,
  debtOpenSql, debtSettledSql,
  paidInvoiceSql, paidTopupSql, paidVoucherOrderSql,
  customerActiveSql, customerSuspendedSql, customerIsolatedSql,
  customerIsolatedLegacySql, customerInactiveSql, customerDeferredSql,
  normalizeMoneyToken, moneyTokenSql, moneyTokenInSql,
  parseMoneyBoolean, moneyBooleanInt, strictMoneyBooleanInt,
  isMoneyBooleanTrue, moneyBooleanSql, strictMoneyAmount45,
  BOOLEAN_SETTING_FIELDS, normalizeBooleanSetting, strictPositiveId44,
  OWNER_TYPE_ALIASES, normalizeOwnerType, ownerTypeSql,
  normalizeBillingType, isPrepaidBillingType, billingTypeSql,
};
