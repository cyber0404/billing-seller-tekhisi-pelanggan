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
 *   brute-force, briefing pagi+sore per peran, BC tagihan, isolir, OTP, balasan
 *   bot, kirim manual eksplisit. Di luar daftar = WA ditolak di
 *   pintu antrean (techWaNotifyService), tetap Telegram+aplikasi.
 *
 * Popup APK per role (data server yang sama, disaring di server):
 * - Admin: semua, KECUALI salinan briefing/report peran lain
 *   (briefing teknisi/seller, hourly_report_tech):
 *   salinan itu maksimal badge/riwayat senyap untuk admin,
 *   tidak pernah popup/suara (Audit34 #1 FATAL). Admin hanya
 *   popup+suara briefing_admin + hourly_report_admin miliknya.
 * - Teknisi: tugas/tiket/absen/darurat/gangguan + briefing
 *   teknisi miliknya + report 1 jam teknisi miliknya, TANPA
 *   nominal omzet/saldo/harga (disaring + teks nominal dibersihkan).
 * - Kasir: pembayaran/tagihan/setoran/top-up saja, tanpa
 *   gangguan jaringan.
 * - Seller: penjualan vouchernya, saldo, top-up, pembayaran
 *   PPPoE yang ditangani, stoknya, briefing seller miliknya —
 *   hanya data miliknya sendiri
 *   (payload agentId/sellerId wajib sama), tanpa gangguan dan
 *   tanpa data seller lain.
 * Tipe tak dikenal: hanya Admin (gagal tertutup), tetap masuk
 * Telegram + web/aplikasi Admin.
 *
 * Popup kritis (alarm) Admin/Teknisi untuk gangguan; Admin juga
 * kritis keamanan/backup/WA mati. Role lain tidak pernah kritis.
 * Admin: popup + bunyi kritis gangguan; info lain cukup
 * badge + riwayat (popup.show=false, popup.badgeOnly=true),
 * tidak membunyikan HP admin untuk info biasa. Pengecualian
 * eksplisit Audit33: report 1 jam admin + briefing admin yang
 * SEGAR di jam kerja popup heads-up + bunyi (saklar suara
 * pengguna/jam tenang/DND Android tetap dihormati APK).
 * Bunyi satu jalur: kritis Admin/Teknisi, popup pembayaran
 * Kasir/Seller/Kolektor (APK memilih TTS ATAU ringtone, bisa
 * dimatikan pengguna); popup normal Teknisi senyap kecuali
 * report 1 jam teknisi segar slot 07.00-20.00.
 * Jam tenang popup 21.00-06.00 WIB (sama WA): popup normal ditunda
 * (badge + riwayat tetap masuk), kritis gangguan tembus.
 * Pengecualian HANYA report_done/ticket_completed (laporan selesai
 * teknisi, audit 16): popup+suara tembus jam tenang, bukan kritis
 * alarm/layar penuh.
 * Dedupe: eventKey/collapseKey di payload; ketuk popup membuka
 * halaman terkait lewat deepLink di payload.
 */

// Audit42 #6: tipe notifikasi dinormalkan sama server/APK:
// trim + kapital + spasi/strip internal menjadi underscore
// (' report done ' / 'ticket-completed' = tipe kanonis).
function normalizeNotificationType(type) {
  // Audit45 #10: tipe bertitik/slash ('ticket.completed',
  // 'absen/masuk') sama tipe kanonis underscore.
  return String(type || '').trim().toLowerCase()
    .replace(/[\s\-./\\]+/g, '_').replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
}
function normalizeRole(role) {
  // Audit43 #10: super_admin/super-admin/'Super Admin' sama
  // admin untuk popup/riwayat/badge (dulu peran asing).
  const r = String(role || '').trim().toLowerCase()
    .replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (['admin', 'root', 'owner', 'administrator', 'superadmin',
       'super_admin'].includes(r)) return 'admin';
  if (['tech', 'technician', 'teknisi'].includes(r)) return 'tech';
  if (['cashier', 'kasir'].includes(r)) return 'cashier';
  if (['agent', 'seller', 'reseller'].includes(r)) return 'seller';
  if (r === 'collector' || r === 'kolektor') return 'collector';
  return r || '';
}

const GANGGUAN = /^(mass_offline|mass_online|router_down|router_up|emergency|emergency_mass|outage_mass|outage_recovery|outage|network_outage|network_recovery|ap_voucher_offline|ap_voucher_online|ont_|user_offline|user_online|pon_full|monitoring_|mikrotik_intrusion|acs_|olt_)/;
const DARURAT = /^(emergency|emergency_mass|mass_offline|router_down|outage_mass|network_outage)$/;
/** Satu-satunya pengecualian jam tenang aplikasi (audit 16).
 * Persis dua tipe ini; ticket_completed_admin/customer/status,
 * ticket_new, absen, pembayaran TIDAK ikut tembus lewat jalur ini. */
const QUIET_EXEMPT_TYPES = new Set(['report_done', 'ticket_completed',
  'laporan_selesai', 'tiket_selesai']); // Audit45 #10 alias Indonesia
function isQuietExemptType(type) {
  return QUIET_EXEMPT_TYPES.has(normalizeNotificationType(type));
}

// Audit44 #10: flag legacy ('true'/'ya'/1) sama boolean;
// 'false' tidak pernah jadi flag aktif.
function flag44(v) {
  return v === true || v === 1 ||
    ['true', '1', 'yes', 'ya', 'on', 'aktif', 'enabled',
     'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't']
      .includes(String(v || '').trim().toLowerCase()); // Audit46 #7
}
/** Penjualan voucher seller (termasuk baris lama bertipe payment). */
function isSellerVoucherSaleNotif(type, payload = {}, dedupeKey = '') {
  const t = normalizeNotificationType(type);
  if (t === 'seller_voucher_sale' || t === 'voucher_sale') return true;
  if (payload && (flag44(payload.sellerVoucherSale) || flag44(payload.voucherSale) ||
      flag44(payload.seller_voucher_sale) || flag44(payload.voucher_sale))) return true; // Audit44 #10
  return /agent-voucher-sale/.test(String(dedupeKey || ''));
}

/** Briefing/report MILIK peran ini (Audit34 #1): admin hanya
 *  briefing_admin + hourly_report_admin; teknisi hanya
 *  briefing teknisi + hourly_report_tech; seller hanya
 *  briefing_seller. Salinan peran lain bukan miliknya. */
function isOwnBriefingOrHourly(role, type) {
  const r = normalizeRole(role);
  const t = normalizeNotificationType(type);
  // Audit46 #7: laporan_briefing_*/briefing_untuk_* sama.
  if (/^(briefing|laporan_briefing)/.test(t)) {
    if (r === 'admin') return /^(briefing|laporan_briefing)_(untuk_)?admin(_|$)/.test(t);
    if (r === 'tech') return /^(briefing|laporan_briefing)_(untuk_)?(tech|teknisi)(_|$)/.test(t);
    if (r === 'seller') return /^(briefing|laporan_briefing)_(untuk_)?seller(_|$)/.test(t);
    return false;
  }
  // Audit45 integrasi: laporan_jam_teknisi/report_jam_teknisi
  // sama hourly_report_tech (kategori saja dulu, pemilik
  // tertolak sehingga popup teknisi hilang).
  if (/^(hourly_report|laporan_jam|report_jam|laporan_per_jam|report_per_jam)/.test(t)) {
    if (r === 'admin') return /^(hourly_report_admin|laporan_jam_admin|report_jam_admin|laporan_per_jam_admin|report_per_jam_admin)$/.test(t);
    if (r === 'tech') return /^(hourly_report_tech|laporan_jam_teknisi|laporan_jam_tech|report_jam_teknisi|report_jam_tech|laporan_per_jam_teknisi|report_per_jam_teknisi)(_|$)/.test(t);
    return false;
  }
  return false;
}
function isBriefingOrHourlyType(type) {
  return /^(briefing|laporan_briefing|hourly_report|laporan_jam|report_jam|laporan_per_jam|report_per_jam)/.test(normalizeNotificationType(type)); // Audit46 #7
}

function categoryOf(type, payload = {}) {
  const t = normalizeNotificationType(type);
  if (isSellerVoucherSaleNotif(t, payload)) return 'voucher_sale';
  if (DARURAT.test(t)) return 'darurat';
  // Audit45 #10: kategori/tipe Indonesia sama kanonis.
  if (/^(darurat|gangguan_massal|offline_massal|router_mati|mikrotik_mati)(_|$)/.test(t)) return 'darurat';
  if (/^(gangguan|jaringan_|koneksi_|pelanggan_offline|pelanggan_online)/.test(t)) return 'gangguan';
  if (GANGGUAN.test(t)) return 'gangguan';
  if (/^attendance(_|$)|^absen/.test(t)) return 'absen';
  if (t === 'ticket_assigned' || t === 'ticket_assigned_admin' ||
      t === 'ticket_cancelled' || t === 'ticket_unassigned' ||
      t === 'ticket_priority_changed' || t === 'ticket_schedule_changed' ||
      t === 'ticket_reopened' || t === 'attendance_zombie' ||
      /^task_|^tugas_|^penugasan/.test(t)) return 'tugas';
  if (/^ticket_|^report_done$|^ticket$|^tiket(_|$)|^laporan_selesai$/.test(t)) return 'tiket'; // Audit45 #10
  if (t === 'seller_voucher_sale' || t === 'voucher_sale') return 'voucher_sale';
  if (t === 'seller_pppoe_payment') return 'pembayaran_pppoe';
  if (/^seller_stock_|^agent_stock_/.test(t)) return 'stok_seller';
  if (/^seller_balance_|^balance(_|$)|^saldo(_|$)/.test(t)) return 'saldo';
  if (/topup|top_up|^isi_saldo/.test(t)) return 'topup'; // Audit45 #10
  if (/^collector_deposit|^setoran/.test(t)) return 'setoran';
  if (/^invoice_|^billing_|^broadcast_tagihan$|^isolated$|^unisolated$|^isolir|^tagihan|^tunggakan/.test(t)) return 'tagihan';
  if (/^payment|^pembayaran/.test(t) || t === 'donation') return 'pembayaran';
  if (/^laporan_briefing/.test(t)) return 'briefing'; // Audit46 #7
  if (/^laporan_jam|^report_jam|^laporan_per_jam|^report_per_jam/.test(t)) return 'hourly_report'; // Audit45 #10
  if (/^daily_report$|^tech_daily|^laporan/.test(t)) return 'laporan';
  if (/^customer_new$|^registration|^pendaftaran|^pelanggan_baru/.test(t)) return 'pendaftaran';
  if (/^briefing/.test(t)) return 'briefing';
  if (/^hourly_report/.test(t)) return 'hourly_report';
  // Audit39 #2: serah terima stok antar teknisi kategori
  // sendiri; stok umum (stock_critical dsb) tetap Admin.
  if (t === 'stock_transfer') return 'stok_teknisi';
  if (/^stock_|^stok(_|$)/.test(t)) return 'stok'; // Audit45 #10
  if (/^ewallet/.test(t)) return 'keuangan';
  if (/^tech_(gps|battery|geofence|out|back|location|notif)/.test(t) || /^gps_|^battery_|^geofence/.test(t)) return 'monitoring_teknisi';
  if (/^login_failed$|^brute|^security|^keamanan|^login_gagal/.test(t)) return 'keamanan'; // Audit45 #10
  return 'sistem';
}

const TECH_CATEGORIES = new Set(['tugas', 'tiket', 'absen', 'darurat', 'gangguan', 'briefing', 'hourly_report', 'stok_teknisi', 'laporan', 'stok', 'pendaftaran']);
const CASHIER_CATEGORIES = new Set(['pembayaran', 'pembayaran_pppoe', 'tagihan', 'setoran', 'topup', 'absen']);
const SELLER_CATEGORIES = new Set(['voucher_sale', 'saldo', 'topup', 'pembayaran_pppoe', 'stok_seller', 'briefing']);
const COLLECTOR_CATEGORIES = new Set(['setoran', 'pembayaran', 'absen']);

function intId(v) {
  // ID wajib integer positif kanonis (audit 15): boolean/array/object,
  // string ber-spasi, leading-zero, pecahan, nol, negatif ditolak.
  // Number(true)=1 / Number([12])=12 tidak boleh jadi ID sah.
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : null;
  if (typeof v === 'string' && /^[1-9]\d*$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
/** ID sah pertama dari daftar field (field berikut dicoba bila field
 *  pertama rusak); dua ID sah yang BERBEDA = konflik -> null
 *  (gagal tertutup, owner tidak ditebak dari salah satu). */
function firstValidId(payload = {}, keys = []) {
  let found = null;
  for (const k of keys) {
    if (!(k in payload) || payload[k] == null) continue;
    const id = intId(payload[k]);
    if (id == null) continue;
    if (found != null && found !== id) return null;
    found = id;
  }
  return found;
}
/** Prioritas entitas collapse: field berikut dicoba bila rusak,
 *  tanpa aturan konflik (txId dan ticketId memang beda entitas). */
function firstPriorityId(payload = {}, keys = []) {
  for (const k of keys) { const id = intId(payload[k]); if (id != null) return id; }
  return null;
}
function payloadOwnerId(payload = {}) {
  return firstValidId(payload, ['agentId', 'sellerId', 'agent_id', 'seller_id']);
}
/** Pemilik persis (Audit33 briefing/report, cermin APK): field
 *  pemilik yang hadir tetapi rusak, atau dua pemilik sah yang
 *  berbeda, gagal tertutup — tidak ditebak dari field lain. */
function ownerExactly(payload = {}, keys = [], actorId = null) {
  const me = intId(actorId);
  if (!me) return false;
  let owner = null;
  for (const k of keys) {
    if (!(k in payload) || payload[k] == null) continue;
    const id = intId(payload[k]);
    if (id == null) return false;
    if (owner != null && owner !== id) return false;
    owner = id;
  }
  return owner != null && owner === me;
}

/** Boleh tampil popup/riwayat/badge untuk role ini? */
function roleCanSee(role, type, payload = {}, actorId = null) {
  const r = normalizeRole(role);
  const cat = categoryOf(type, payload);
  if (r === 'admin') return true;
  // Absen: kepemilikan = employeeType + employeeId. ID yang sama
  // antar-peran (kasir #3 vs teknisi #3) tidak boleh saling bocor.
  // Payload lama tanpa employeeType = absen teknisi (satu-satunya
  // produsen sebelum kasir/kolektor ikut dinotifikasi).
  const empRaw44 = String(payload.employeeType ?? payload.employee_type ?? 'technician')
    .trim().toLowerCase().replace(/[\s-]+/g, '_');
  const empType = ({ teknisi: 'technician', tech: 'technician',
    kasir: 'cashier', kolektor: 'collector' })[empRaw44] || empRaw44; // Audit44 #10
  const empOwner = firstValidId(payload, ['employeeId','employee_id']);
  if (cat === 'absen') {
    const me = intId(actorId);
    if (r === 'tech') {
      // Audit 13 #14: owner kosong hanya boleh Admin (di atas).
      // Teknisi wajib employeeType=technician DAN employeeId sama
      // persis actor; payload tanpa owner tidak bocor ke semua teknisi.
      return empType === 'technician' && Boolean(me && empOwner && empOwner === me);
    }
    if (r === 'cashier') {
      return empType === 'cashier' && Boolean(me && empOwner && empOwner === me);
    }
    if (r === 'collector') {
      return empType === 'collector' && Boolean(me && empOwner && empOwner === me);
    }
    return false;
  }
  // Briefing per peran (Imam): teknisi hanya briefing teknisi
  // miliknya, seller hanya briefing seller miliknya; briefing
  // admin (bernominal) tidak bocor ke peran lain.
  if (cat === 'briefing') {
    const t = normalizeNotificationType(type);
    if (r === 'tech') {
      return /^briefing_(tech|teknisi)/.test(t) && ownerExactly(
        payload,
        ['technicianId', 'technician_id', 'techId', 'tech_id',
          'employeeId', 'employee_id'], actorId);
    }
    if (r === 'seller') {
      return /^briefing_seller/.test(t) && ownerExactly(
        payload,
        ['agentId', 'sellerId', 'agent_id', 'seller_id'], actorId);
    }
    return false;
  }
  if (cat === 'hourly_report') {
    // Report 1 jam: admin semua, teknisi hanya baris miliknya.
    if (r !== 'tech') return false;
    return /^(hourly_report_tech|laporan_jam_teknisi|laporan_jam_tech|report_jam_teknisi|report_jam_tech)(_|$)/.test(normalizeNotificationType(type)) && // Audit45 integrasi
      ownerExactly(payload,
        ['technicianId', 'technician_id', 'techId', 'tech_id',
          'employeeId', 'employee_id'], actorId);
  }
  if (r === 'tech') {
    if (!TECH_CATEGORIES.has(cat)) return false;
    if (normalizeNotificationType(type) === 'tech_daily_admin_report') return false;
    if (cat === 'laporan') {
      const owner = firstValidId(payload, ['technicianId','technician_id','techId','tech_id','employeeId','employee_id']);
      return Boolean(owner && intId(actorId) && owner === intId(actorId));
    }
    const me = intId(actorId);
    const t = normalizeNotificationType(type);
    // Audit39 #2: stock_transfer hanya pengirim + penerima
    // persis. Alias camel/snake yang hadir wajib sah dan
    // konsisten per sisi; rusak/konflik/kosong gagal tertutup.
    if (cat === 'stok_teknisi') {
      const side = (keys) => {
        let found = null;
        for (const k of keys) {
          if (!(k in payload) || payload[k] == null) continue;
          const id = intId(payload[k]);
          if (id == null) return null;
          if (found != null && found !== id) return null;
          found = id;
        }
        return found;
      };
      const from = side(['fromTechnicianId', 'from_technician_id']);
      const to = side(['toTechnicianId', 'to_technician_id']);
      return Boolean(me && from && to && (me === from || me === to));
    }
    if (cat === 'tugas' || cat === 'tiket') {
      // Audit39 #8: owner tiket konflik/rusak gagal tertutup
      // untuk SEMUA tipe tiket/tugas (cermin APK), bukan hanya
      // report_done/ticket_completed/ticket_status. Salinan
      // _admin/_customer bukan untuk teknisi.
      if (/_admin$|_customer$/.test(t)) return false;
      const ownerKeys = ['employeeId','technicianId','techId','technician_id','tech_id'];
      const ownerInvalid = ownerKeys.some(k =>
        k in payload && payload[k] != null && intId(payload[k]) == null);
      if (ownerInvalid) return false;
      const owners = [...new Set(ownerKeys
        .filter(k => k in payload && payload[k] != null)
        .map(k => intId(payload[k])))];
      if (owners.length > 1) return false;
      if (owners.length === 1) return Boolean(me && owners[0] === me);
      // Tanpa owner: selesai/penugasan/chat/rating ber-pemilik
      // gagal tertutup; status/terlambat hanya pool eksplisit;
      // tiket baru/pengingat grup = pool semua teknisi.
      if (['report_done', 'ticket_completed', 'ticket_assigned',
           'ticket_idle_reprimand',
           'ticket_chat', 'ticket_rating', 'ticket_rating_low',
           'ticket_cancelled', 'ticket_unassigned',
           'ticket_priority_changed', 'ticket_schedule_changed',
           'ticket_reopened', 'attendance_zombie',
           'laporan_selesai', 'tiket_selesai', 'tiket_ditugaskan']
          .includes(t)) return false; // Audit45 #10 + v187: kabar terdampak wajib pemilik eksplisit
      if (t === 'ticket_status' || t === 'ticket_overdue' ||
          t === 'tiket_status' || t === 'tiket_terlambat') {
        return flag44(payload.ticketPool) || flag44(payload.ticket_pool) ||
          flag44(payload.unassigned); // Audit44 #10
      }
      return true;
    }
    return true;
  }
  if (r === 'cashier') {
    // Penjualan voucher seller + nominalnya bukan urusan kasir,
    // termasuk baris lama bertipe payment.
    if (cat === 'voucher_sale' || isSellerVoucherSaleNotif(type, payload)) return false;
    return CASHIER_CATEGORIES.has(cat);
  }
  if (r === 'collector') {
    // Kolektor hanya setoran/pembayaran MILIKNYA (payload
    // collectorId/employeeId wajib sama); tanpa pemilik = tertutup.
    if (!COLLECTOR_CATEGORIES.has(cat)) return false;
    const me = intId(actorId);
    const owner = firstValidId(payload, ['collectorId','collector_id','employeeId','employee_id']);
    return Boolean(me && owner && owner === me);
  }
  if (r === 'seller') {
    const me = intId(actorId);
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
  const t = normalizeNotificationType(type);
  // Admin: brute-force/backup gagal/WA mati = kritis asli, layar
  // peringatan + tembus jam tenang, bukan badge diam.
  if (r === 'admin' && /^(login_failed|brute|security_alert|backup_failed|wa_down)/.test(t)) return true;
  const cat = categoryOf(type);
  if (cat !== 'gangguan' && cat !== 'darurat') return false;
  const sev = String(severity || '').trim().toLowerCase(); // Audit44 #10
  if (cat === 'darurat') return true;
  return ['critical', 'kritis', 'warning', 'peringatan',
      'darurat', 'urgent', 'tinggi', 'penting'].includes(sev) || // Audit45 #10
    /offline|down|outage|intrusion/.test(normalizeNotificationType(type));
}

// ── Jam tenang popup 21.00-06.00 WIB (sama waGuard) ────────────────────────────────
function jakartaParts(now = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(now));
    const get = (k) => Number(parts.find(p => p.type === k)?.value || 0);
    const pad = (n) => String(n).padStart(2, '0');
    return {
      year: get('year'), month: get('month'), day: get('day'),
      date: `${get('year')}-${pad(get('month'))}-${pad(get('day'))}`,
      hour: get('hour') % 24, minute: get('minute'), second: get('second')
    };
  } catch (_) {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    return {
      year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(),
      date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds()
    };
  }
}
function isQuietHours(now = Date.now()) {
  const { hour } = jakartaParts(now);
  return hour >= 21 || hour < 6;
}
/** Timestamp kapan popup normal boleh tampil lagi (06.00 WIB). */
function quietHoldUntil(now = Date.now()) {
  if (!isQuietHours(now)) return null;
  const { hour, minute, second } = jakartaParts(now);
  const minsToSix = hour >= 21
    ? (24 - hour + 6) * 60 - minute
    : (6 - hour) * 60 - minute;
  // Tepat 06.00.00.000 WIB: detik/milidetik sekarang tidak ikut terbawa.
  return now + minsToSix * 60 * 1000 - second * 1000 - (now % 1000);
}

// ── Deep link: ketuk popup membuka halaman terkait ──────────────────
function deepLinkFor(type, payload = {}, role = '') {
  const t = normalizeNotificationType(type);
  const cat = categoryOf(t, payload);
  const r = normalizeRole(role);
  const ticketId = firstValidId(payload, ['ticketId','ticket_id']);
  const invoiceId = firstValidId(payload, ['invoiceId','invoice_id']);
  const customerId = firstValidId(payload, ['customerId','customer_id']);
  const link = (route, webPath, params = {}) => ({ route, webPath, params });
  if (cat === 'tiket' || cat === 'tugas') {
    return ticketId
      ? link('ticket_detail', `/admin/tickets?ticket=${ticketId}`, { ticketId })
      : link('tickets', '/admin/tickets');
  }
  if (cat === 'darurat' || cat === 'gangguan') return link('monitoring', '/admin/monitoring');
  if (cat === 'absen') {
    // Admin membuka daftar absensi karyawan (bukan absensi kasir
    // sendiri); kasir/teknisi/kolektor membuka absensinya sendiri.
    // employeeType/Id diteruskan agar tujuan tepat orangnya.
    const empRaw44 = String(payload.employeeType ?? payload.employee_type ?? 'technician')
      .trim().toLowerCase().replace(/[\s-]+/g, '_');
    const empType = ({ teknisi: 'technician', tech: 'technician',
      kasir: 'cashier', kolektor: 'collector' })[empRaw44] || empRaw44; // Audit44 #10
    const empId = firstValidId(payload, ['employeeId','employee_id']);
    const params = { employeeType: empType, ...(empId ? { employeeId: empId } : {}) };
    return r === 'admin'
      ? link('attendance_admin', '/admin/attendance', params)
      : link('attendance', '/admin/attendance', params);
  }
  if (cat === 'setoran') return link('collector_payments', '/admin/collector-payments');
  if (cat === 'tagihan') {
    return invoiceId
      ? link('invoice_detail', `/admin/billing?invoice=${invoiceId}`, { invoiceId, ...(customerId ? { customerId } : {}) })
      : link('billing', '/admin/billing');
  }
  if (cat === 'pembayaran' || cat === 'pembayaran_pppoe') {
    if (r === 'seller') return link('agent_transactions', '/agent');
    return invoiceId
      ? link('invoice_detail', `/admin/billing?invoice=${invoiceId}`, { invoiceId, ...(customerId ? { customerId } : {}) })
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
  if (r === 'collector') return link('collector_home', '/collector');
  if (cat === 'stok_teknisi') {
    const stockTransferId = firstValidId(payload,
      ['stockTransferId', 'stock_transfer_id']);
    const params = stockTransferId ? { stockTransferId } : {};
    return r === 'tech'
      ? link('tech_stock_transfers', '/admin/technicians', params)
      : link('inventory', '/admin/inventory', params);
  }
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
  if (cat === 'hourly_report') {
    return r === 'tech' ? link('tickets', '/admin/tickets')
      : link('dashboard', '/admin');
  }
  if (cat === 'briefing') {
    if (r === 'seller') return link('agent_dashboard', '/agent');
    if (r === 'tech') return link('tickets', '/admin/tickets');
    return link('dashboard', '/admin');
  }
  // webPath wajib halaman manusia (panel GPS di /admin/technicians),
  // bukan endpoint JSON live-locations: klik notifikasi web dulu
  // mendarat di JSON mentah. Nama route APK tetap tech_live_locations.
  if (cat === 'monitoring_teknisi') return link('tech_live_locations', '/admin/technicians');
  return link('dashboard', '/admin');
}

// ── Bersihkan nominal untuk Teknisi ─────────────────────────────────
const MONEY_KEYS = /^([a-z]+_)?(amount|price|harga|balance|saldo|omzet|revenue|fee|profit|keuntungan|commission|komisi|nominal|income|expense|pengeluaran|pemasukan|unpaid|tunggakan|discount|diskon)(_[a-z]+)?$|^(total|grand_?total|total_?amount|amount_?paid|paid_?amount)$/i;
// Kunci rahasia luas (audit 14): accessToken, refresh_token,
// webhookSecret, gateway_secret, secretName AP, kataSandi, dst.
// Semua dibuang untuk non-admin; nama kunci yang mengandung unsur
// rahasia tidak pernah diteruskan ke teknisi/kasir/seller/kolektor.
const SECRET_KEYS = /(password|passwd|kata_?sandi|secret|token|api_?key|private_?key|credential|voucher_?code)/i;
// Audit44 #5: MAC semua format tidak tampil ke non-admin
// (colon/strip/titik Cisco/spasi/tanpa pemisah).
function scrubMacText44(text, bare12 = false) {
  // Audit45 #3: titik per pasangan + underscore sama scrub.
  return String(text || '')
    .replace(/(?<![0-9a-f])(?:[0-9a-f]{2}[:\-_.\/ ]){5}[0-9a-f]{2}(?![0-9a-f])/gi, '••:••:••:••:••:••')
    .replace(/(?<![0-9a-f])(?:[0-9a-f]{4}[._\-]){2}[0-9a-f]{4}(?![0-9a-f])/gi, '••:••:••:••:••:••')
    .replace(/\b0x[0-9a-f]{12}\b/gi, '••:••:••:••:••:••') // Audit46 #3
    // MAC polos 12 hex disamar, TETAPI nomor HP Indonesia 12 digit
    // (08xxxxxxxxxx) bukan MAC: teknisi/seller tetap butuh nomor
    // pelanggan di notifikasi (audit akhir v162).
    .replace(/\b[0-9a-f]{12}\b/gi, (m) =>
      /^08\d{10}$/.test(m) ? m : '••:••:••:••:••:••');
}
function scrubSecretText(text) {
  return scrubMacText44(String(text || ''))
    .replace(/\b(wifi_?password|ssid_?password|pppoe_?password|hotspot_?password|voucher_?password|password|passwd|secret|token)\s*[:=]\s*\S+/gi, '$1=•••')
    .replace(/\b(password|passwd|kata\s*sandi|sandi|secret|token|api\s*key|kunci\s*rahasia)(\s+(?:wifi|ssid|pppoe|hotspot|voucher|akses|access|login|gateway|webhook))?\s*[:=]?\s+\S+/gi, '$1$2 •••')
    .replace(/\b(access_?token|refresh_?token|auth_?token|webhook_?secret|gateway_?secret|client_?secret|api_?key|private_?key)\s*[:=]\s*\S+/gi, '$1=•••');
}
function scrubMoneyText(text) {
  return scrubMacText44(String(text || ''), true) // Audit44 #5
    // key=value / key: value nominal & rahasia (audit 13 #13):
    // balance=150000, total: 150.000, wifiPassword=rahasia, dst.
    .replace(/\b(balance(?:_?before|_?after)?|total(?:_?amount)?|grand_?total|harga|price|fee|admin_?fee|profit|keuntungan|komisi|commission|saldo|omzet|revenue|nominal|amount|income|expense|unpaid|tunggakan)\s*[:=]\s*(?:Rp\.?\s*)?[\d][\d.,]*(?:\s*(?:rb|k|ribu|juta))?/gi, '$1=•••')
    .replace(/\b(wifi_?password|ssid_?password|pppoe_?password|hotspot_?password|voucher_?password|password|passwd|secret|token)\s*[:=]\s*\S+/gi, '$1=•••')
    // "password wifi: abc", "kata sandi wifi abc", "token akses abc",
    // "api key: abc" — label rahasia + kata penjelas + nilai.
    .replace(/\b(password|passwd|kata\s*sandi|sandi|secret|token|api\s*key|kunci\s*rahasia)(\s+(?:wifi|ssid|pppoe|hotspot|voucher|akses|access|login|gateway|webhook))?\s*[:=]?\s+\S+/gi, '$1$2 •••')
    .replace(/\b(access_?token|refresh_?token|auth_?token|webhook_?secret|gateway_?secret|client_?secret|api_?key|private_?key)\s*[:=]\s*\S+/gi, '$1=•••')
    .replace(/\bIDR\s*[\d][\d.,]*/gi, 'IDR •••')
    .replace(/\b[\d][\d.,]*\s*IDR\b/gi, '••• IDR')
    .replace(/Rp\.?\s?[\d][\d.,]*(?:\s*(?:rb|k|ribu|juta))?/gi, 'Rp •••')
    // Bentuk ringkas 150rb / 150k / 1,5jt (bukan 150km dsb).
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:rb|jt)\b/gi, '•••')
    .replace(/\b\d+(?:[.,]\d+)?k\b/gi, '•••')
    .replace(/\b\d{1,3}(?:\.\d{3})+(?:,\d+)?(?:\s*rupiah)?\b/gi, '•••')
    .replace(/\b(nominal|omzet|saldo|harga|total(?:\s+tagihan)?|sebesar|tagihan|bayar|pembayaran|setoran|top\s?up|profit|fee|balance)\s*[:=]?\s*[\d][\d.,]*/gi, '$1 •••')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:ribu|juta)(?:\s*rupiah)?\b/gi, '••• rupiah')
    .replace(/\b(?:seratus|dua ratus|tiga ratus|empat ratus|lima ratus|enam ratus|tujuh ratus|delapan ratus|sembilan ratus|seribu|sejuta)(?:\s+\w+){0,4}?\s+(?:ribu|juta)\s+rupiah\b/gi, '••• rupiah')
    // Nominal polos tanpa Rp/titik ribuan (mis. "150000"): angka
    // >=5 digit bukan nomor tiket (#12345 dipertahankan).
    .replace(/(^|[^#\w])(\d{5,})(?=\b)/g, (m, pre, digits) =>
      /^08\d{7,13}$/.test(digits) ? m : pre + '•••'); // nomor HP bukan nominal
}
// Allowlist payload non-admin (audit 15): field tak dikenal
// (NIK/KK/DOB/koordinat pelanggan lain/dst) TIDAK diteruskan.
// Hanya field operasional yang memang dipakai APK per role.
const PAYLOAD_ALLOW = new Set([
  'id','payload','type','severity','category','title','body','speech','message','text',
  'ts','created_at','createdAt','updated_at','dedupeKey','collapseKey','eventKey',
  'ticketId','ticket_id','customerId','customer_id','invoiceId','invoice_id',
  'txId','tx_id','transactionId','transaction_id','agentId','sellerId','agent_id','seller_id',
  'employeeId','employee_id','employeeType','employee_type','technicianId','technician_id',
  'techId','tech_id','collectorId','collector_id','itemId','item_id','routerId','router_id',
  'customerName','customer_name','name','nama','phone','wa','whatsapp','address','alamat',
  'area','odp','odpName','pon','routerName','router','profile','packageName','package_name',
  'status','priority','subject','categoryName','count','totalCount','totalCustomers',
  'totalOnline','totalOffline','onlineCount','offlineCount','stock','stok','qty','quantity',
  'sellerVoucherSale','voucherSale','employeeName','technicianName','collectorName','agentName',
  'scheduled_at','scheduledAt','dueDate','due_date','period','month','year','username',
  'pppoeUsername','pppoe_username','ssid','rx','rxDbm','distance','duration','minutes','hours',
  'deepLink','route','webPath','params','groupId','group_id','batchId','batch_id',
  'checkIn','checkOut','check_in','check_out','lateMinutes','note','reason','source',
  'ticketPool','unassigned','fromStatus','toStatus',
  'stockTransferId','stock_transfer_id','fromTechnicianId',
  'from_technician_id','toTechnicianId','to_technician_id',
  'slotHour','date','slotName','slot','channel','tvActive','tv_active', // Audit46 #7
  'waitingMinutes','idleTier','tierHours','ageMinutes',
  // Identitas event monitoring (audit 28): Teknisi menerima
  // kejadian kritis yang sama lewat AdminNotifyPoller DAN
  // TechMonitorPoller; tanpa tiga field ini payload teknisi
  // terbuang sanitizer (Admin lolos tanpa sanitasi) sehingga
  // kunci klaim bersama tidak terbentuk dan popup/riwayat
  // dobel tergantung urutan poller. Baris gangguan sendiri
  // tetap hanya terlihat Admin/Teknisi (roleCanSee).
  'monitorEventId','monitorDedupeKey','monitorType',
  // ID event soundbox pembayaran: kunci klaim tepat-sekali antar
  // jalur notifikasi web vs soundbox, bukan data sensitif.
  'soundboxId'
]);
const PAYLOAD_MONEY_ALLOW = new Set([
  'amount','total','totalAmount','amountPaid','paidAmount','balance','saldo',
  'price','harga','fee','adminFee','commission','komisi','profit','keuntungan',
  'nominal','omzet','revenue','unpaid','tunggakan','discount','diskon',
  'balanceBefore','balanceAfter','balance_before','balance_after'
]);
const PAYLOAD_TECH_EXTRA = new Set(['latitude','longitude','lat','lng','locationName','mapUrl']);
function sanitizeForRole(role, notif) {
  const r = normalizeRole(role);
  const out = { ...notif, type: normalizeNotificationType(notif && notif.type),
    payload: { ...((notif && notif.payload) || {}) } };
  if (r === 'admin') return out;
  const allowed = (k) => PAYLOAD_ALLOW.has(k) ||
    (r !== 'tech' && PAYLOAD_MONEY_ALLOW.has(k)) ||
    (r === 'tech' && PAYLOAD_TECH_EXTRA.has(k));
  // Identitas monitoring bukan teks bebas (audit 28): dedupe
  // kejadian memuat timestamp/id (user_offline:<id>:<ts>,
  // router_down:<router>:<ts>) yang oleh scrub nominal teknisi
  // diubah jadi •••, sehingga kunci AdminNotify tidak lagi sama
  // dengan kunci TechMonitorPoller dan popup dobel. Field
  // identitas monitor + dedupe bentuk monitor:/monitor-user:
  // diteruskan persis; dedupe lain tetap di-scrub seperti biasa.
  const isMonitorIdentity = (k, v) => typeof v === 'string' && (
    k === 'monitorDedupeKey' || k === 'monitorType' ||
    (k === 'dedupeKey' && /^monitor(-user)?:/.test(v.trim())));
  const scrubKeys = (obj, depth, keyName = '') => {
    if (depth > 4) return undefined;
    if (Array.isArray(obj)) return obj.slice(0, 100).map(v => scrubKeys(v, depth + 1));
    if (typeof obj === 'string') {
      const cut = obj.slice(0, 2000);
      if (isMonitorIdentity(keyName, cut)) return cut;
      return r === 'tech' ? scrubMoneyText(cut) : scrubSecretText(cut);
    }
    if (!obj || typeof obj !== 'object') return obj;
    const clean = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEYS.test(k)) continue;
      if (r === 'tech' && MONEY_KEYS.test(k)) continue;
      if (!allowed(k)) continue; // allowlist: asing dibuang
      const val = scrubKeys(v, depth + 1, k);
      if (val !== undefined) clean[k] = val;
    }
    return clean;
  };
  const scrubbed = scrubKeys(out, 0) || {};
  scrubbed.payload = scrubbed.payload || {};
  // Rahasia dalam teks dibersihkan untuk SEMUA non-admin;
  // nominal hanya teknisi (kasir/seller/kolektor memang urusan uang).
  for (const f of ['title', 'body', 'speech']) {
    if (typeof scrubbed[f] === 'string') {
      scrubbed[f] = r === 'tech' ? scrubMoneyText(scrubbed[f]) : scrubSecretText(scrubbed[f]);
    }
  }
  return scrubbed;
}

/**
 * WA hanya daftar pilihan Imam. Konteks tambahan:
 * { tierHours } untuk ticket_age_reminder (WA hanya >1 hari),
 * { recipient: 'customer' } kejadian milik pelanggan/pendaftar.
 */
function waAllowed(type, context = {}) {
  const t = normalizeNotificationType(type);
  // Balasan bot / manual eksplisit / OTP: selalu boleh (dijaga waGuard).
  if (['reply', 'manual', 'otp'].includes(t)) return { allowed: true, reason: 'OTP/balasan bot/manual eksplisit' };
  if (/^attendance_|^absen/.test(t)) return { allowed: true, reason: 'absen' };
  if (/^ticket_|^report_done$|^tiket(_|$)|^laporan_selesai$/.test(t)) { // Audit45 #10
    if (t === 'ticket_age_reminder') {
      const tier = Number(context.tierHours);
      return tier >= 24
        ? { allowed: true, reason: 'darurat-4: tiket >1 hari 1x/tiket/hari' }
        : { allowed: false, reason: 'pengingat tiket <1 hari: Telegram + aplikasi saja' };
    }
    return { allowed: true, reason: 'tiket/laporan selesai' };
  }
  if (/^daily_report$|^tech_daily|^laporan/.test(t)) return { allowed: true, reason: 'laporan teknisi' };
  if (/^registration|^pendaftaran|^pelanggan_baru/.test(t)) return { allowed: true, reason: 'pendaftaran baru' }; // Audit45 #10
  if (t === 'seller_voucher_sale' || t === 'voucher_sale') {
    // Pengecualian Imam di pintu matriks: laporan ke admin hanya
    // Telegram + aplikasi; WA pembeli (recipient customer) tetap.
    const recip44 = String(context.recipient ?? context.recipientRole ??
        context.recipient_role ?? context.targetRole ?? '')
      .trim().toLowerCase().replace(/[\s-]+/g, '_');
    return ['customer', 'pelanggan', 'buyer', 'pembeli',
        'payment_customer'].includes(recip44)
      ? { allowed: true, reason: 'WA pembeli voucher seller' } // Audit44 #10
      : { allowed: false, reason: 'voucher terjual seller ke admin hanya Telegram + aplikasi, bukan WA' };
  }
  if (/^payment|^pembayaran|^seller_pppoe_payment$|^seller_topup$/.test(t)) { // Audit45 #10
    return { allowed: true, reason: 'pembayaran apa pun' };
  }
  if (/^brute|^login_failed$|^security_alert$/.test(t)) return { allowed: true, reason: 'brute-force' };
  if (/^briefing/.test(t) || t === 'morning_briefing') return { allowed: true, reason: 'briefing pagi/sore per peran' };
  if (/^broadcast/.test(t)) return { allowed: true, reason: 'BC tagihan' };
  if (/^isolir|^isolated$|^unisolated$/.test(t)) return { allowed: true, reason: 'isolir' };
  if (/^stock_critical|^stok_kritis/.test(t) || t === 'stock_report_new' || t === 'laporan_stok_baru') { // Audit45 #10
    return { allowed: true, reason: 'darurat-4: stok kritis/laporan stok verifikasi' };
  }
  if (t === 'ewallet_unmatched_summary') return { allowed: true, reason: 'darurat-4: e-wallet belum cocok menumpuk' };
  return { allowed: false, reason: 'di luar daftar WA Imam: Telegram + aplikasi saja' };
}

/** Timestamp kejadian (ms) dari bentuk server yang dikenal. */
function eventTsMs(notif = {}) {
  for (const k of ['createdTs', 'originalCreatedTs', 'created_ts',
    'ts', 'createdAt', 'created_at']) {
    const v = notif[k];
    if (v == null || v === '') continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return v < 1e12 ? v * 1000 : v;
    }
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
      const n = Number(v.trim());
      if (n > 0) return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(String(v));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Report 1 jam SEGAR (Audit33 #3, cermin APK): slot kerja
 * 07.00-20.00 WIB tanggal Jakarta hari ini, sekarang bukan jam
 * tenang, dan umur kejadian <30 menit (tanpa timestamp: umur
 * dari awal slot). Slot 20.00 yang baru sampai 21.30, report
 * basi berhari-hari, dan slot malam = riwayat/badge saja,
 * tidak popup/suara susulan.
 */
function hourlyReportFresh(notif = {}, now = Date.now()) {
  const payload = notif.payload || {};
  const slotRaw = payload.slotHour;
  const slot = (typeof slotRaw === 'number' ||
    (typeof slotRaw === 'string' && /^\d{1,2}$/.test(slotRaw.trim())))
    ? Number(slotRaw) : null;
  if (slot !== null && (!Number.isInteger(slot) || slot < 7 || slot > 20)) {
    return false;
  }
  const jp = jakartaParts(now);
  if (jp.hour < 7 || jp.hour > 20 || isQuietHours(now)) return false;
  const date = String(payload.date || '').trim();
  if (date && date !== jp.date) return false;
  if (slot !== null && (slot > jp.hour || slot < jp.hour - 1)) return false;
  const created = eventTsMs(notif);
  if (created !== null) {
    const age = now - created;
    return age >= -5 * 60 * 1000 && age < 30 * 60 * 1000;
  }
  if (slot === null) return false;
  // Tanpa timestamp kejadian: hanya slot jam ini, menit <30.
  return slot === jp.hour && jp.minute < 30;
}

/** Briefing segar untuk bunyi admin: umur <2 jam, bukan jam tenang. */
function briefingFresh(notif = {}, now = Date.now()) {
  if (isQuietHours(now)) return false;
  const created = eventTsMs(notif);
  if (created === null) return true; // baru dibuat jalur ini
  const age = now - created;
  return age >= -5 * 60 * 1000 && age < 2 * 60 * 60 * 1000;
}

/**
 * Ringkasan popup briefing khusus per peran (Audit33 #5):
 * angka kunci di baris pertama, bukan potongan 6 baris sapaan.
 * Admin nominal kunci; teknisi tiket+absensi TANPA nominal;
 * seller penjualan+saldo dirinya (data seller dari pemanggil,
 * query agent_id penerima). Belum terbaca ditulis jujur.
 */
function briefingPopupSummary(role, m = {}, seller = null,
    slotName = 'pagi') {
  const r = normalizeRole(role) ||
    String(role || '').toLowerCase();
  // Audit44 #8: angka ketat sama hourly report.
  // Audit45 #9: ribuan Indonesia sama hourly/daily report.
  const strict44 = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    const s = v.trim().replace(/^rp\.?\s*/i, '');
    if (/^[+-]?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
      return Number(s.replace(/\./g, '').replace(',', '.'));
    }
    return /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(s)
      ? Number(s.replace(',', '.')) : null;
  };
  const num = (v) => strict44(v) === null ? 'belum terbaca'
    : Number.isInteger(strict44(v))
      ? strict44(v).toLocaleString('id-ID')
      : String(strict44(v)).replace('.', ',');
  const rp = (v) => strict44(v) === null ? 'belum terbaca'
    : 'Rp ' + Math.round(strict44(v)).toLocaleString('id-ID');
  const inv = m.invoices || {};
  const vch = m.vouchers || {};
  const net = m.network || {};
  const cat = net.categories || {};
  const pppoe = cat.pppoeSecrets && cat.pppoeSecrets.online != null
    ? cat.pppoeSecrets.online : net.activePppoe;
  const ont = net.acsAvailable
    ? `${num(net.onlineAcs)}/${num(net.totalAcs)}` : 'belum terbaca';
  if (r === 'seller' || r === 'agent') {
    const d = seller || {};
    const sore = ['sore', 'sore hari', 'petang', 'evening', 'afternoon', '17:00', '17.00', 'jam 17.00', '17 sore'] // Audit45 #8
      .includes(String(slotName || '').trim().toLowerCase()); // Audit44 #7
    if (sore) return [
      `Voucher fisik yang aktif/login hari ini: ${num(d.physicalAvailable ? d.todayFisik : null)} voucher`,
      `Penjualan voucher aplikasi hari ini: ${num(d.todayApp !== undefined ? d.todayApp : d.todayCount)} voucher`,
      `Saldo aplikasi Kakak: ${rp(d.balance)}`,
      'Catatan: voucher fisik dihitung saat pembeli pertama login, bukan saat Kakak menjualnya.'
    ].join('\n');
    return [
      `Voucher fisik yang aktif/login kemarin: ${num(d.physicalAvailable ? d.yesterdayFisik : null)} voucher`,
      `Penjualan voucher aplikasi kemarin: ${num(d.yesterdayApp !== undefined ? d.yesterdayApp : d.yesterdayCount)} voucher`,
      `Saldo aplikasi Kakak: ${rp(d.balance)}`,
      'Catatan: voucher fisik dihitung saat pembeli pertama login, bukan saat Kakak menjualnya.'
    ].join('\n');
  }
  if (r === 'tech' || r === 'teknisi' || r === 'technician') {
    const att = m.attendanceToday;
    return [
      `🎫 Tiket aktif: ${num(m.tickets && m.tickets.openCount)} | Selesai kemarin: ${num(m.tickets && m.tickets.closedYesterday)}`,
      att ? `🕘 Absensi teknisi hari ini: ${num(att.total)} masuk | Sudah pulang ${num(att.done)}`
        : '🕘 Absensi teknisi hari ini: belum terbaca',
      `📡 PPPoE online: ${num(pppoe)} | ONT online: ${ont} | RX kritis/LOS segar: ${num(net.criticalCount)}`
    ].join('\n');
  }
  // Imam 26 Des: popup briefing admin sama WA — tunggakan
  // saja, pemasukan/omzet perusahaan dihapus total.
  return [
    `🧾 Tunggakan jatuh tempo: ${rp(inv.unpaid && inv.unpaid.total)} (${num(inv.unpaid && inv.unpaid.count)} tagihan)`,
    `🎫 Tiket aktif: ${num(m.tickets && m.tickets.openCount)} | Selesai kemarin: ${num(m.tickets && m.tickets.closedYesterday)}`,
    `📡 PPPoE online: ${num(pppoe)} | ONU: ${ont}`
  ].join('\n');
}

/** Jam kerja teknisi Imam 31 Des 2026: 07.00-21.00 WIB.
 *  Di jam ini tugas/tiket/absen/briefing teknisi WAJIB bunyi;
 *  saklar suara teknisi tidak berlaku (dicabut di APK).
 *  Jam tenang 21.00-06.00 non-kritis tetap senyap/ditunda,
 *  kritis tetap tembus seperti keputusan lama. */
function isTechWorkHours(now = Date.now()) {
  const { hour } = jakartaParts(now);
  return hour >= 7 && hour < 21;
}
const TECH_MANDATORY_SOUND_CATEGORIES =
  new Set(['tugas', 'tiket', 'absen', 'briefing']);
function techMandatorySound(role, type, payload = {}, now = Date.now()) {
  if (normalizeRole(role) !== 'tech') return false;
  if (!isTechWorkHours(now)) return false;
  const cat = categoryOf(type, payload);
  if (!TECH_MANDATORY_SOUND_CATEGORIES.has(cat)) return false;
  // Briefing hanya milik teknisi sendiri yang bunyi.
  if (cat === 'briefing' && !isOwnBriefingOrHourly('tech', type)) return false;
  return true;
}

/** Lengkapi notifikasi untuk dikirim ke role tertentu. */
function presentForRole(role, notif, actorId = null, now = Date.now()) {
  const r = normalizeRole(role);
  const clean = sanitizeForRole(r, notif);
  const category = categoryOf(clean.type, clean.payload);
  const deepLink = deepLinkFor(clean.type, clean.payload, r);
  const critical = isCriticalPopup(r, clean.type, clean.severity);
  const quietExempt = isQuietExemptType(clean.type);
  const quiet = isQuietHours(now);
  // Report 1 jam (Imam + Audit33 #2/#3): hanya yang SEGAR slot
  // 07.00-20.00 WIB popup heads-up+suara admin & teknisi; slot
  // malam/terlambat/basi senyap riwayat/badge saja, tidak
  // ditunda jadi popup pagi dan tidak bunyi di jam tenang.
  // TV NOC terbukti aktif (payload.tvActive dari poll TV segar,
  // Audit33 #12): popup admin tetap tampil, suara HP senyap
  // agar tidak dobel dengan ringkasan TV slot yang sama.
  const ownBriefingOrHourly = isOwnBriefingOrHourly(r, clean.type);
  const hourlyFresh = category === 'hourly_report' &&
    hourlyReportFresh(clean, now);
  // Audit46 #7: tv_active hanya menyenyapkan HP ADMIN
  // (TV NOC admin); teknisi tetap bunyi. Kurung eksplisit:
  // dulu precedence || menyenyapkan teknisi juga.
  const tvActive46 = Boolean(clean.payload &&
    (flag44(clean.payload.tvActive) || flag44(clean.payload.tv_active)));
  const hourlySound = hourlyFresh && ownBriefingOrHourly &&
    !(r === 'admin' && tvActive46);
  // Briefing admin segar jam kerja: pengecualian bunyi eksplisit.
  // Audit34 #1/#2: bunyi briefing admin HANYA salinan admin
  // sendiri; TV NOC terbukti aktif slot sama -> HP senyap
  // (popup tetap tampil), sama report 1 jam.
  const briefingAdminSound = r === 'admin' && ownBriefingOrHourly &&
    category === 'briefing' && briefingFresh(clean, now) &&
    !tvActive46; // Audit46 #7
  const entity = firstPriorityId(clean.payload, ['txId','ticketId','ticket_id','invoiceId','invoice_id','customerId','customer_id','agentId','sellerId','itemId','stockTransferId','stock_transfer_id']) || intId(clean.id) || '';
  const holdUntil = category === 'hourly_report' ? null
    : !critical && !quietExempt && quiet ? quietHoldUntil(now) : null;
  // Imam 31 Des: teknisi jam kerja 07.00-21.00 tugas/tiket/
  // absen/briefing miliknya wajib bunyi, tanpa kecuali saklar.
  const techMandatory = techMandatorySound(r, clean.type, clean.payload, now) &&
    !holdUntil;
  // Anomali teknisi 31 Des: notifikasi HP teknisi mati / aplikasi
  // teknisi lama tidak polling (force-stop) WAJIB kabari admin
  // popup + bunyi, bukan badge senyap. Jam tenang 21.00-06.00
  // tetap ditunda (holdUntil), bukan bunyi malam.
  const adminTechNotifAlert = r === 'admin' &&
    ['tech_notif_health', 'tech_notif_stale'].includes(clean.type);
  // Dedupe stabil per penjualan: satu tx voucher seller = satu
  // popup walau barisnya dibuat jalur berbeda/tipe lama payment.
  const stableDedupeKey = isSellerVoucherSaleNotif(clean.type, clean.payload, clean.dedupeKey) &&
      firstValidId(clean.payload, ['txId','tx_id','transactionId','transaction_id'])
    ? `seller-voucher-sale:${firstValidId(clean.payload, ['txId','tx_id','transactionId','transaction_id'])}`
    : (clean.dedupeKey || `notif:${clean.id}`);
  return {
    ...clean,
    category,
    role: r,
    deepLink,
    payload: { ...clean.payload, deepLink },
    popup: {
      critical,
      quietExempt,
      priority: critical ? 'critical'
        : (quietExempt || (hourlyFresh && ownBriefingOrHourly) ||
            briefingAdminSound || techMandatory || adminTechNotifAlert)
          ? 'high' : 'normal',
      techMandatorySound: techMandatory,
      // Admin popup kritis + briefing/report segar; info lain
      // badge/riwayat. Popup normal jam tenang DITUNDA
      // (show=false, deferred), bukan hilang: server menahan
      // cursor polling sampai pagi (listNotificationsPage),
      // badge/riwayat tetap masuk. Report basi tidak ditunda:
      // riwayat/badge saja (deferred=false di bawah).
      // Audit34 #1: briefing/report salinan peran lain untuk
      // admin (dan salinan bukan milik peran mana pun) tidak
      // pernah popup: badge/riwayat senyap saja.
      show: category === 'hourly_report'
        ? hourlyFresh && ownBriefingOrHourly
        : category === 'briefing'
          ? ownBriefingOrHourly && !holdUntil &&
            (r !== 'admin' || briefingFresh(clean, now) || !quiet)
          : (r === 'admin'
              ? (critical || quietExempt || adminTechNotifAlert)
              : true) &&
            !holdUntil,
      badgeOnly: category === 'hourly_report'
        ? !(hourlyFresh && ownBriefingOrHourly)
        : category === 'briefing'
          ? !ownBriefingOrHourly ||
            (r === 'admin' && !briefingFresh(clean, now) && quiet)
          : r === 'admin' && !critical && !quietExempt &&
            !adminTechNotifAlert,
      deferred: Boolean(holdUntil),
      // Bunyi satu jalur di APK (TTS atau ringtone): kritis +
      // pembayaran Kasir/Seller/Kolektor (saklar mereka tetap) +
      // report segar + briefing admin segar + teknisi jam kerja
      // wajib bunyi (saklar teknisi dicabut, Imam 31 Des).
      // Briefing seller popup senyap (bukan alarm).
      sound: category === 'hourly_report' ? hourlySound
        : briefingAdminSound || critical || quietExempt ||
          techMandatory || (adminTechNotifAlert && !holdUntil) ||
          (['cashier', 'seller', 'collector'].includes(r) &&
            category !== 'briefing'),
      quietHours: quiet,
      // Popup normal ditunda jam tenang; kritis gangguan tembus.
      holdUntil,
      dedupeKey: stableDedupeKey,
      collapseKey: `${category}:${clean.type}:${entity}`
    }
  };
}

/**
 * Presentasi WEB + NOC (bukan APK): di APK pembayaran admin bunyi
 * lewat jalur soundbox aplikasi, sedangkan popup matriks admin
 * untuk pembayaran badge-saja. Di web jalur soundbox terpisah dan
 * gampang terblokir autoplay, sehingga pembayaran lunas admin di
 * web/NOC tidak bunyi dan tidak popup (laporan Imam 25 Des 2026).
 * Khusus web: pembayaran admin popup + bunyi nama+nominal seperti
 * APK, tetap tunduk jam tenang 21.00-06.00 (ditunda, bukan bunyi
 * malam) dan klaim tepat-sekali antar jalur di klien. Peran lain
 * dan info admin lain tidak berubah; APK tidak berubah.
 */
const WEB_ADMIN_PAYMENT_CATEGORIES = new Set([
  'pembayaran', 'pembayaran_pppoe', 'voucher_sale', 'topup', 'setoran'
]);
/* Keputusan Imam 2026-12-25: admin web + NOC live semua kejadian
 * penting bunyi + Cindy bicara (pembayaran nama+nominal, gangguan,
 * tiket, darurat, keamanan, absen, stok, pendaftaran, tagihan/
 * isolir, briefing, laporan 1 jam ringkas, laporan, keuangan).
 * Info sistem biasa tetap badge/riwayat agar tidak berisik. */
const WEB_ADMIN_IMPORTANT_CATEGORIES = new Set([
  ...WEB_ADMIN_PAYMENT_CATEGORIES,
  'gangguan', 'darurat', 'tiket', 'tugas', 'keamanan', 'absen',
  'stok', 'stok_seller', 'stok_teknisi', 'pendaftaran', 'tagihan',
  'briefing', 'hourly_report', 'laporan', 'keuangan', 'saldo'
]);
function adjustWebPresented(role, presented) {
  if (!presented || typeof presented !== 'object') return presented;
  if (normalizeRole(role) !== 'admin') return presented;
  // Notifikasi HP teknisi mati / lama tidak polling: popup +
  // bunyi web admin juga (bukan badge senyap), jam tenang tetap
  // ditahan lewat holdUntil di bawah.
  const techNotifAlert = ['tech_notif_health', 'tech_notif_stale']
    .includes(normalizeNotificationType(presented.type));
  if (!techNotifAlert &&
      !WEB_ADMIN_IMPORTANT_CATEGORIES.has(presented.category)) return presented;
  const popup = presented.popup || {};
  if (popup.critical) return presented;
  const held = Boolean(popup.holdUntil);
  return {
    ...presented,
    popup: {
      ...popup,
      show: !held,
      badgeOnly: false,
      sound: !held && !popup.quietHours,
      priority: popup.priority === 'critical' ? 'critical' : 'high',
      webAdminPayment: true
    }
  };
}

module.exports = {
  normalizeRole, normalizeNotificationType, categoryOf, roleCanSee, isCriticalPopup,
  isQuietHours, quietHoldUntil, deepLinkFor, scrubMoneyText,
  sanitizeForRole, scrubSecretText, firstValidId, waAllowed, presentForRole, isSellerVoucherSaleNotif, intId,
  isQuietExemptType, QUIET_EXEMPT_TYPES, ownerExactly, flag44,
  hourlyReportFresh, briefingFresh, briefingPopupSummary, eventTsMs,
  isOwnBriefingOrHourly, isBriefingOrHourlyType,
  adjustWebPresented, WEB_ADMIN_PAYMENT_CATEGORIES, WEB_ADMIN_IMPORTANT_CATEGORIES,
  isTechWorkHours, techMandatorySound, TECH_MANDATORY_SOUND_CATEGORIES,
  TECH_CATEGORIES, CASHIER_CATEGORIES, SELLER_CATEGORIES, COLLECTOR_CATEGORIES
};
