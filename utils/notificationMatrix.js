'use strict';
/**
 * Matriks notifikasi GobesNet — SATU sumber kebenaran server
 * (Imam 23 Des 2026):
 *
 * Kanal:
 * - Web/aplikasi + Telegram: SEMUA notifikasi server aktif apa pun,
 *   termasuk monitoring/gangguan, tanpa kecuali. Tidak ada tipe
 *   yang dibuang dari kedua kanal ini.
 * - WhatsApp: HANYA daftar pilihan Imam (anti-banned): absen,
 *   tiket, laporan, pendaftaran, darurat-4 (tiket >1 hari, stok
 *   kritis + laporan stok menunggu verifikasi, brute-force,
 *   e-wallet belum cocok menumpuk), pembayaran apa pun,
 *   brute-force, briefing pagi, BC tagihan, isolir, OTP, balasan
 *   bot, kirim manual eksplisit. Di luar daftar = WA ditolak di
 *   pintu antrean (techWaNotifyService), tetap Telegram+aplikasi.
 *
 * Popup APK per role (data server yang sama, disaring di server):
 * - Admin: semua.
 * - Teknisi: tugas/tiket/absen/darurat/gangguan saja, TANPA
 *   nominal omzet/saldo/harga (disaring + teks nominal dibersihkan).
 * - Kasir: pembayaran/tagihan/setoran/top-up saja, tanpa
 *   gangguan jaringan.
 * - Seller: penjualan vouchernya, saldo, top-up, pembayaran
 *   PPPoE yang ditangani, stoknya — hanya data miliknya sendiri
 *   (payload agentId/sellerId wajib sama), tanpa gangguan dan
 *   tanpa data seller lain.
 * Tipe tak dikenal: hanya Admin (gagal tertutup), tetap masuk
 * Telegram + web/aplikasi Admin.
 *
 * Popup kritis (alarm) HANYA Admin/Teknisi untuk gangguan;
 * kejadian lain popup normal walau severity-nya critical.
 * Admin: popup + bunyi HANYA kritis gangguan; info lain cukup
 * badge + riwayat (popup.show=false, popup.badgeOnly=true),
 * tidak membunyikan HP admin untuk info biasa.
 * Bunyi hanya popup kritis; popup normal role lain senyap.
 * Jam tenang popup 22.00-06.00 WIB: popup normal ditunda
 * (badge + riwayat tetap masuk), kritis gangguan tembus.
 * Dedupe: eventKey/collapseKey di payload; ketuk popup membuka
 * halaman terkait lewat deepLink di payload.
 */

function normalizeRole(role) {
  const r = String(role || '').toLowerCase().trim();
  if (['admin', 'root', 'owner', 'administrator', 'superadmin'].includes(r)) return 'admin';
  if (['tech', 'technician', 'teknisi'].includes(r)) return 'tech';
  if (['cashier', 'kasir'].includes(r)) return 'cashier';
  if (['agent', 'seller', 'reseller'].includes(r)) return 'seller';
  if (r === 'collector' || r === 'kolektor') return 'collector';
  return r || '';
}

const GANGGUAN = /^(mass_offline|mass_online|router_down|router_up|emergency|emergency_mass|outage_mass|outage_recovery|outage|network_outage|network_recovery|ap_voucher_offline|ap_voucher_online|ont_|user_offline|user_online|pon_full|monitoring_|mikrotik_intrusion|acs_|olt_)/;
const DARURAT = /^(emergency|emergency_mass|mass_offline|router_down|outage_mass|network_outage)$/;

/** Penjualan voucher seller (termasuk baris lama bertipe payment). */
function isSellerVoucherSaleNotif(type, payload = {}, dedupeKey = '') {
  const t = String(type || '').toLowerCase();
  if (t === 'seller_voucher_sale' || t === 'voucher_sale') return true;
  if (payload && (payload.sellerVoucherSale === true || payload.voucherSale === true)) return true;
  return /agent-voucher-sale/.test(String(dedupeKey || ''));
}

function categoryOf(type, payload = {}) {
  const t = String(type || '').toLowerCase();
  if (isSellerVoucherSaleNotif(t, payload)) return 'voucher_sale';
  if (DARURAT.test(t)) return 'darurat';
  if (GANGGUAN.test(t)) return 'gangguan';
  if (/^attendance(_|$)|^absen/.test(t)) return 'absen';
  if (t === 'ticket_assigned' || t === 'ticket_assigned_admin' || /^task_|^tugas_/.test(t)) return 'tugas';
  if (/^ticket_|^report_done$|^ticket$/.test(t)) return 'tiket';
  if (t === 'seller_voucher_sale' || t === 'voucher_sale') return 'voucher_sale';
  if (t === 'seller_pppoe_payment') return 'pembayaran_pppoe';
  if (/^seller_stock_|^agent_stock_/.test(t)) return 'stok_seller';
  if (/^seller_balance_|^balance_|^saldo_/.test(t)) return 'saldo';
  if (/topup|top_up/.test(t)) return 'topup';
  if (/^collector_deposit|^setoran/.test(t)) return 'setoran';
  if (/^invoice_|^billing_|^broadcast_tagihan$|^isolated$|^unisolated$|^isolir/.test(t)) return 'tagihan';
  if (/^payment/.test(t) || t === 'donation') return 'pembayaran';
  if (/^daily_report$|^tech_daily|^laporan/.test(t)) return 'laporan';
  if (/^customer_new$|^registration/.test(t)) return 'pendaftaran';
  if (/^briefing/.test(t)) return 'briefing';
  if (/^stock_/.test(t)) return 'stok';
  if (/^ewallet/.test(t)) return 'keuangan';
  if (/^tech_(gps|battery|geofence|out|back|location)/.test(t) || /^gps_|^battery_|^geofence/.test(t)) return 'monitoring_teknisi';
  if (/^login_failed$|^brute|^security/.test(t)) return 'keamanan';
  return 'sistem';
}

const TECH_CATEGORIES = new Set(['tugas', 'tiket', 'absen', 'darurat', 'gangguan']);
const CASHIER_CATEGORIES = new Set(['pembayaran', 'pembayaran_pppoe', 'tagihan', 'setoran', 'topup']);
const SELLER_CATEGORIES = new Set(['voucher_sale', 'saldo', 'topup', 'pembayaran_pppoe', 'stok_seller']);

function payloadOwnerId(payload = {}) {
  const v = payload.agentId ?? payload.sellerId ?? payload.agent_id ?? payload.seller_id;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Boleh tampil popup/riwayat/badge untuk role ini? */
function roleCanSee(role, type, payload = {}, actorId = null) {
  const r = normalizeRole(role);
  const cat = categoryOf(type, payload);
  if (r === 'admin') return true;
  if (r === 'tech') {
    if (!TECH_CATEGORIES.has(cat)) return false;
    // Absen/tugas milik teknisi lain tidak ditampilkan bila
    // payload menyebut pemiliknya; tiket pool (tanpa teknisi)
    // tetap terlihat semua teknisi agar bisa diambil.
    const owner = Number(payload.employeeId ?? payload.technicianId ?? payload.techId) || null;
    const me = Number(actorId) || null;
    if (me && owner && owner !== me && (cat === 'absen' || cat === 'tugas')) return false;
    return true;
  }
  if (r === 'cashier') {
    // Penjualan voucher seller + nominalnya bukan urusan kasir,
    // termasuk baris lama bertipe payment.
    if (cat === 'voucher_sale' || isSellerVoucherSaleNotif(type, payload)) return false;
    return CASHIER_CATEGORIES.has(cat);
  }
  if (r === 'seller') {
    const me = Number(actorId) || null;
    const owner = payloadOwnerId(payload);
    if (!me || !owner || owner !== me) return false; // tanpa data seller lain
    if (SELLER_CATEGORIES.has(cat)) return true;
    // Pembayaran umum hanya bila jelas ditangani seller ini.
    if (cat === 'pembayaran') return true;
    return false;
  }
  return false;
}

/** Popup kritis/alarm hanya Admin+Teknisi untuk gangguan/darurat. */
function isCriticalPopup(role, type, severity) {
  const r = normalizeRole(role);
  if (r !== 'admin' && r !== 'tech') return false;
  const cat = categoryOf(type);
  if (cat !== 'gangguan' && cat !== 'darurat') return false;
  const sev = String(severity || '').toLowerCase();
  if (cat === 'darurat') return true;
  return sev === 'critical' || sev === 'warning' ||
    /offline|down|outage|intrusion/.test(String(type || '').toLowerCase());
}

// ── Jam tenang popup 22.00-06.00 WIB ────────────────────────────────
function jakartaParts(now = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(now));
    const get = (k) => Number(parts.find(p => p.type === k)?.value || 0);
    return { hour: get('hour') % 24, minute: get('minute') };
  } catch (_) {
    const d = new Date(now);
    return { hour: d.getHours(), minute: d.getMinutes() };
  }
}
function isQuietHours(now = Date.now()) {
  const { hour } = jakartaParts(now);
  return hour >= 22 || hour < 6;
}
/** Timestamp kapan popup normal boleh tampil lagi (06.00 WIB). */
function quietHoldUntil(now = Date.now()) {
  if (!isQuietHours(now)) return null;
  const { hour, minute } = jakartaParts(now);
  const minsToSix = hour >= 22
    ? (24 - hour + 6) * 60 - minute
    : (6 - hour) * 60 - minute;
  return now + minsToSix * 60 * 1000;
}

// ── Deep link: ketuk popup membuka halaman terkait ──────────────────
function deepLinkFor(type, payload = {}, role = '') {
  const t = String(type || '').toLowerCase();
  const cat = categoryOf(t, payload);
  const r = normalizeRole(role);
  const ticketId = Number(payload.ticketId || payload.ticket_id) || null;
  const invoiceId = Number(payload.invoiceId || payload.invoice_id) || null;
  const customerId = Number(payload.customerId || payload.customer_id) || null;
  const link = (route, webPath, params = {}) => ({ route, webPath, params });
  if (cat === 'tiket' || cat === 'tugas') {
    return ticketId
      ? link('ticket_detail', `/admin/tickets?ticket=${ticketId}`, { ticketId })
      : link('tickets', '/admin/tickets');
  }
  if (cat === 'darurat' || cat === 'gangguan') return link('monitoring', '/admin/monitoring');
  if (cat === 'absen') return link('attendance', '/admin/attendance');
  if (cat === 'setoran') return link('collector_payments', '/admin/collector-payments');
  if (cat === 'tagihan') {
    return invoiceId
      ? link('invoice_detail', `/admin/billing?invoice=${invoiceId}`, { invoiceId })
      : link('billing', '/admin/billing');
  }
  if (cat === 'pembayaran' || cat === 'pembayaran_pppoe') {
    if (r === 'seller') return link('agent_transactions', '/agent');
    return invoiceId
      ? link('invoice_detail', `/admin/billing?invoice=${invoiceId}`, { invoiceId })
      : link('billing', '/admin/billing');
  }
  if (cat === 'voucher_sale' || cat === 'saldo') {
    return r === 'seller' ? link('agent_transactions', '/agent')
      : link('agent_reports', '/admin/agents/reports');
  }
  if (cat === 'topup') {
    return r === 'seller' ? link('agent_topup', '/agent')
      : link('agents', '/admin/agents');
  }
  if (cat === 'stok_seller') return r === 'seller' ? link('agent_dashboard', '/agent') : link('agents', '/admin/agents');
  if (cat === 'stok') return link('inventory', '/admin/inventory');
  if (cat === 'pendaftaran') {
    return customerId
      ? link('customer_detail', `/admin/customers?customer=${customerId}`, { customerId })
      : link('customers', '/admin/customers');
  }
  if (cat === 'laporan') return link('technicians', '/admin/technicians');
  if (cat === 'keuangan') return link('ewallet_logs', '/admin/ewallet-logs');
  if (cat === 'keamanan') return link('security', '/admin/audit-logs');
  if (t === 'backup_failed') return link('backup', '/admin/backup');
  if (t === 'wa_down' || t === 'wa_up') return link('whatsapp', '/admin/whatsapp');
  if (cat === 'briefing') return link('dashboard', '/admin');
  if (cat === 'monitoring_teknisi') return link('tech_live_locations', '/admin/technicians/live-locations');
  return link('dashboard', '/admin');
}

// ── Bersihkan nominal untuk Teknisi ─────────────────────────────────
const MONEY_KEYS = /^(amount|amountInvoice|amountBuy|amountSell|price|harga|balance|balanceBefore|balanceAfter|saldo|omzet|revenue|total|fee|commission|komisi|nominal|paidAmount|invoiceAmount)$/i;
const SECRET_KEYS = /^(password|voucherPassword|voucher_password|voucherCode|voucher_code|code)$/i;
function scrubMoneyText(text) {
  return String(text || '')
    .replace(/Rp\.?\s?[\d.,]+/gi, 'Rp •••')
    .replace(/\b\d{1,3}(?:\.\d{3})+(?:,\d+)?(?:\s*rupiah)?\b/gi, '•••')
    .replace(/\b(nominal|omzet|saldo|harga|total(?:\s+tagihan)?)\s*[:=]?\s*[\d.,]+/gi, '$1 •••')
    .replace(/\b\d+\s*ribu\s*rupiah\b/gi, '••• rupiah');
}
function sanitizeForRole(role, notif) {
  const r = normalizeRole(role);
  const out = { ...notif, payload: { ...(notif.payload || {}) } };
  if (r === 'admin') return out;
  for (const k of Object.keys(out.payload)) {
    if (SECRET_KEYS.test(k)) delete out.payload[k];
    if (r === 'tech' && MONEY_KEYS.test(k)) delete out.payload[k];
  }
  if (r === 'tech') {
    out.title = scrubMoneyText(out.title);
    out.body = scrubMoneyText(out.body);
    out.speech = scrubMoneyText(out.speech);
  }
  return out;
}

/**
 * WA hanya daftar pilihan Imam. Konteks tambahan:
 * { tierHours } untuk ticket_age_reminder (WA hanya >1 hari),
 * { recipient: 'customer' } kejadian milik pelanggan/pendaftar.
 */
function waAllowed(type, context = {}) {
  const t = String(type || '').toLowerCase();
  // Balasan bot / manual eksplisit / OTP: selalu boleh (dijaga waGuard).
  if (['reply', 'manual', 'otp'].includes(t)) return { allowed: true, reason: 'OTP/balasan bot/manual eksplisit' };
  if (/^attendance_|^absen/.test(t)) return { allowed: true, reason: 'absen' };
  if (/^ticket_|^report_done$/.test(t)) {
    if (t === 'ticket_age_reminder') {
      const tier = Number(context.tierHours);
      return tier >= 24
        ? { allowed: true, reason: 'darurat-4: tiket >1 hari 1x/tiket/hari' }
        : { allowed: false, reason: 'pengingat tiket <1 hari: Telegram + aplikasi saja' };
    }
    return { allowed: true, reason: 'tiket/laporan selesai' };
  }
  if (/^daily_report$|^tech_daily|^laporan/.test(t)) return { allowed: true, reason: 'laporan teknisi' };
  if (/^registration/.test(t)) return { allowed: true, reason: 'pendaftaran baru' };
  if (t === 'seller_voucher_sale' || t === 'voucher_sale') {
    // Pengecualian Imam di pintu matriks: laporan ke admin hanya
    // Telegram + aplikasi; WA pembeli (recipient customer) tetap.
    return context.recipient === 'customer'
      ? { allowed: true, reason: 'WA pembeli voucher seller' }
      : { allowed: false, reason: 'voucher terjual seller ke admin hanya Telegram + aplikasi, bukan WA' };
  }
  if (/^payment|^seller_pppoe_payment$|^seller_topup$/.test(t)) {
    return { allowed: true, reason: 'pembayaran apa pun' };
  }
  if (/^brute|^login_failed$|^security_alert$/.test(t)) return { allowed: true, reason: 'brute-force' };
  if (t === 'briefing_pagi' || t === 'morning_briefing') return { allowed: true, reason: 'briefing pagi' };
  if (/^broadcast/.test(t)) return { allowed: true, reason: 'BC tagihan' };
  if (/^isolir|^isolated$|^unisolated$/.test(t)) return { allowed: true, reason: 'isolir' };
  if (/^stock_critical/.test(t) || t === 'stock_report_new') {
    return { allowed: true, reason: 'darurat-4: stok kritis/laporan stok verifikasi' };
  }
  if (t === 'ewallet_unmatched_summary') return { allowed: true, reason: 'darurat-4: e-wallet belum cocok menumpuk' };
  return { allowed: false, reason: 'di luar daftar WA Imam: Telegram + aplikasi saja' };
}

/** Lengkapi notifikasi untuk dikirim ke role tertentu. */
function presentForRole(role, notif, actorId = null, now = Date.now()) {
  const r = normalizeRole(role);
  const clean = sanitizeForRole(r, notif);
  const category = categoryOf(clean.type, clean.payload);
  const deepLink = deepLinkFor(clean.type, clean.payload, r);
  const critical = isCriticalPopup(r, clean.type, clean.severity);
  const quiet = isQuietHours(now);
  const entity = clean.payload.txId || clean.payload.ticketId || clean.payload.invoiceId ||
    clean.payload.customerId || clean.payload.agentId || clean.payload.sellerId ||
    clean.payload.itemId || clean.id || '';
  const holdUntil = !critical && quiet ? quietHoldUntil(now) : null;
  // Dedupe stabil per penjualan: satu tx voucher seller = satu
  // popup walau barisnya dibuat jalur berbeda/tipe lama payment.
  const stableDedupeKey = isSellerVoucherSaleNotif(clean.type, clean.payload, clean.dedupeKey) &&
      clean.payload.txId
    ? `seller-voucher-sale:${clean.payload.txId}`
    : (clean.dedupeKey || `notif:${clean.id}`);
  return {
    ...clean,
    category,
    role: r,
    deepLink,
    payload: { ...clean.payload, deepLink },
    popup: {
      critical,
      priority: critical ? 'critical' : 'normal',
      // Admin hanya popup kritis gangguan; info lain badge/riwayat.
      // Popup normal jam tenang DITUNDA (show=false, deferred),
      // bukan hilang: server menahan cursor polling sampai pagi
      // (listNotificationsPage), badge/riwayat tetap masuk.
      show: (r === 'admin' ? critical : true) && !holdUntil,
      badgeOnly: r === 'admin' && !critical,
      deferred: Boolean(holdUntil),
      // Bunyi/alarm hanya kritis; popup normal senyap.
      sound: critical,
      quietHours: quiet,
      // Popup normal ditunda jam tenang; kritis gangguan tembus.
      holdUntil,
      dedupeKey: stableDedupeKey,
      collapseKey: `${category}:${clean.type}:${entity}`
    }
  };
}

module.exports = {
  normalizeRole, categoryOf, roleCanSee, isCriticalPopup,
  isQuietHours, quietHoldUntil, deepLinkFor, scrubMoneyText,
  sanitizeForRole, waAllowed, presentForRole, isSellerVoucherSaleNotif,
  TECH_CATEGORIES, CASHIER_CATEGORIES, SELLER_CATEGORIES
};
