'use strict';
/*
 * Gerbang server route menu sidebar (audit 2026-12-27 #10).
 *
 * Dulu status menu (tampil/sembunyi/terkunci premium) hanya
 * ditegakkan di sebagian route halaman; POST langsung ke route
 * menu yang disembunyikan/terkunci tetap jalan (mis. monitoring
 * terkunci tetapi POST /admin/api/self-heal/run tetap mengeksekusi
 * auto-repair). Middleware ini dipasang sekali di router admin dan
 * memeriksa SEMUA method untuk setiap route yang menjadi milik
 * sebuah menu: menu tidak tampil = route ditolak di server, bukan
 * hanya menunya hilang dari sidebar.
 *
 * Yang SENGAJA tidak digerbang di lapisan ini (jangan diubah tanpa
 * keputusan khusus):
 * - Pembayaran/BC/isolir: /billing/*, bayar/topup/isolir pelanggan,
 *   broadcast WA, skrip portal isolir, upload QRIS, log webhook
 *   pembayaran. Halaman Tagihan dan route broadcast sudah punya
 *   guard menu per-route sendiri; lapisan ini tidak menyentuh alur
 *   uang/BC/isolir sama sekali.
 * - API Cindy/soundbox: identitas peran terbukti (APK admin/teknisi/
 *   kasir) sengaja tidak dikunci status sidebar web
 *   (requireVoiceMenuAccess) dan poll soundbox adalah notifikasi
 *   suara bersama semua halaman; keduanya sudah bergerbang sendiri.
 * - Lookup baca bersama form inti: GET profil/user MikroTik dipakai
 *   form Pelanggan/Paket/Voucher, jadi menyembunyikan menu MikroTik
 *   tidak boleh memecahkan form inti. Tulisnya tetap digerbang.
 * - Login/logout/pengaturan sidebar/pilih router: harus selalu bisa
 *   diakses agar admin tidak terkunci dari aplikasi.
 *
 * Gerbang ini hanya soal STATUS menu. Peran (admin vs kasir) tetap
 * ditegakkan guard yang sudah ada (cashierAdminOnlyGuard,
 * restrictToAdmin, requireSidebarMenuAccess per halaman), jadi
 * route sah kasir/admin tidak berubah saat menunya tampil.
 */

// Urutan penting: pola spesifik sebelum pola umum.
const MENU_ROUTE_RULES = [
  // NOC wallboard (premium): halaman display admin + data/stream-nya.
  [/^\/mikrotik\/display$/, ['noc_wallboard']],
  [/^\/api\/mikrotik\/(monitoring-display-data|traffic-stream)$/, ['noc_wallboard']],
  // Topologi/ODP dipakai Peta PPPoE (premium) DAN Peta Voucher:
  // cukup salah satu tampil, route sah; dua-duanya mati = ditolak.
  [/^\/api\/topology(\/|$)/, ['map', 'ap_voucher']],
  [/^\/odps(\/|$)/, ['map', 'ap_voucher']],
  [/^\/map$/, ['map']],
  [/^\/api\/customers\/\d+\/(cable-path|pppoe-traffic)$/, ['map']],
  [/^\/ap-voucher(\/|$)/, ['ap_voucher']],
  [/^\/api\/ap-voucher(\/|$)/, ['ap_voucher']],
  // Dasbor + panel perangkat/modem di dalamnya.
  [/^\/?$/, ['dashboard']],
  [/^\/api\/dashboard(\/|$)/, ['dashboard']],
  [/^\/api\/stats$/, ['dashboard']],
  [/^\/(devices|bulk)$/, ['dashboard']],
  [/^\/api\/(devices|device|bulk|genieacs)(\/|$)/, ['dashboard']],
  // Stiker ONU sebelum pola pelanggan umum.
  [/^\/onu-stickers(\/|$)/, ['onu_stickers']],
  [/^\/customers\/\d+\/sticker-onu$/, ['onu_stickers']],
  [/^\/customers(\/|$)/, ['customers']],
  [/^\/api\/customers(\/|$)/, ['customers']],
  [/^\/api\/global-search$/, ['customers']],
  [/^\/packages(\/|$)/, ['packages']],
  [/^\/vouchers\/packages(\/|$)/, ['voucher_packages']],
  [/^\/api\/vouchers\/packages(\/|$)/, ['voucher_packages']],
  [/^\/vouchers\/orders(\/|$)/, ['voucher_orders']],
  [/^\/api\/vouchers\/orders(\/|$)/, ['voucher_orders']],
  [/^\/vouchers(\/|$)/, ['vouchers']],
  [/^\/api\/vouchers\/(batches|template)(\/|$)/, ['vouchers']],
  [/^\/ticket-chats(\/|$)/, ['ticket_chats']],
  [/^\/tickets(\/|$)/, ['tickets']],
  [/^\/whatsapp\/live-chat$/, ['whatsapp_live_chat']],
  [/^\/api\/whatsapp\/(conversations|messages|send-direct)$/, ['whatsapp_live_chat']],
  [/^\/whatsapp\/templates(\/|$)/, ['whatsapp_templates']],
  [/^\/whatsapp(\/|$)/, ['whatsapp']],
  [/^\/api\/whatsapp\/status$/, ['whatsapp']],
  [/^\/reports(\/|$)/, ['reports']],
  [/^\/money-review(\/|$)/, ['money_review']],
  [/^\/api\/money-review(\/|$)/, ['money_review']],
  [/^\/idempotency-uncertain(\/|$)/, ['money_review']],
  [/^\/ewallet-logs(\/|$)/, ['ewallet_logs']],
  [/^\/settings(\/|$)/, ['settings']],
  [/^\/api\/settings(\/|$)/, ['settings']],
  [/^\/api\/telegram\/sync$/, ['settings']],
  [/^\/update(\/|$)/, ['update']],
  [/^\/backup(\/|$)/, ['backup']],
  [/^\/inventory(\/|$)/, ['inventory']],
  [/^\/api\/inventory(\/|$)/, ['inventory']],
  [/^\/audit-logs(\/|$)/, ['audit_logs']],
  [/^\/monitoring(\/|$)/, ['monitoring']],
  [/^\/api\/(self-heal|security|metrics|health)(\/|$)/, ['monitoring']],
  [/^\/mikrotik(\/|$)/, ['mikrotik']],
  [/^\/api\/mikrotik(\/|$)/, ['mikrotik']],
  [/^\/routers(\/|$)/, ['routers']],
  [/^\/api\/routers(\/|$)/, ['routers']],
  [/^\/olts(\/|$)/, ['olts']],
  [/^\/acs(\/|$)/, ['acs_pro']],
  [/^\/finance\/expense-categories(\/|$)/, ['expense_categories']],
  [/^\/finance\/expenses(\/|$)/, ['expenses']],
  [/^\/finance\/cash-in(\/|$)/, ['cash_in']],
  [/^\/agents\/reports(\.csv|\/|$)/, ['agents_reports']],
  [/^\/agents(\/|$)/, ['agents']],
  [/^\/api\/agents(\/|$)/, ['agents']],
  [/^\/technicians(\/|$)/, ['technicians']],
  [/^\/cashiers\/attendance(\/|$)/, ['cashier_attendance']],
  [/^\/cashiers\/reports$/, ['cashiers_reports']],
  [/^\/cashiers(\/|$)/, ['cashiers']],
  [/^\/collectors(\/|$)/, ['collectors']],
  [/^\/collector-payments(\/|$)/, ['collector_payments']],
  [/^\/areas(\/|$)/, ['areas']],
  [/^\/attendance(\/|$)/, ['attendance']],
  [/^\/api\/attendance(\/|$)/, ['attendance']],
  [/^\/payroll(\/|$)/, ['payroll']],
  [/^\/promo-slides(\/|$)/, ['promo_slides']],
  [/^\/api\/promo-slides(\/|$)/, ['promo_slides']],
  [/^\/onu-provision(\/|$)/, ['onu_provision']],
  [/^\/radius-settings(\/|$)/, ['radius_server']],
  [/^\/radius(\/|$)/, ['radius_server']],
  [/^\/voice-assistant(\/|$)/, ['voice_assistant']]
];

// Route yang tidak digerbang lapisan ini; alasannya di kepala berkas.
const EXEMPT_PATTERNS = [
  /^\/(login|logout|sidebar-settings|set-active-router)(\/|$)/,
  // Pembayaran / BC / isolir: tidak disentuh.
  /^\/billing(\/|$)/,
  /^\/api\/billing(\/|$)/,
  /^\/api\/webhook\/payment-notif(\/|$)/,
  /^\/customers\/\d+\/(billing|topup|isolate|unisolate)(\/|$)/,
  /^\/api\/customers\/\d+\/(paid-months|billing-year)(\/|$)/,
  /^\/settings\/qris-upload$/,
  /^\/whatsapp\/(broadcast|auto-billing)(\/|$)/,
  /^\/api\/whatsapp\/broadcast-(status|pause|resume|stop)$/,
  /^\/api\/isolir-portal-script$/,
  // Cindy/soundbox: gerbang peran sendiri, sengaja bebas status sidebar.
  /^\/api\/(voice-assistant|soundbox)(\/|$)/
];

// Lookup baca bersama form inti (hanya GET/HEAD yang bebas).
const SHARED_READ_PATTERNS = [
  /^\/api\/mikrotik\/(profiles|users|hotspot-user-profiles)(\/\d+)?$/
];

function normalizeAdminPath(rawPath) {
  let p = String(rawPath || '/').split('?')[0].split('#')[0];
  try { p = decodeURIComponent(p); } catch (_) {}
  // Routing Express tidak case-sensitive dan tidak strict soal
  // slash: normalisasi sama seperti cashierAdminOnlyGuard agar
  // /API/Self-Heal/Run/ tidak melewati gerbang.
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

// Kembalikan daftar menu pemilik route, atau null bila route bebas
// gerbang ini. Method ikut menentukan untuk lookup baca bersama.
function resolveMenuKeysForAdminPath(rawPath, method) {
  const p = normalizeAdminPath(rawPath);
  const m = String(method || 'GET').trim().toUpperCase();
  if (EXEMPT_PATTERNS.some((rx) => rx.test(p))) return null;
  if ((m === 'GET' || m === 'HEAD') &&
      SHARED_READ_PATTERNS.some((rx) => rx.test(p))) return null;
  for (const [rx, keys] of MENU_ROUTE_RULES) {
    if (rx.test(p)) return keys;
  }
  return null;
}

function createMenuRouteGate(options) {
  const opts = options || {};
  const getStates = opts.getStates;
  const getLabel = typeof opts.getLabel === 'function'
    ? opts.getLabel : (key) => key;
  const contactPhone = typeof opts.contactPhone === 'function'
    ? opts.contactPhone : () => '';

  return function menuRouteGate(req, res, next) {
    const keys = resolveMenuKeysForAdminPath(req.path, req.method);
    if (!keys) return next();
    // Belum login: biarkan guard sesi downstream yang menjawab
    // (redirect login / 401 SESSION_EXPIRED update), gerbang menu
    // tidak membocorkan status menu ke publik. Kunci API admin
    // tetap digerbang: itu jalur admin mesin, bukan pengecualian.
    const hasSession = Boolean(req.session &&
      (req.session.isAdmin || req.session.isCashier));
    const hasApiKey = Boolean(req.headers && req.headers['x-admin-key']);
    if (!hasSession && !hasApiKey) return next();

    let states;
    try {
      states = getStates() || {};
    } catch (_) {
      // Status menu tidak terbaca: gagal tertutup untuk route menu,
      // pembayaran/login/pengaturan sidebar tetap bebas di atas.
      const message = 'Status menu tidak terbaca. Coba lagi sebentar; ' +
        'bila berlanjut periksa Pengaturan Sidebar.';
      if (wantsJson(req)) {
        return res.status(503).json(
          { ok: false, success: false, error: message, reason: 'menu_state_unavailable' });
      }
      if (req.session) req.session._msg = { type: 'error', text: message };
      return res.redirect('/admin/sidebar-settings');
    }

    if (keys.some((key) => states[key] === 'visible')) return next();

    const locked = keys.some((key) => states[key] === 'locked');
    const reason = locked ? 'locked' : 'hidden';
    const label = getLabel(keys[0]) || keys[0];
    const message = locked
      ? `Menu "${label}" terkunci. Aktivasi lifetime Rp250.000 verifikasi manual: hubungi WhatsApp ${contactPhone()} dengan ID instalasi dari Pengaturan Sidebar.`
      : `Menu "${label}" sedang disembunyikan dari sidebar.`;
    if (wantsJson(req)) {
      return res.status(403).json({
        ok: false, success: false, error: message, reason, menu: keys[0]
      });
    }
    if (req.session) req.session._msg = { type: 'error', text: message };
    // Dasbor sendiri yang disembunyikan: jangan redirect ke /admin
    // (itu route ini juga, akan berputar); ke Pengaturan Sidebar.
    const path = normalizeAdminPath(req.path);
    const target = (locked || path === '/')
      ? '/admin/sidebar-settings' : '/admin';
    return res.redirect(target);
  };
}

function wantsJson(req) {
  const p = normalizeAdminPath(req.path);
  if (p.includes('/api/') || p.endsWith('.csv')) return true;
  if (req.xhr) return true;
  const accept = String((req.headers && req.headers.accept) || '');
  return accept.includes('application/json') && !accept.includes('text/html');
}

module.exports = {
  MENU_ROUTE_RULES,
  EXEMPT_PATTERNS,
  SHARED_READ_PATTERNS,
  normalizeAdminPath,
  resolveMenuKeysForAdminPath,
  createMenuRouteGate
};
