const fs = require('fs');
const path = require('path');
const { getSetting, getSettings, saveSettings } = require('../config/settingsManager');
const { getAppSetting, saveAppSetting } = require('../config/database');
const { PREMIUM_MENU_KEYS, DONATION_MINIMUM_IDR } = require('../config/sidebarPremium');
const {
  ACTIVATION_PLAN,
  formatInstallId,
  generateInstallId,
  normalizeInstallId,
  verifyActivationCode,
  activationCodeHash
} = require('../config/premiumActivation');

const PREMIUM_MENU_KEY_SET = new Set(PREMIUM_MENU_KEYS);
const INSTALL_PROFILE_KEY = 'sidebar_install_profile_v1';
// Aktivasi premium lifetime Rp250.000, verifikasi manual, kode sekali
// pakai khusus 1 device. Kunci privat pembuat kode hanya milik Imam
// (APK generator privat, di luar repo); aplikasi memeriksa tanda tangan
// kode dengan kunci publik di config/premiumActivation.js. Tidak ada
// password bersama/global yang bisa dipakai ulang di device lain.
const FEATURE_CONTACT_PHONE = '082316968658'; // kontak/donasi Gobes Net (WA & DANA)
const INSTALL_ID_KEY = 'premium_install_id_v1';
const ACTIVATION_KEY = 'premium_activation_v1';

function getFeatureContactPhone() {
  // Seragam di semua instalasi/halaman: verifikasi donasi selalu ke WA Imam.
  // Sengaja TIDAK membaca feature_contact_phone/company_phone, karena di
  // instalasi umum company_phone adalah nomor perusahaan penginstal lain.
  return FEATURE_CONTACT_PHONE;
}

const SETTINGS_KEY = 'sidebar_menu_states';
const STATE_VISIBLE = 'visible';
const STATE_HIDDEN = 'hidden';
const STATE_LOCKED = 'locked';
const VALID_STATES = new Set([STATE_VISIBLE, STATE_HIDDEN, STATE_LOCKED]);

const MENU_DEFINITIONS = [
  { key: 'dashboard', section: 'utama', href: '/admin', icon: 'bi bi-speedometer2', labelKey: 'admin.nav.dashboard', labelDefault: 'Dasbor', roles: ['admin', 'cashier'], bottomNav: true, activePages: ['dashboard'] },
  { key: 'customers', section: 'utama', href: '/admin/customers', icon: 'bi bi-people', labelKey: 'admin.nav.customers', labelDefault: 'Pelanggan', roles: ['admin', 'cashier'], bottomNav: true, activePages: ['customers'] },
  { key: 'billing', section: 'utama', href: '/admin/billing', icon: 'bi bi-receipt', labelKey: 'admin.nav.invoices', labelDefault: 'Tagihan', roles: ['admin', 'cashier'], bottomNav: true, activePages: ['billing'] },
  { key: 'vouchers', section: 'utama', href: '/admin/vouchers', icon: 'bi bi-ticket-perforated', labelKey: 'admin.nav.vouchers', labelDefault: 'Voucher Hotspot', roles: ['admin', 'cashier'], activePages: ['vouchers'] },
  { key: 'voucher_orders', section: 'utama', href: '/admin/vouchers/orders', icon: 'bi bi-receipt-cutoff', labelKey: 'admin.nav.voucher_orders', labelDefault: 'Transaksi Voucher Online', roles: ['admin', 'cashier'], activePages: ['voucher_orders'] },
  { key: 'tickets', section: 'utama', href: '/admin/tickets', icon: 'bi bi-headset', labelKey: 'admin.nav.customer_tickets', labelDefault: 'Keluhan Pelanggan', roles: ['admin', 'cashier'], activePages: ['tickets'] },
  { key: 'tech_tasks', section: 'utama', href: '/admin/tech-tasks', icon: 'bi bi-tools', labelKey: 'admin.nav.tech_tasks', labelDefault: 'Tugas Teknisi', roles: ['admin'], activePages: ['tech_tasks'] },
  { key: 'whatsapp', section: 'utama', href: '/admin/whatsapp', icon: 'bi bi-whatsapp', labelKey: 'admin.nav.whatsapp', labelDefault: 'WhatsApp', roles: ['admin'], activePages: ['whatsapp'] },
  { key: 'broadcast', section: 'utama', href: '/admin/whatsapp/broadcast', icon: 'bi bi-megaphone', labelKey: 'admin.broadcast.title', labelDefault: 'Kirim Massal WhatsApp', roles: ['admin'], activePages: ['broadcast'] },
  { key: 'whatsapp_live_chat', section: 'utama', href: '/admin/whatsapp/live-chat', icon: 'bi bi-chat-dots-fill', labelKey: 'admin.nav.whatsapp_live_chat', labelDefault: 'Chat Langsung WA', roles: ['admin'], activePages: ['whatsapp_live_chat'] },
  { key: 'voice_assistant', section: 'utama', href: '/admin/voice-assistant', icon: 'bi bi-mic-fill', labelKey: 'admin.nav.voice_assistant', labelDefault: 'Suara AI (Panggilan)', roles: ['admin'], activePages: ['voice_assistant'] },
  { key: 'reports', section: 'administrasi', href: '/admin/reports', icon: 'bi bi-bar-chart-line', labelKey: 'admin.nav.finance_report', labelDefault: 'Laporan Keuangan', roles: ['admin'], activePages: ['reports'] },
  { key: 'money_review', section: 'administrasi', href: '/admin/money-review', icon: 'bi bi-shield-check', labelKey: 'admin.nav.money_review', labelDefault: 'Review Pembayaran', roles: ['admin'], activePages: ['money_review'] },
  { key: 'cash_in', section: 'administrasi', href: '/admin/finance/cash-in', icon: 'bi bi-cash-stack', labelKey: 'admin.nav.cash_in', labelDefault: 'Kas Masuk Lain-lain', roles: ['admin'], activePages: ['cash_in'] },
  { key: 'expenses', section: 'administrasi', href: '/admin/finance/expenses', icon: 'bi bi-wallet2', labelKey: 'admin.nav.expenses', labelDefault: 'Pengeluaran', roles: ['admin'], activePages: ['expenses'] },
  { key: 'expense_categories', section: 'administrasi', href: '/admin/finance/expense-categories', icon: 'bi bi-tags', labelKey: 'admin.nav.expense_categories', labelDefault: 'Kategori Pengeluaran', roles: ['admin'], activePages: ['expense_categories'] },
  { key: 'cashiers_reports', section: 'administrasi', href: '/admin/cashiers/reports', icon: 'bi bi-journal-text', labelKey: 'admin.nav.cashiers_reports', labelDefault: 'Laporan Kasir', roles: ['admin', 'cashier'], activePages: ['cashiers_reports'] },
  { key: 'agents', section: 'administrasi', href: '/admin/agents', icon: 'bi bi-person-badge', labelKey: 'admin.nav.agents', labelDefault: 'Seller Voucher', roles: ['admin'], activePages: ['agents'] },
  { key: 'agents_reports', section: 'administrasi', href: '/admin/agents/reports', icon: 'bi bi-graph-up-arrow', labelKey: 'admin.nav.agent_reports', labelDefault: 'Laporan Omzet Voucher', roles: ['admin'], activePages: ['agents_reports'] },
  { key: 'packages', section: 'administrasi', href: '/admin/packages', icon: 'bi bi-box-seam', labelKey: 'admin.nav.internet_packages', labelDefault: 'Paket Internet', roles: ['admin'], activePages: ['packages'] },
  { key: 'voucher_packages', section: 'administrasi', href: '/admin/vouchers/packages', icon: 'bi bi-ticket-detailed', labelKey: 'admin.nav.voucher_packages', labelDefault: 'Paket Voucher', roles: ['admin'], activePages: ['voucher_packages'] },
  { key: 'inventory', section: 'administrasi', href: '/admin/inventory', icon: 'bi bi-boxes', labelKey: 'admin.nav.inventory', labelDefault: 'Inventaris (Stok)', roles: ['admin'], activePages: ['inventory'] },
  { key: 'technicians', section: 'administrasi', href: '/admin/technicians', icon: 'bi bi-person-gear', labelKey: 'admin.nav.technicians', labelDefault: 'Teknisi', roles: ['admin'], activePages: ['technicians'] },
  { key: 'cashiers', section: 'administrasi', href: '/admin/cashiers', icon: 'bi bi-person-vcard', labelKey: 'admin.nav.cashiers', labelDefault: 'Kasir', roles: ['admin'], activePages: ['cashiers'] },
  { key: 'collectors', section: 'administrasi', href: '/admin/collectors', icon: 'bi bi-person-lines-fill', labelKey: 'admin.nav.collectors', labelDefault: 'Kolektor', roles: ['admin'], activePages: ['collectors'] },
  { key: 'collector_payments', section: 'administrasi', href: '/admin/collector-payments', icon: 'bi bi-check2-square', labelKey: 'admin.nav.collector_payments', labelDefault: 'Persetujuan Kolektor', roles: ['admin'], activePages: ['collector_payments'] },
  { key: 'areas', section: 'administrasi', href: '/admin/areas', icon: 'bi bi-geo-alt', labelKey: 'admin.nav.areas', labelDefault: 'Area', roles: ['admin'], activePages: ['areas'] },
  { key: 'whatsapp_templates', section: 'administrasi', href: '/admin/whatsapp/templates', icon: 'bi bi-file-text', labelKey: 'admin.nav.whatsapp_templates', labelDefault: 'Templat WhatsApp', roles: ['admin'], activePages: ['whatsapp_templates'] },
  { key: 'ticket_chats', section: 'administrasi', href: '/admin/ticket-chats', icon: 'bi bi-chat-left-dots-fill', labelKey: 'admin.nav.ticket_chats', labelDefault: 'Chat Teknisi–Pelanggan', roles: ['admin'], activePages: ['ticket_chats'] },
  { key: 'attendance', section: 'administrasi', href: '/admin/attendance', icon: 'bi bi-calendar-check', labelKey: 'admin.nav.attendance', labelDefault: 'Absensi Karyawan', roles: ['admin'], activePages: ['attendance'] },
  { key: 'cashier_attendance', section: 'administrasi', href: '/admin/cashiers/attendance', icon: 'bi bi-clock-history', labelKey: 'admin.nav.cashier_attendance', labelDefault: 'Absensi Saya', roles: ['cashier'], activePages: ['cashier_attendance'] },
  { key: 'payroll', section: 'administrasi', href: '/admin/payroll', icon: 'bi bi-cash-coin', labelKey: 'admin.nav.payroll', labelDefault: 'Gaji Karyawan', roles: ['admin'], activePages: ['payroll'] },
  { key: 'onu_stickers', section: 'administrasi', href: '/admin/onu-stickers', icon: 'bi bi-qr-code', labelKey: 'admin.nav.onu_stickers', labelDefault: 'Stiker Modem ONU', roles: ['admin'], activePages: ['onu_stickers'] },
  { key: 'promo_slides', section: 'administrasi', href: '/admin/promo-slides', icon: 'bi bi-image', labelKey: 'admin.nav.promo_slides', labelDefault: 'Gambar Promo', roles: ['admin'], activePages: ['promo_slides'] },
  { key: 'settings', section: 'administrasi', href: '/admin/settings', icon: 'bi bi-gear', labelKey: 'admin.nav.settings', labelDefault: 'Pengaturan', roles: ['admin'], activePages: ['settings'] },
  { key: 'update', section: 'administrasi', href: '/admin/update', icon: 'bi bi-cloud-arrow-down', labelKey: 'admin.nav.update', labelDefault: 'Perbarui GobesNet', roles: ['admin'], activePages: ['update'] },
  { key: 'ewallet_logs', section: 'administrasi', href: '/admin/ewallet-logs', icon: 'bi bi-journal-check', labelKey: 'admin.settings.ewallet_logs.title', labelDefault: 'Log Notifikasi E-Wallet', roles: ['admin'], activePages: ['ewallet_logs'] },
  { key: 'backup', section: 'administrasi', href: '/admin/backup', icon: 'bi bi-hdd-stack', labelKey: 'admin.nav.backup', labelDefault: 'Cadangan & Pemulihan', roles: ['admin'], activePages: ['backup'] },
  { key: 'mikrotik', section: 'monitoring', href: '/admin/mikrotik', icon: 'bi bi-router', labelKey: 'admin.nav.mikrotik', labelDefault: 'MikroTik', roles: ['admin'], bottomNav: true, activePages: ['mikrotik'] },
  { key: 'routers', section: 'monitoring', href: '/admin/routers', icon: 'bi bi-hdd-rack', labelKey: 'admin.nav.routers', labelDefault: 'Router MikroTik', roles: ['admin'], activePages: ['routers'] },
  { key: 'map', section: 'monitoring', href: '/admin/map', icon: 'bi bi-map', labelKey: 'admin.nav.network_map', labelDefault: 'Peta PPPoE', roles: ['admin'], activePages: ['map'] },
  { key: 'ap_voucher', section: 'monitoring', href: '/admin/ap-voucher', icon: 'bi bi-wifi', labelKey: 'admin.nav.voucher_map', labelDefault: 'Peta Voucher', roles: ['admin'], activePages: ['ap_voucher'] },
  { key: 'acs_pro', section: 'monitoring', href: '/admin/acs', icon: 'bi bi-hdd-network', labelKey: 'admin.nav.acs_pro', labelDefault: 'ACS Modem', roles: ['admin'], activePages: ['acs_pro'] },
  { key: 'onu_provision', section: 'monitoring', href: '/admin/onu-provision', icon: 'bi bi-plug', labelKey: 'admin.nav.onu_provision', labelDefault: 'Aktivasi Modem ONU', roles: ['admin'], activePages: ['onu_provision'] },
  { key: 'olts', section: 'monitoring', href: '/admin/olts', icon: 'bi bi-hdd-fill', labelKey: 'admin.nav.olt_management', labelDefault: 'OLT', roles: ['admin'], activePages: ['olts'] },
  { key: 'noc_wallboard', section: 'monitoring', href: '/noc', icon: 'bi bi-display', labelKey: 'admin.nav.noc_wallboard', labelDefault: 'Layar NOC', roles: ['admin'], target: '_blank', activePages: ['noc_wallboard'] },
  { key: 'monitoring', section: 'monitoring', href: '/admin/monitoring', icon: 'bi bi-activity', labelKey: 'admin.nav.monitoring', labelDefault: 'Pemantauan Sistem', roles: ['admin'], activePages: ['monitoring'] },
  { key: 'audit_logs', section: 'monitoring', href: '/admin/audit-logs', icon: 'bi bi-shield-lock', labelKey: 'admin.nav.audit_logs', labelDefault: 'Log Aktivitas', roles: ['admin'], activePages: ['audit_logs'] },
  { key: 'radius_server', section: 'monitoring', href: '/admin/radius-settings', icon: 'bi bi-key', labelKey: 'admin.nav.radius_server', labelDefault: 'Server RADIUS (belum digunakan)', roles: ['admin'], activePages: ['radius_settings'] }
];

const DEFAULT_MENU_STATES = {
  dashboard: STATE_VISIBLE,
  mikrotik: STATE_VISIBLE,
  noc_wallboard: STATE_LOCKED,
  radius_server: STATE_LOCKED,
  map: STATE_LOCKED,
  acs_pro: STATE_LOCKED,
  onu_provision: STATE_LOCKED,
  olts: STATE_LOCKED,
  whatsapp: STATE_VISIBLE,
  broadcast: STATE_LOCKED,
  whatsapp_live_chat: STATE_LOCKED,
  whatsapp_templates: STATE_VISIBLE,
  routers: STATE_VISIBLE,
  voice_assistant: STATE_LOCKED,
  promo_slides: STATE_LOCKED,
  customers: STATE_VISIBLE,
  onu_stickers: STATE_VISIBLE,
  packages: STATE_VISIBLE,
  voucher_packages: STATE_VISIBLE,
  ap_voucher: STATE_VISIBLE,
  vouchers: STATE_VISIBLE,
  voucher_orders: STATE_VISIBLE,
  billing: STATE_VISIBLE,
  reports: STATE_VISIBLE,
  money_review: STATE_VISIBLE,
  cashiers_reports: STATE_VISIBLE,
  collector_payments: STATE_VISIBLE,
  tickets: STATE_VISIBLE,
  tech_tasks: STATE_VISIBLE,
  ticket_chats: STATE_VISIBLE,
  inventory: STATE_VISIBLE,
  attendance: STATE_VISIBLE,
  payroll: STATE_LOCKED,
  cash_in: STATE_VISIBLE,
  expenses: STATE_VISIBLE,
  expense_categories: STATE_VISIBLE,
  cashier_attendance: STATE_VISIBLE,
  technicians: STATE_VISIBLE,
  cashiers: STATE_VISIBLE,
  collectors: STATE_VISIBLE,
  areas: STATE_VISIBLE,
  agents: STATE_VISIBLE,
  agents_reports: STATE_VISIBLE,
  update: STATE_VISIBLE,
  settings: STATE_VISIBLE,
  ewallet_logs: STATE_VISIBLE,
  backup: STATE_LOCKED,
  monitoring: STATE_LOCKED,
  audit_logs: STATE_VISIBLE
};

// Tiga seksi saja (Imam: gaya simpel maps keseluruhan web).
// Pengelompokan ulang TIDAK menghapus href/peran/premium menu apa pun.
const SECTION_DEFINITIONS = [
  { key: 'utama', labelKey: 'admin.section.utama', labelDefault: 'UTAMA' },
  { key: 'administrasi', labelKey: 'admin.section.administrasi', labelDefault: 'ADMINISTRASI' },
  { key: 'monitoring', labelKey: 'admin.section.monitoring', labelDefault: 'MONITORING' }
];

function normalizeState(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return VALID_STATES.has(normalized) ? normalized : STATE_VISIBLE;
}

function getInstallProfile() {
  const marker = getAppSetting(INSTALL_PROFILE_KEY, null);
  return marker && (marker.profile === 'new' || marker.profile === 'existing')
    ? marker.profile
    : null;
}

function isPremiumMenu(menuKey) {
  return PREMIUM_MENU_KEY_SET.has(menuKey);
}

// ID instalasi unik per device/server, dibuat sekali lalu tetap.
// Donatur mengirim ID ini + bukti donasi lewat WhatsApp; kode aktivasi
// yang dibuat Imam hanya cocok untuk ID ini.
function getOrCreateInstallId() {
  let stored = getAppSetting(INSTALL_ID_KEY, '');
  let id = normalizeInstallId(stored && typeof stored === 'object' ? stored.id : stored);
  if (!id) {
    id = generateInstallId();
    saveAppSetting(INSTALL_ID_KEY, { id, createdAt: new Date().toISOString() });
  }
  return id;
}

function getPremiumActivation() {
  const raw = getAppSetting(ACTIVATION_KEY, null);
  if (!raw || typeof raw !== 'object') return null;
  const installId = getOrCreateInstallId();
  if (normalizeInstallId(raw.installId) !== installId) return null;
  if (raw.plan !== ACTIVATION_PLAN || !raw.codeHash || !raw.serial) return null;
  return raw;
}

function isPremiumActivated() {
  return Boolean(getPremiumActivation());
}

// Bawaan efektif: instalasi lama yang belum punya status tersimpan tetap
// tampil seperti sebelum fitur kunci premium ada; instalasi baru (atau
// profil tak dikenal) menu premium terkunci.
function defaultStateFor(menuKey, profile) {
  if (isPremiumMenu(menuKey)) {
    return profile === 'existing' ? STATE_VISIBLE : STATE_LOCKED;
  }
  return DEFAULT_MENU_STATES[menuKey] || STATE_VISIBLE;
}

function getStoredMenuStates() {
  const profile = getInstallProfile();
  // Coba ambil dari Database dulu (Lebih Aman)
  let raw = getAppSetting(SETTINGS_KEY, null);

  // Fallback ke settings.json jika di DB masih kosong (Migration)
  if (raw === null) {
    raw = getSetting(SETTINGS_KEY, {});
    if (Object.keys(raw).length > 0) {
      saveAppSetting(SETTINGS_KEY, raw);
    }
  }
  const activated = isPremiumActivated();

  const stateMap = {};
  for (const menu of MENU_DEFINITIONS) {
    const defaultState = defaultStateFor(menu.key, profile);
    const storedState = raw && raw[menu.key] ? raw[menu.key] : defaultState;
    const normalized = normalizeState(storedState);

    // Menu premium instalasi baru hanya boleh tampil bila device ini
    // sudah aktivasi lifetime dengan kode sekali pakai khusus ID
    // instalasinya. Instalasi lama tidak diperiksa: menunya tidak boleh
    // berubah. Status Sembunyikan tetap sembunyi, tidak memberi akses.
    if (profile !== 'existing' && isPremiumMenu(menu.key) &&
        normalized === STATE_VISIBLE && !activated) {
      stateMap[menu.key] = STATE_LOCKED;
      continue;
    }
    stateMap[menu.key] = normalized;
  }
  return stateMap;
}

function saveMenuStates(stateMap) {
  // Status menu saja; aktivasi lifetime dicatat terpisah oleh
  // redeemActivationCode() dan tidak hilang saat menu disembunyikan/
  // dikunci lagi oleh admin.
  saveAppSetting(SETTINGS_KEY, sanitizeMenuStates(stateMap));
  return true;
}

// Tukar kode aktivasi sekali pakai untuk device ini. Kode salah, kode
// device lain, dan kode yang sudah pernah dipakai ditolak. Sesudah
// berhasil, aktivasi lifetime melekat pada ID instalasi ini.
function redeemActivationCode(rawCode) {
  const installId = getOrCreateInstallId();
  const existing = getPremiumActivation();
  const codeHash = activationCodeHash(rawCode);
  if (existing) {
    return {
      ok: false,
      reason: existing.codeHash === codeHash ? 'already_used' : 'already_activated',
      message: existing.codeHash === codeHash
        ? 'Kode aktivasi ini sudah pernah dipakai. Aktivasi lifetime device ini sudah aktif; kosongkan kolom kode bila hanya mengubah menu.'
        : 'Device ini sudah aktif lifetime. Kode baru tidak diperlukan; kosongkan kolom kode bila hanya mengubah menu.'
    };
  }
  const verified = verifyActivationCode(rawCode, installId);
  if (!verified.ok) {
    return {
      ok: false,
      reason: verified.reason,
      message: 'Kode aktivasi tidak cocok untuk ID instalasi device ini. Pastikan donasi lifetime Rp250.000 sudah terverifikasi manual dan kode dibuat khusus untuk ID instalasi ' +
        formatInstallId(installId) + ' lewat WhatsApp ' + getFeatureContactPhone() + '.'
    };
  }
  const record = {
    installId,
    plan: ACTIVATION_PLAN,
    amountIdr: DONATION_MINIMUM_IDR,
    serial: verified.serial,
    codeHash,
    activatedAt: new Date().toISOString()
  };
  saveAppSetting(ACTIVATION_KEY, record);
  return { ok: true, reason: 'activated', serial: verified.serial, activation: record };
}

function sanitizeMenuStates(input) {
  const clean = {};
  const profile = getInstallProfile();
  for (const menu of MENU_DEFINITIONS) {
    const defaultState = defaultStateFor(menu.key, profile);
    const state = input && input[menu.key] ? input[menu.key] : defaultState;
    clean[menu.key] = normalizeState(state);
  }
  return clean;
}

function isMenuAllowedForSession(menu, session) {
  const roles = Array.isArray(menu.roles) ? menu.roles : ['admin'];
  if (roles.includes('admin') && session && session.isAdmin) return true;
  if (roles.includes('cashier') && session && session.isCashier) return true;
  return false;
}

function enrichMenu(menu, states) {
  const state = states[menu.key] || defaultStateFor(menu.key, getInstallProfile());
  const locked = state === STATE_LOCKED;
  const hidden = state === STATE_HIDDEN;
  return {
    ...menu,
    state,
    locked,
    hidden,
    premium: isPremiumMenu(menu.key),
    hrefResolved: menu.href,
    lockedMessage: locked && isPremiumMenu(menu.key)
      ? `Menu premium "${menu.labelDefault}" terkunci. Aktivasi lifetime Rp250.000 sekali donasi untuk 1 device, verifikasi manual lewat WhatsApp ${getFeatureContactPhone()} dengan ID instalasi ${formatInstallId(getOrCreateInstallId())}. Kode sekali pakai khusus device ini.`
      : ''
  };
}

function getSidebarSections(session) {
  const states = getStoredMenuStates();
  return SECTION_DEFINITIONS.map((section) => {
    const items = MENU_DEFINITIONS
      .filter((menu) => menu.section === section.key)
      .filter((menu) => isMenuAllowedForSession(menu, session))
      .map((menu) => enrichMenu(menu, states))
      .filter((menu) => !menu.hidden);

    return {
      ...section,
      items
    };
  }).filter((section) => section.items.length > 0);
}

function getBottomNavItems(session) {
  const states = getStoredMenuStates();
  return MENU_DEFINITIONS
    .filter((menu) => menu.bottomNav)
    .filter((menu) => isMenuAllowedForSession(menu, session))
    .map((menu) => enrichMenu(menu, states))
    .filter((menu) => !menu.hidden);
}

function getConfigMenus(session) {
  const states = getStoredMenuStates();
  const sectionOrder = new Map(SECTION_DEFINITIONS.map((s, i) => [s.key, i]));
  const ordered = MENU_DEFINITIONS
    .map((menu, index) => ({ menu, index }))
    .filter(({ menu }) => !session || isMenuAllowedForSession(menu, session))
    .sort((a, b) => ((sectionOrder.get(a.menu.section) ?? 99) - (sectionOrder.get(b.menu.section) ?? 99)) || (a.index - b.index))
    .map(({ menu }) => menu);
  const rows = ordered.map((menu) => {
    const section = SECTION_DEFINITIONS.find((s) => s.key === menu.section);
    return {
      ...menu,
      premium: isPremiumMenu(menu.key),
      state: states[menu.key] || defaultStateFor(menu.key, getInstallProfile()),
      roleLabel: menu.roles.includes('admin') && menu.roles.includes('cashier')
        ? 'Admin & Kasir'
        : menu.roles.includes('cashier')
          ? 'Kasir'
          : 'Admin',
      sectionLabel: section?.labelDefault || menu.section,
      sectionLabelKey: section?.labelKey || '',
      control: false
    };
  });
  // Kontrol tetap: selalu tampil, selalu paling akhir, tidak bisa
  // disembunyikan/dikunci. Logout sengaja tidak masuk Ctrl+K/bottom-nav
  // agar tidak kepencet; tempatnya terakhir di sidebar/drawer.
  rows.push(
    { key: '__sidebar_settings', section: 'control', href: '/admin/sidebar-settings', icon: 'bi bi-layout-sidebar-inset', labelDefault: 'Pengaturan Sidebar', roles: ['admin', 'cashier'], premium: false, state: STATE_VISIBLE, roleLabel: 'Admin & Kasir (baca)', sectionLabel: 'KONTROL', sectionLabelKey: '', control: true },
    { key: '__logout', section: 'control', href: '/admin/logout', icon: 'bi bi-box-arrow-left', labelDefault: 'Keluar', roles: ['admin', 'cashier'], premium: false, state: STATE_VISIBLE, roleLabel: 'Admin & Kasir', sectionLabel: 'KONTROL', sectionLabelKey: '', control: true }
  );
  return rows;
}

function getMenuDefinition(key) {
  return MENU_DEFINITIONS.find((menu) => menu.key === key) || null;
}

// Kompatibilitas nama lama: tidak ada lagi password bersama. Yang ada
// kode aktivasi sekali pakai per device (redeemActivationCode).
function isFeaturePasswordConfigured() {
  return true;
}

function isFeaturePasswordValid(code) {
  return verifyActivationCode(code, getOrCreateInstallId()).ok && !isPremiumActivated();
}

// Aturan simpan Pengaturan Sidebar:
// - Instalasi lama: bebas mengatur menu seperti sebelumnya (menu live
//   pemilik tidak berubah dan tidak dimintai password donasi).
// - Instalasi baru: mengatur menu inti, menyembunyikan, atau mengunci
//   lagi bebas tanpa kode. Membuka menu premium (terkunci/sembunyi
//   menjadi tampil) wajib aktivasi lifetime device ini; bila belum
//   aktif, wajib kode sekali pakai khusus ID instalasi ini. Bila sudah
//   aktif lifetime, membuka lagi tidak perlu kode baru.
function validateMenuStateChange(currentStates, nextStates) {
  const profile = getInstallProfile();
  if (profile === 'existing') {
    return { ok: true, requiresPassword: false, profile, unlockingPremium: [] };
  }
  const unlockingPremium = PREMIUM_MENU_KEYS.filter((key) =>
    (currentStates && currentStates[key]) !== STATE_VISIBLE &&
    nextStates && nextStates[key] === STATE_VISIBLE);
  const activated = isPremiumActivated();
  return {
    ok: unlockingPremium.length === 0 || activated,
    requiresPassword: unlockingPremium.length > 0 && !activated,
    requiresActivationCode: unlockingPremium.length > 0 && !activated,
    activated,
    profile,
    unlockingPremium
  };
}

function getPremiumLockInfo() {
  const activation = getPremiumActivation();
  return {
    profile: getInstallProfile(),
    premiumMenuKeys: [...PREMIUM_MENU_KEYS],
    donationMinimumIdr: DONATION_MINIMUM_IDR,
    plan: ACTIVATION_PLAN,
    installId: formatInstallId(getOrCreateInstallId()),
    activated: Boolean(activation),
    activatedAt: activation ? activation.activatedAt : null,
    activationSerial: activation ? activation.serial : null,
    passwordConfigured: true,
    contactPhone: getFeatureContactPhone()
  };
}

function isMenuStateVisible(menuKey) {
  return getStoredMenuStates()[menuKey] === STATE_VISIBLE;
}

function evaluateMenuAccess(menuKey, session) {
  const menu = getMenuDefinition(menuKey);
  if (!menu) {
    return { allowed: true, state: STATE_VISIBLE, menu: null };
  }

  if (!isMenuAllowedForSession(menu, session)) {
    return { allowed: false, state: 'forbidden', menu, reason: 'forbidden' };
  }

  const states = getStoredMenuStates();
  const state = states[menu.key] || defaultStateFor(menu.key, getInstallProfile());
  if (state === STATE_HIDDEN) {
    return { allowed: false, state, menu, reason: 'hidden' };
  }
  if (state === STATE_LOCKED) {
    // Terkunci premium hanya menu premium; menu biasa yang
    // ter-set locked diperlakukan tersembunyi, bukan ditawari
    // aktivasi lifetime Rp250.000 yang tidak relevan.
    if (!isPremiumMenu(menu.key)) {
      return { allowed: false, state: STATE_HIDDEN, menu, reason: 'hidden' };
    }
    return { allowed: false, state, menu, reason: 'locked' };
  }
  return { allowed: true, state, menu, reason: null };
}

// Versi aset untuk cache-bust: versi manifest update + mtime berkas aset
// terbaru. Berubah sendiri setiap update/edit aset, bukan string tetap.
let assetVersionCache = { key: '', value: '', at: 0 };
function getAssetVersion() {
  if (assetVersionCache.value && Date.now() - assetVersionCache.at < 5000) {
    return assetVersionCache.value;
  }
  try {
    const root = path.resolve(__dirname, '..');
    let manifestVersion = '';
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'gobesnet-update.json'), 'utf8'));
      manifestVersion = String(manifest.version || '').trim();
    } catch (_) {}
    let newest = 0;
    for (const rel of ['public/css/admin.css', 'public/js/gobes-ui.js', 'public/js/gobes-error-text.js', 'public/js/soundbox.js']) {
      try { newest = Math.max(newest, Math.floor(fs.statSync(path.join(root, rel)).mtimeMs)); } catch (_) {}
    }
    const key = manifestVersion + '|' + newest;
    if (assetVersionCache.key !== key) {
      const stamp = newest ? newest.toString(36) : '0';
      assetVersionCache = { key, value: (manifestVersion ? manifestVersion + '-' : '') + stamp, at: Date.now() };
    }
    assetVersionCache.at = Date.now();
    return assetVersionCache.value;
  } catch (_) {
    return String(Date.now());
  }
}

module.exports = {
  getFeatureContactPhone,
  getOrCreateInstallId,
  getPremiumActivation,
  isPremiumActivated,
  redeemActivationCode,
  PREMIUM_MENU_KEYS,
  DONATION_MINIMUM_IDR,
  isPremiumMenu,
  getInstallProfile,
  isFeaturePasswordConfigured,
  validateMenuStateChange,
  getPremiumLockInfo,
  isMenuStateVisible,
  STATE_VISIBLE,
  STATE_HIDDEN,
  STATE_LOCKED,
  MENU_DEFINITIONS,
  getSidebarSections,
  getBottomNavItems,
  getConfigMenus,
  getMenuDefinition,
  getStoredMenuStates,
  sanitizeMenuStates,
  isFeaturePasswordValid,
  saveMenuStates,
  evaluateMenuAccess,
  getAssetVersion,
};
