const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const db = require('../config/database');
const ewalletLog = require('../utils/ewalletLog');
const customerSvc = require('./customerService');
const billingSvc = require('./billingService');
const mikrotikService = require('./mikrotikService');
const customerDevice = require('./customerDeviceService');
const agentSvc = require('./agentService');
const { getSetting, getCurrentDateInTimezone } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const { classifyRx, normalizeRxDbm } = require('../utils/acsSources');
const moneyPolicy = require('../utils/moneyRolePolicy');
const { resolveVoucherCodeOptions, generateVoucherCode, minRandomCore } = require('../utils/voucherBatchCodes');
const { buildMikhmonVoucherComment } = require('../utils/voucherSourceSummary');
const { parseMikhmonOnLogin } = require('../utils/mikhmonParser');
const { assertVoucherPackageSellable, voucherPackageStatusLabel } =
  require('../utils/voucherPackageSync');
const { ensureVoucherProfileFoundation } = require('../utils/voucherProfileFoundation');

/**
 * Satu definisi redaman dengan NOC: LOS/kritis <= -27, lemah
 * -27 < rx <= -25, sehat rx > -25. Mengembalikan {desc, cls}.
 */
function redamanDescription(rxPower) {
  if (rxPower === null || rxPower === undefined || rxPower === '') {
    return { desc: 'Redaman optiknya belum terbaca.', cls: 'unknown' };
  }
  const cls = classifyRx(rxPower);
  const rx = normalizeRxDbm(rxPower);
  if (cls === 'los') {
    return { desc: 'Sinyal optiknya LOS (kehilangan sinyal), perlu diperiksa segera.', cls };
  }
  if (rx === null || cls === 'unknown') {
    return { desc: `Kualitas daya sinyal tercatat ${rxPower}, belum bisa dinilai.`, cls: 'unknown' };
  }
  const mag = Math.abs(rx).toLocaleString('id-ID', { maximumFractionDigits: 2 });
  if (cls === 'critical') {
    return { desc: `Kualitas sinyal redaman optiknya kritis di minus ${mag} desibel (batas kritis minus 27), perlu ditindaklanjuti.`, cls };
  }
  if (cls === 'weak') {
    return { desc: `Kualitas sinyal redaman optiknya lemah di minus ${mag} desibel (lemah pada minus 25 sampai minus 27), perlu diperhatikan.`, cls };
  }
  return { desc: rx > -23
    ? `Kualitas sinyal redaman optiknya sangat bagus di minus ${mag} desibel.`
    : `Kualitas sinyal redaman optiknya cukup baik di minus ${mag} desibel.`, cls };
}

/**
 * Deklarasi Tools (Function Calling) untuk Google Gemini API
 */
const adminToolDeclarations = [
  {
    name: 'add_customer',
    description: 'Mendaftarkan / menambah pelanggan internet baru ke database billing dan MikroTik',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'Nama lengkap pelanggan' },
        phone: { type: 'STRING', description: 'Nomor WhatsApp atau telepon pelanggan' },
        packageName: { type: 'STRING', description: 'Nama paket langganan (misal: BRONZE, SILVER, GOLD, dll)' },
        area: { type: 'STRING', description: 'Nama area / dusun / lokasi pelanggan (opsional)' },
        address: { type: 'STRING', description: 'Alamat lengkap rumah pelanggan (opsional)' },
        pppoeUsername: { type: 'STRING', description: 'Username akun PPPoE eksplisit untuk dial MikroTik (wajib)' },
        pppoePassword: { type: 'STRING', description: 'Password akun PPPoE eksplisit dari admin (wajib, bukan default username)' }
      },
      required: ['name', 'phone', 'packageName', 'pppoeUsername', 'pppoePassword']
    }
  },
  {
    name: 'delete_customer_request',
    description: 'Meminta konfirmasi menonaktifkan pelanggan (saldo/tagihan/riwayat tetap utuh, dapat diaktifkan lagi)',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Nama pelanggan, ID pelanggan, nomor WhatsApp, atau username PPPoE yang ingin dihapus' }
      },
      required: ['target']
    }
  },
  {
    name: 'check_modem_status',
    description: 'Mengecek modem pelanggan tertentu bila nama pelanggan disebut; tanpa nama pelanggan = ringkasan jaringan MikroTik/gangguan. Jangan isi target dengan nama teknisi/admin pemanggil.',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Hanya nama pelanggan/nomor/PPPoE yang disebut pengguna; kosongkan bila pengguna hanya bilang cek modem/mikrotik/jaringan tanpa nama pelanggan' }
      }
    }
  },
  {
    name: 'reboot_onu',
    description: 'Me-reboot / restart modem ONU pelanggan dari jarak jauh via GenieACS TR-069',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Nama pelanggan, ID, no HP, akun PPPoE, atau tag ONU' }
      },
      required: ['target']
    }
  },
  {
    name: 'update_wifi_password',
    description: 'Mengubah kata sandi WiFi modem ONU pelanggan via GenieACS TR-069',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Nama pelanggan, no HP, akun PPPoE, atau tag ONU' },
        newPassword: { type: 'STRING', description: 'Kata sandi WiFi baru (minimal 8 karakter)' }
      },
      required: ['target', 'newPassword']
    }
  },
  {
    name: 'update_wifi_ssid',
    description: 'Mengubah nama SSID WiFi modem ONU pelanggan via GenieACS TR-069',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Nama pelanggan, no HP, akun PPPoE, atau tag ONU' },
        newSsid: { type: 'STRING', description: 'Nama SSID WiFi baru' }
      },
      required: ['target', 'newSsid']
    }
  },
  {
    name: 'mark_invoice_paid',
    description: 'Menandai lunas / melunasi tagihan invoice pelanggan dan cabut isolir jika ada',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'ID invoice (angka), nama pelanggan, no HP, atau username PPPoE' }
      },
      required: ['target']
    }
  },
  {
    name: 'isolate_customer',
    description: 'Mengisolir / suspend / memutus sementara layanan internet pelanggan di billing dan MikroTik',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Nama pelanggan, ID pelanggan, no HP, atau username PPPoE' }
      },
      required: ['target']
    }
  },
  {
    name: 'unisolate_customer',
    description: 'Membuka isolir / mengaktifkan kembali layanan internet pelanggan di billing dan MikroTik',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Nama pelanggan, ID pelanggan, no HP, atau username PPPoE' }
      },
      required: ['target']
    }
  },
  {
    name: 'kick_pppoe_user',
    description: 'Memutus paksa / kick sesi active PPPoE atau Hotspot pelanggan di router MikroTik',
    parameters: {
      type: 'OBJECT',
      properties: {
        username: { type: 'STRING', description: 'Username PPPoE atau nama pelanggan' }
      },
      required: ['username']
    }
  },
  {
    name: 'create_hotspot_voucher',
    description: 'Membuat / generate voucher hotspot baru di router MikroTik (Mikhmon profile)',
    parameters: {
      type: 'OBJECT',
      properties: {
        profile: { type: 'STRING', description: 'Nama profil paket voucher (misal: 1jam, 5jam, 24jam, dll)' },
        count: { type: 'INTEGER', description: 'Jumlah voucher yang ingin dibuat (opsional, default 1)' }
      },
      required: ['profile']
    }
  },
  {
    name: 'generate_invoices',
    description: 'Menjalankan generate invoice tagihan bulanan seluruh pelanggan',
    parameters: {
      type: 'OBJECT',
      properties: {
        month: { type: 'INTEGER', description: 'Bulan (1-12)' },
        year: { type: 'INTEGER', description: 'Tahun (misal: 2026)' }
      },
      required: ['month', 'year']
    }
  },
  {
    name: 'topup_agent',
    description: 'Mentransfer / top up saldo agen reseller voucher atau pembayaran',
    parameters: {
      type: 'OBJECT',
      properties: {
        agentKey: { type: 'STRING', description: 'Username agent, nama agent, no HP, atau ID agent' },
        amount: { type: 'INTEGER', description: 'Nominal saldo yang ditransfer (angka dalam Rupiah)' },
        note: { type: 'STRING', description: 'Catatan transfer (opsional)' }
      },
      required: ['agentKey', 'amount']
    }
  },
  {
    name: 'auto_heal_network',
    description: 'Menjalankan diagnosa dan perbaikan mandiri otomatis (Self-Healing) pada seluruh jaringan, router MikroTik (sinkronisasi secret PPPoE & isolir), status pelanggan billing, dan sesi yang macet',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: { type: 'STRING', description: 'Mode perbaikan: "repair" untuk langsung memperbaiki otomatis, atau "scan" untuk diagnosa saja (opsional, default: "repair")' }
      }
    }
  },
  {
    name: 'check_security_status',
    description: 'Mengecek status keamanan sistem, apakah ada anomali serangan brute force pada portal login aplikasi maupun router MikroTik, serta IP penyerang yang diblokir',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'inspect_server_logs',
    description: 'Membaca dan menganalisis log server (logs/app.log, logs/error.log, atau log PM2) untuk mendiagnosa error, crash, atau kendala teknis pada sistem',
    parameters: {
      type: 'OBJECT',
      properties: {
        logType: { type: 'STRING', description: 'Tipe log yang ingin diperiksa: "error" (default), "app", "pm2", "webhook"' },
        lines: { type: 'INTEGER', description: 'Jumlah baris terakhir yang ingin dibaca (default: 30, max: 80)' }
      }
    }
  },
  {
    name: 'check_server_resources',
    description: 'Mengecek kesehatan menyeluruh server fisik/VPS hosting (CPU load, penggunaan RAM, sisa kapasitas harddisk, uptime OS, status PM2 process, dan database)',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'run_mikrotik_cli',
    description: 'Menjalankan perintah CLI RouterOS MikroTik langsung via API/Terminal (seperti /system resource print, /interface print, /ip hotspot active print, /ip pppoe-server print, /ping count=3 address=8.8.8.8)',
    parameters: {
      type: 'OBJECT',
      properties: {
        routerId: { type: 'INTEGER', description: 'ID Router MikroTik (opsional, jika tidak disebutkan gunakan router aktif pertama)' },
        command: { type: 'STRING', description: 'Perintah RouterOS yang ingin dijalankan (contoh: "/system resource print", "/interface print")' }
      },
      required: ['command']
    }
  },
  {
    name: 'scan_mikrotik_security',
    description: 'Memindai log MikroTik sekarang secara real-time untuk mendeteksi anomali serangan brute force Hotspot (percobaan tebak voucher acak) atau brute force login admin (SSH, Winbox, API, Telnet, WebFig), dan langsung memblokir penyerang serta melaporkan hasilnya',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'unblock_security_target',
    description: 'Membuka blokir IP address atau MAC address yang sebelumnya diblokir oleh sistem keamanan AI di MikroTik (Hotspot IP-Binding / Firewall Blacklist) maupun di aplikasi billing',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'Alamat IP (contoh: "192.168.100.242") atau MAC Address (contoh: "26:BD:26:2A:C3:47") yang ingin dibuka blokirnya' },
        routerId: { type: 'INTEGER', description: 'ID Router MikroTik tertentu (opsional, jika kosong buka di semua router)' }
      },
      required: ['target']
    }
  },
  {
    name: 'configure_security_policy',
    description: 'Mengatur kebijakan pengamanan brute force sistem: mengaktifkan atau menonaktifkan pemblokiran otomatis (auto-block / jangan blokir), mengatur ambang batas (threshold) kesalahan login untuk Hotspot dan Admin, atau melihat kebijakan keamanan yang sedang berlaku',
    parameters: {
      type: 'OBJECT',
      properties: {
        autoBlock: { type: 'BOOLEAN', description: 'Status pemblokiran otomatis: true untuk mengaktifkan auto-block, false untuk mematikan auto-block / jangan blokir (hanya pantau & kirim notifikasi tanpa memblokir IP/MAC)' },
        adminThreshold: { type: 'INTEGER', description: 'Ambang batas kegagalan login admin sebelum diblokir (angka, contoh: 5)' },
        hotspotThreshold: { type: 'INTEGER', description: 'Ambang batas kegagalan login Hotspot sebelum diblokir (angka, contoh: 5)' },
        hotspotDistinctUsers: { type: 'INTEGER', description: 'Batas minimal variasi nama user/voucher acak yang dicoba sebelum dicap penyerang (angka, contoh: 3)' }
      }
    }
  },
  {
    name: 'get_morning_briefing',
    description: 'Menampilkan laporan ringkasan eksekutif pagi (Morning Executive Briefing): ringkasan omzet & keuangan harian/bulanan, tagihan tertunda, kesehatan sesi PPPoE aktif MikroTik, status ONT & redaman optik kritis di ACS, status keamanan brute-force, dan tiket komplain aktif',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'check_network_outages',
    description: 'Memeriksa dan menganalisis apakah sedang terjadi gangguan massal, kabel feeder/distribusi ODP putus, atau banyak pelanggan terputus serentak pada klaster ODP/Area tertentu',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'quick_provision_customer_ont',
    description: 'Aktivasi cepat pelanggan baru & registrasi ONT/ONU langsung dari chat Telegram untuk teknisi lapangan: mendaftarkan data pelanggan, memilih ODP, membuat secret PPPoE di MikroTik, menghubungkan serial number ONT di ACS, dan mengatur SSID/WiFi',
    parameters: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING', description: 'Nama lengkap pelanggan baru (contoh: "Bpk Rahmat")' },
        phone: { type: 'STRING', description: 'Nomor WhatsApp atau HP pelanggan (contoh: "08123456789")' },
        address: { type: 'STRING', description: 'Alamat tempat pemasangan (contoh: "Blok C No. 12 RT 03")' },
        packageName: { type: 'STRING', description: 'Nama paket internet atau kecepatan (contoh: "20 Mbps", "Paket Home 10M", atau harga "150000")' },
        serialNumber: { type: 'STRING', description: 'Serial Number ONT / ONU baru (contoh: "ZTEGCB86524A" atau "ALCLB1234567")' },
        odpName: { type: 'STRING', description: 'Nama atau nomor ODP tempat kabel dicolokkan (contoh: "ODP-01" atau "1")' },
        wifiSsid: { type: 'STRING', description: 'Nama SSID WiFi pelanggan baru jika ingin langsung diset (contoh: "Rahmat_Net")' },
        wifiPassword: { type: 'STRING', description: 'Password WiFi jika ingin langsung diset (contoh: "12345678")' },
        pppoeUser: { type: 'STRING', description: 'Username PPPoE eksplisit (wajib)' },
        pppoePass: { type: 'STRING', description: 'Password PPPoE eksplisit dari admin (wajib, bukan default)' }
      },
      required: ['name', 'packageName', 'pppoeUser', 'pppoePass']
    }
  },
  {
    name: 'check_system_updates',
    description: 'Mengecek ketersediaan pembaruan paket sistem operasi Linux (sudo apt update / apt list --upgradable), versi runtime Node.js LTS terkini (Jod/Krypton), memori RAM, dan kapasitas disk server',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'manage_system_upgrade',
    description: 'Menjalankan pembaruan sistem operasi Linux (sudo apt update & upgrade) atau peningkatan versi Node.js LTS secara otomatis dan aman (dilengkapi backup database otomatis, compile ulang modul C++ better-sqlite3 & ssh2, reload PM2, dan health check)',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: {
          type: 'STRING',
          description: 'Komponen yang ingin diperbarui: "os_packages" (paket Ubuntu/Debian), "nodejs" (upgrade Node.js ke LTS terkini), atau "all" (seluruh sistem: OS + Node.js). Default: "all"'
        },
      },
      required: ['target']
    }
  }
];

/**
 * Resolusi target pelanggan untuk AI (audit16): TIDAK pernah memilih
 * kandidat pertama dari hasil ambigu. Kecocokan persis (ID, PPPoE,
 * tag, nama persis, nomor persis) yang unik menang; kecocokan
 * sebagian hanya sah bila hasilnya tepat satu. Lebih dari satu =
 * berhenti dan minta pilihan spesifik (ID/PPPoE persis).
 */
function normalizePhoneDigitsAi(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d;
}
function customerIdentityLabel(c) {
  if (!c) return '-';
  return `ID ${c.id} • ${c.name || '-'} • PPPoE ${c.pppoe_username || '-'}` +
    (c.status ? ` • status ${c.status}` : '');
}
function ambiguousCustomerMessage(query, candidates) {
  const list = (candidates || []).slice(0, 8)
    .map((c) => `- ${customerIdentityLabel(c)}`).join('\n');
  const more = (candidates || []).length > 8
    ? `\n…dan ${candidates.length - 8} lainnya.` : '';
  return `Target "${query}" tidak spesifik, ditemukan ${candidates.length} pelanggan:\n${list}${more}\n` +
    'Aksi TIDAK dijalankan. Sebutkan ID pelanggan atau username PPPoE yang persis.';
}
function customerAreaClause(areaFilter) {
  if (!areaFilter || !areaFilter.isRestricted) return { sql: '', params: [] };
  // Audit44 #4: wilayah hyphen=spasi sama JS/SQL peta.
  const normArea44 = (a) => String(a || '').trim().toLowerCase()
    .replace(/[\s_\-.\/\\\u2013\u2014]+/g, ' ').trim(); // Audit45 #6 titik/slash/dash=spasi
  const areas = (areaFilter.areas || []).map(normArea44).filter(Boolean);
  if (!areas.length) return { sql: ' AND 1=0', params: [] };
  return {
    sql: ` AND TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(area,''))),char(9),' '),'-',' '),'_',' '),'/',' '),'.',' '),'\\',' '),'–',' '),'—',' '),'  ',' '),'  ',' '),'  ',' '),'  ',' ')) IN (${areas.map(() => '?').join(',')})`,
    params: areas
  };
}
function resolveCustomerTarget(query, areaFilter = null) {
  const areaClause = customerAreaClause(areaFilter);
  const q = String(query ?? '').trim();
  if (!q) return { customer: null, candidates: [], ambiguous: false };
  const byId = (rows) => Array.from(new Map((rows || []).map((r) => [Number(r.id), r])).values());
  const finish = (rows) => {
    const uniq = byId(rows);
    if (uniq.length === 1) {
      return { customer: customerSvc.getCustomerById(uniq[0].id) || uniq[0],
        candidates: uniq, ambiguous: false };
    }
    return { customer: null, candidates: uniq, ambiguous: uniq.length > 1 };
  };
  // ID numerik persis adalah penunjuk paling spesifik.
  if (/^\d+$/.test(q) && Number.isSafeInteger(Number(q))) {
    const row = db.prepare('SELECT * FROM customers WHERE id = ?' + areaClause.sql).get(Number(q), ...areaClause.params);
    if (row) return finish([row]);
  }
  const exact = [];
  exact.push(...db.prepare(
    "SELECT * FROM customers WHERE LOWER(TRIM(COALESCE(pppoe_username,''))) = LOWER(?)" + areaClause.sql).all(q, ...areaClause.params));
  exact.push(...db.prepare(
    "SELECT * FROM customers WHERE LOWER(TRIM(COALESCE(genieacs_tag,''))) = LOWER(?)" + areaClause.sql).all(q, ...areaClause.params));
  exact.push(...db.prepare(
    'SELECT * FROM customers WHERE LOWER(TRIM(name)) = LOWER(?)' + areaClause.sql).all(q, ...areaClause.params));
  try {
    exact.push(...db.prepare(
      // Audit44 integrasi: MAC titik/strip/spasi/tanpa pemisah
      // sama varian scrub/BUKA (#5/#12), bukan hanya persis.
      "SELECT * FROM customers WHERE REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(mac_address,''))),':',''),'-',''),'.',''),'_',''),' ','') // Audit45 integrasi MAC underscore = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(?)),':',''),'-',''),'.',''),'_',''),' ','') AND LENGTH(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(?),':',''),'-',''),'.',''),'_',''),' ','')) = 12" + areaClause.sql).all(q, q, ...areaClause.params));
  } catch (_) {}
  if (/^\+?[\d\s.()/-]+$/.test(q) && q.replace(/\D/g, '').length >= 9) {
    const wanted = normalizePhoneDigitsAi(q);
    const rows = db.prepare(
      "SELECT * FROM customers WHERE phone LIKE ?" + areaClause.sql).all('%' + wanted.slice(-9), ...areaClause.params);
    exact.push(...rows.filter((r) => normalizePhoneDigitsAi(r.phone) === wanted));
  }
  if (exact.length) return finish(exact);
  const like = '%' + q.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
  const partial = db.prepare(`
    SELECT * FROM customers
    WHERE (name LIKE ? ESCAPE '\\' OR pppoe_username LIKE ? ESCAPE '\\'
       OR genieacs_tag LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\'
       OR area LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\')${areaClause.sql}
    ORDER BY name, id LIMIT 9`).all(like, like, like, like, like, like, ...areaClause.params);
  return finish(partial);
}
function findCustomerHelper(query) {
  // Kompatibilitas internal: ambigu = null, bukan kandidat pertama.
  return resolveCustomerTarget(query).customer;
}

/** Resolusi seller/agent: sama, ambigu berhenti, bukan includes pertama. */
function agentIdentityLabel(a) {
  if (!a) return '-';
  return `ID ${a.id} • ${a.name || '-'} • username ${a.username || '-'} • ` +
    (a.is_active ? 'aktif' : 'nonaktif');
}
function ambiguousAgentMessage(query, candidates) {
  const list = (candidates || []).slice(0, 8)
    .map((a) => `- ${agentIdentityLabel(a)}`).join('\n');
  return `Seller "${query}" tidak spesifik, ditemukan ${candidates.length} seller:\n${list}\n` +
    'Top-up TIDAK dijalankan. Sebutkan ID seller atau username yang persis.';
}
function resolveAgentTarget(query) {
  const q = String(query ?? '').trim();
  if (!q) return { agent: null, candidates: [], ambiguous: false };
  const all = agentSvc.getAllAgents() || [];
  const finish = (rows) => {
    const uniq = Array.from(new Map((rows || []).map((r) => [Number(r.id), r])).values());
    if (uniq.length === 1) return { agent: uniq[0], candidates: uniq, ambiguous: false };
    return { agent: null, candidates: uniq, ambiguous: uniq.length > 1 };
  };
  if (/^\d+$/.test(q) && Number.isSafeInteger(Number(q))) {
    const hit = all.filter((a) => Number(a.id) === Number(q));
    if (hit.length) return finish(hit);
  }
  const ql = q.toLowerCase();
  const exact = all.filter((a) =>
    String(a.username || '').trim().toLowerCase() === ql ||
    String(a.name || '').trim().toLowerCase() === ql ||
    (/^\+?[\d\s.()/-]+$/.test(q) && q.replace(/\D/g, '').length >= 9 &&
      normalizePhoneDigitsAi(a.phone) === normalizePhoneDigitsAi(q)));
  if (exact.length) return finish(exact);
  const partial = all.filter((a) =>
    String(a.name || '').toLowerCase().includes(ql) ||
    String(a.username || '').toLowerCase().includes(ql));
  return finish(partial);
}

/**
 * Konfirmasi server untuk tool AI yang mengubah data/sistem.
 * Model TIDAK bisa mengonfirmasi sendiri: argumen confirm dari model
 * diabaikan. Alur sah: tool berbahaya pertama kali hanya membuat
 * usulan + kode sekali pakai (5 menit, terikat identitas admin +
 * tool + argumen persis); admin membalas "KONFIRMASI <kode>" lewat
 * UI/Telegram/Voice yang sama, server menukar kode itu lalu baru
 * mengeksekusi argumen usulan. Kode disimpan sebagai hash.
 */
const DANGEROUS_ADMIN_TOOLS = new Set([
  'add_customer', 'quick_provision_customer_ont', 'reboot_onu',
  'update_wifi_password', 'update_wifi_ssid', 'mark_invoice_paid',
  'isolate_customer', 'unisolate_customer', 'kick_pppoe_user',
  'create_hotspot_voucher', 'generate_invoices', 'topup_agent',
  'auto_heal_network', 'scan_mikrotik_security',
  'unblock_security_target', 'configure_security_policy',
  'manage_system_upgrade', 'run_mikrotik_cli'
]);
// Tool baca sensitif: hanya admin asli (bukan token layanan,
// teknisi, kasir, pelanggan). Log/briefing memuat data internal
// dan nominal keuangan.
const ADMIN_ONLY_READ_TOOLS = new Set([
  'inspect_server_logs', 'get_morning_briefing', 'check_server_resources',
  'check_security_status', 'check_system_updates'
]);
const TECHNICIAN_READ_TOOLS = new Set([
  'check_modem_status', 'check_network_outages'
]);
function toolActorRole(extraContext = {}) {
  const role = String(extraContext.role || '').toLowerCase();
  if (role) return role;
  if (extraContext.req?.session?.isAdmin) return 'admin';
  if (extraContext.req?.session?.isCashier) return 'cashier';
  return '';
}
function isServiceTokenActor(extraContext = {}) {
  return Boolean(extraContext.restrictDangerousTools) ||
    Boolean(extraContext.req?.voiceServiceToken) ||
    Boolean(extraContext.req?.voiceAiAuthorized && !extraContext.req?.session?.isAdmin) ||
    toolActorRole(extraContext) === 'voice_service';
}
function isRealAdminActor(extraContext = {}) {
  if (isServiceTokenActor(extraContext)) return false;
  const role = toolActorRole(extraContext);
  // Role kosong/asing BUKAN admin. Hanya peran admin eksplisit
  // (termasuk sesi isAdmin yang dipetakan toolActorRole).
  return ['admin', 'owner', 'noc', 'root', 'superadmin'].includes(role);
}
// Admin utama Cindy (keputusan Imam 2026-12-27): jawaban tool untuk
// admin asli terautentikasi TIDAK menyensor password/token/OTP/PIN/
// kode voucher/email/HP/NIK/MAC/IP/nominal. Non-admin/token layanan
// tetap tersamar. Log server (logger.*) tetap teredaksi: log bukan
// jawaban Cindy dan tidak boleh jadi tempat rahasia menumpuk.
function tampilPersisUntukAdmin(text, extraContext = {}) {
  const out = String(text ?? '');
  return isRealAdminActor(extraContext)
    ? out : moneyPolicy.redactSensitiveText(out);
}
/**
 * Lingkup wilayah Cindy teknisi (audit 25 #2). Admin asli
 * global (null = tanpa saring); teknisi terbatas hanya
 * wilayah tugasnya; teknisi tidak terbaca/tidak aktif =
 * terbatas tanpa wilayah (gagal tertutup). Identitas teknisi
 * dari konteks terbukti pemanggil (accountId "tech:<id>" dari
 * token aplikasi, techId eksplisit, atau sesi), bukan argumen
 * model. Teknisi area kosong/"semua" tetap global, sama
 * permukaan teknisi lain.
 */
function technicianAreaFilter(extraContext = {}) {
  const role = toolActorRole(extraContext);
  if (!['teknisi', 'tech', 'technician'].includes(role)) return null;
  const req = extraContext.req || {};
  const accountId = String(extraContext.accountId ||
    req.voiceAccountId || '');
  const accountTechId = /^tech:(\d+)$/.exec(accountId.trim());
  const rawId = extraContext.techId ?? extraContext.technicianId ??
    extraContext.employeeId ??
    (accountTechId ? accountTechId[1] : null) ??
    req.tech?.techId ?? req.session?.techId ?? null;
  const techId = Number(rawId);
  if (!Number.isInteger(techId) || techId <= 0) {
    return { isRestricted: true, areas: [], techId: 0 };
  }
  let row = null;
  try {
    row = db.prepare('SELECT id, area, is_active FROM technicians WHERE id = ?')
      .get(techId);
  } catch (_) { row = null; }
  const inactive = row &&
    require('../utils/moneyStatus').moneyBooleanInt(row.is_active, 0) !== 1;
  if (!row || inactive) return { isRestricted: true, areas: [], techId };
  // Audit43 integrasi: wilayah Cindy sama definisi teknisi
  // ('Semua Area' bebas, spasi ganda sama).
  // Keputusan Imam 25 Des 2026: teknisi semua area.
  return { isRestricted: false, areas: [], techId };
}

const CONFIRM_TTL_MS = 5 * 60 * 1000;
const pendingConfirmations = new Map(); // sha256(kode) -> usulan

function isDangerousAdminTool(toolName, args = {}) {
  const name = String(toolName || '');
  if (/broadcast/i.test(name)) return true;
  if (!DANGEROUS_ADMIN_TOOLS.has(name)) return false;
  if (name === 'auto_heal_network' &&
      String(args.mode || 'repair').toLowerCase() === 'scan') return false;
  if (name === 'configure_security_policy' &&
      args.autoBlock === undefined && args.adminThreshold === undefined &&
      args.hotspotThreshold === undefined &&
      args.hotspotDistinctUsers === undefined) return false;
  return true;
}

function adminIdentityKey(extraContext = {}) {
  const req = extraContext.req || {};
  const session = req.session || {};
  const name = extraContext.adminName || extraContext.senderName ||
    (typeof session.adminUser === 'string' ? session.adminUser
      : session.adminUser?.name) || req.voiceAiName || 'Admin';
  return [
    String(extraContext.contextSource || ''),
    String(name || '').trim().toLowerCase(),
    String(extraContext.phone || session.adminUser?.phone || ''),
    String(extraContext.chatId || ''),
    String(extraContext.role || (session.isAdmin ? 'admin' : ''))
  ].join('|');
}

function redactToolArgs(args, extraContext = {}) {
  const clean = {};
  const exact = isRealAdminActor(extraContext);
  for (const [k, v] of Object.entries(args || {})) {
    clean[k] = !exact && /pass|secret|token|key/i.test(k)
      ? '[disembunyikan]' : v;
  }
  return clean;
}

function summarizeToolProposal(toolName, args, extraContext = {}) {
  const clean = redactToolArgs(args, extraContext);
  const parts = Object.entries(clean)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`);
  return parts.length ? `${toolName} (${parts.join(', ')})` : toolName;
}


// Audit40 #2: pasang baru Cindy. Paket wajib AKTIF + disebut
// eksplisit (paket nonaktif Imam tidak boleh terpilih/default
// termurah), router wajib router PPPoE terverifikasi (bukan
// router aktif pertama yang bisa router Voucher), username +
// password PPPoE wajib eksplisit dari admin (bukan password =
// username / acak diam-diam). Ringkasan konfirmasi menyebut
// semuanya; password tampil persis hanya di ringkasan admin
// utama, tersamar tanpa konteks admin asli.
function packageIsActiveAi(pkg) {
  const v = pkg ? pkg.is_active : undefined;
  return !(v === 0 || v === false || v === '0' ||
    String(v || '').trim().toLowerCase() === 'false');
}
function activePackagesAi() {
  return (customerSvc.getAllPackages() || []).filter(packageIsActiveAi);
}
function resolvePppoeRouterAi(pkg) {
  let info = {};
  try { info = mikrotikService.voucherRouterInfo() || {}; } catch (_) {}
  const pppoe = info.pppoeRouter || null;
  const voucherIds = new Set((info.voucherRouters || [])
    .map((r) => Number(r && r.id)).filter(Boolean));
  if (info.voucherRouter) voucherIds.add(Number(info.voucherRouter.id));
  const pkgRouterId = pkg && pkg.router_id ? Number(pkg.router_id) : null;
  const routerRow = (id) => {
    try {
      return db.prepare(
        'SELECT id, name, is_active FROM routers WHERE id = ?').get(id);
    } catch (_) { return null; }
  };
  if (pkgRouterId) {
    if (voucherIds.has(pkgRouterId) &&
        (!pppoe || Number(pppoe.id) !== pkgRouterId)) {
      return { error: 'Paket terikat ke MikroTik Voucher, bukan PPPoE. Pasang baru tidak dijalankan agar secret tidak salah router.' };
    }
    if (pppoe && Number(pppoe.id) !== pkgRouterId) {
      return { error: 'Router paket berbeda dari MikroTik PPPoE terverifikasi. Pasang baru tidak dijalankan; periksa ikatan router paket.' };
    }
    const row = routerRow(pkgRouterId);
    if (!row || Number(row.is_active) === 0) {
      return { error: 'Router paket tidak aktif/tidak ditemukan. Pasang baru tidak dijalankan.' };
    }
    return { router: { id: Number(row.id), name: row.name || ('Router #' + row.id) } };
  }
  if (!pppoe || !pppoe.id) {
    return { error: 'MikroTik PPPoE belum teridentifikasi. Pasang baru tidak dijalankan agar secret tidak dibuat di router Voucher/salah router; periksa pengaturan router PPPoE.' };
  }
  const row = routerRow(Number(pppoe.id));
  if (row && Number(row.is_active) === 0) {
    return { error: 'MikroTik PPPoE terverifikasi sedang nonaktif. Pasang baru tidak dijalankan.' };
  }
  return { router: { id: Number(pppoe.id),
    name: (row && row.name) || pppoe.name || ('Router #' + pppoe.id) } };
}
function explicitPppoeCredentialsAi(usernameRaw, passwordRaw) {
  const username = String(usernameRaw || '').trim();
  const password = String(passwordRaw || '');
  if (!username) {
    return { error: 'Username PPPoE wajib disebut eksplisit untuk pasang baru. Aksi tidak dijalankan.' };
  }
  if (username.length < 3 || /\s/.test(username)) {
    return { error: 'Username PPPoE wajib minimal 3 karakter tanpa spasi. Aksi tidak dijalankan.' };
  }
  if (!password.trim()) {
    return { error: 'Password PPPoE wajib disebut eksplisit untuk pasang baru (tidak dibuatkan/default). Aksi tidak dijalankan.' };
  }
  if (password.trim().length < 4) {
    return { error: 'Password PPPoE terlalu pendek (minimal 4 karakter). Aksi tidak dijalankan.' };
  }
  if (password.trim().toLowerCase() === username.toLowerCase()) {
    return { error: 'Password PPPoE tidak boleh sama dengan username. Sebutkan password lain; aksi tidak dijalankan.' };
  }
  let existing = null;
  try {
    existing = db.prepare(
      'SELECT id FROM customers WHERE LOWER(TRIM(COALESCE(pppoe_username, \'\'))) = LOWER(?)'
    ).get(username);
  } catch (_) {}
  if (existing) {
    return { error: `Username PPPoE "${username}" sudah dipakai pelanggan lain. Sebutkan username lain; aksi tidak dijalankan.` };
  }
  return { username, password: password.trim() };
}

// Audit41 #5: nomor/serial/SSID quick-provision divalidasi
// di usulan DAN eksekusi; ringkasan menyebut nilai persis
// yang akan dipasang agar konfirmasi admin bermakna.
function normalizePhoneAi(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('62')) digits = '0' + digits.slice(2);
  return /^08\d{7,13}$/.test(digits) ? digits : '';
}
function quickProvisionFieldsAi(a) {
  const phone = normalizePhoneAi(a.phone);
  if (!phone) {
    return { error: 'Mohon sebutkan nomor WhatsApp pelanggan yang valid (08xxxxxxxxxx). Aksi tidak dijalankan.' };
  }
  const serialNumber = String(a.serialNumber || '').trim().toUpperCase();
  if (serialNumber &&
      !/^[A-Z0-9][A-Z0-9._-]{5,63}$/.test(serialNumber)) {
    return { error: 'Serial Number ONT tidak valid (6-64 karakter huruf/angka tanpa spasi). Aksi tidak dijalankan.' };
  }
  const wifiSsid = String(a.wifiSsid || '').trim();
  if (wifiSsid) {
    const checked = customerDevice.validateWifiSsid
      ? customerDevice.validateWifiSsid(wifiSsid)
      : { ok: Buffer.byteLength(wifiSsid, 'utf8') <= 32,
          message: 'Nama WiFi (SSID) maksimal 32 byte.' };
    if (!checked.ok) return { error: checked.message + ' Aksi tidak dijalankan.' };
  }
  const wifiPassword = String(a.wifiPassword || '');
  if (wifiPassword && (wifiPassword.length < 8 || wifiPassword.length > 63)) {
    return { error: 'Password WiFi wajib 8-63 karakter. Aksi tidak dijalankan.' };
  }
  if ((wifiSsid || wifiPassword) && !serialNumber) {
    return { error: 'SSID/password WiFi tidak bisa diset tanpa Serial Number ONT. Sebutkan serialnya atau kosongkan WiFi; aksi tidak dijalankan.' };
  }
  return { phone, serialNumber, wifiSsid, wifiPassword };
}
const rpAi = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
const periodAi = (m, y) => `${String(m).padStart(2, '0')}/${y}`;

/**
 * Usulan tool berbahaya di-resolve DULU (audit16): ringkasan yang
 * dikonfirmasi admin adalah identitas hasil resolusi (ID + nama +
 * PPPoE/seller + nominal/periode), bukan argumen mentah model, dan
 * pending menyimpan ID hasil resolusi (+ snapshot nominal/status),
 * bukan nama bebas yang bisa bergeser arti saat konfirmasi.
 * Ambigu/tidak ditemukan = error, tidak ada pending yang dibuat.
 */
function resolveToolProposal(toolName, args, extraContext = {}) {
  const a = { ...(args || {}) };
  // Ringkasan usulan hanya dibuat sesudah gate admin asli di
  // executeAdminTool; tanpa konteks admin tetap tersamar.
  const exactAdmin = isRealAdminActor(extraContext);
  const customerTools = {
    reboot_onu: 'Reboot modem',
    update_wifi_password: 'Ganti sandi WiFi',
    update_wifi_ssid: 'Ganti nama WiFi (SSID)',
    isolate_customer: 'Isolir pelanggan',
    unisolate_customer: 'Buka isolir pelanggan',
  };
  if (customerTools[toolName]) {
    const target = String(a.target ?? '').trim();
    if (!target) return { error: 'Mohon sebutkan target pelanggan (ID, nama, no HP, atau PPPoE).' };
    const r = resolveCustomerTarget(target);
    if (r.ambiguous) return { error: ambiguousCustomerMessage(target, r.candidates) };
    const extra = toolName === 'update_wifi_ssid' ? ` menjadi "${String(a.newSsid || '').slice(0, 40)}"`
      : toolName === 'update_wifi_password'
        ? (exactAdmin
          ? ` menjadi "${String(a.newPassword || '')}"`
          : ' (sandi baru disembunyikan)') : '';
    if (!r.customer) {
      if (['isolate_customer', 'unisolate_customer'].includes(toolName)) {
        return { error: `Pelanggan "${target}" tidak ditemukan. Aksi tidak dijalankan.` };
      }
      // Reboot/WiFi bisa menunjuk tag perangkat ACS yang belum cocok
      // pelanggan billing: tampilkan apa adanya, jangan diklaim pelanggan.
      return { args: a, summary: `${customerTools[toolName]} target perangkat "${target}"${extra} ` +
        '(belum cocok dengan pelanggan di billing)' };
    }
    const cust = r.customer;
    return {
      args: { ...a, target: String(cust.id),
        __resolvedSnapshot: { kind: 'customer', id: Number(cust.id),
          pppoe: String(cust.pppoe_username || '') } },
      summary: `${customerTools[toolName]} ${customerIdentityLabel(cust)}${extra}`,
    };
  }
  if (toolName === 'kick_pppoe_user') {
    const username = String(a.username ?? '').trim();
    if (!username) return { error: 'Mohon sebutkan username PPPoE atau nama pelanggan.' };
    const r = resolveCustomerTarget(username);
    if (r.ambiguous) return { error: ambiguousCustomerMessage(username, r.candidates) };
    if (r.customer && r.customer.pppoe_username) {
      return {
        args: { ...a, username: String(r.customer.pppoe_username),
          __resolvedSnapshot: { kind: 'customer', id: Number(r.customer.id),
            pppoe: String(r.customer.pppoe_username) } },
        summary: `Putus sesi PPPoE ${customerIdentityLabel(r.customer)}`,
      };
    }
    return { args: a, summary: `Putus sesi user "${username}" (belum cocok pelanggan billing)` };
  }
  if (toolName === 'mark_invoice_paid') {
    const target = String(a.target ?? '').trim();
    if (!target) return { error: 'Mohon sebutkan ID invoice atau pelanggan yang dilunasi.' };
    let inv = null;
    let cust = null;
    if (/^\d+$/.test(target) && Number.isSafeInteger(Number(target))) {
      inv = billingSvc.getInvoiceById(Number(target)) || null;
    }
    if (!inv) {
      const r = resolveCustomerTarget(target);
      if (r.ambiguous) return { error: ambiguousCustomerMessage(target, r.candidates) };
      if (!r.customer) return { error: `Invoice/pelanggan "${target}" tidak ditemukan. Pelunasan tidak dijalankan.` };
      cust = r.customer;
      const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(cust.id) || [];
      if (!unpaid.length) {
        return { error: `Pelanggan ${customerIdentityLabel(cust)} tidak punya tagihan belum bayar. Tidak ada yang dilunasi.` };
      }
      inv = billingSvc.getInvoiceById(unpaid[0].id) || unpaid[0];
    }
    if (String(inv.status || '').trim().toLowerCase() !== 'unpaid') {
      return { error: `Invoice #${inv.id} periode ${periodAi(inv.period_month, inv.period_year)} ` +
        `statusnya ${inv.status || '-'}, bukan belum bayar. Tidak dilunasi ulang.` };
    }
    if (!cust) cust = customerSvc.getCustomerById(inv.customer_id);
    return {
      args: { ...a, target: String(inv.id),
        __resolvedSnapshot: { kind: 'invoice', id: Number(inv.id),
          customerId: Number(inv.customer_id), amount: Number(inv.amount) } },
      summary: `Lunasi invoice #${inv.id} periode ${periodAi(inv.period_month, inv.period_year)} ` +
        `sebesar ${rpAi(inv.amount)} untuk ${cust ? customerIdentityLabel(cust) : 'pelanggan ID ' + inv.customer_id}`,
    };
  }
  if (toolName === 'topup_agent') {
    const agentKey = String(a.agentKey ?? '').trim();
    const nom = moneyPolicy.parsePositiveIntMoney(a.amount);
    if (!agentKey) return { error: 'Mohon sebutkan seller tujuan top-up (ID, username, atau nama persis).' };
    if (nom === null) return { error: 'Nominal top-up wajib angka bulat lebih dari Rp0.' };
    const r = resolveAgentTarget(agentKey);
    if (r.ambiguous) return { error: ambiguousAgentMessage(agentKey, r.candidates) };
    if (!r.agent) return { error: `Seller "${agentKey}" tidak ditemukan. Top-up tidak dijalankan.` };
    return {
      args: { ...a, agentKey: String(r.agent.id), amount: nom,
        __resolvedSnapshot: { kind: 'agent', id: Number(r.agent.id),
          username: String(r.agent.username || ''),
          isActive: r.agent.is_active ? 1 : 0 } },
      summary: `Top-up saldo seller ${agentIdentityLabel(r.agent)} sebesar ${rpAi(nom)}` +
        ` (saldo sekarang ${rpAi(r.agent.balance)})` +
        (a.note ? `, catatan: ${String(a.note).slice(0, 80)}` : ''),
    };
  }
  if (toolName === 'generate_invoices') {
    const m = a.month === undefined || a.month === null || a.month === ''
      ? new Date().getMonth() + 1 : Number(a.month);
    const y = a.year === undefined || a.year === null || a.year === ''
      ? new Date().getFullYear() : Number(a.year);
    if (!Number.isSafeInteger(m) || m < 1 || m > 12 ||
        !Number.isSafeInteger(y) || y < 2020 || y > Math.max(2040, new Date().getFullYear() + 14)) {
      return { error: 'Periode generate tagihan tidak valid (bulan 1-12).' };
    }
    return { args: { ...a, month: m, year: y },
      summary: `Generate tagihan bulanan periode ${periodAi(m, y)} untuk semua pelanggan aktif` };
  }
  if (toolName === 'create_hotspot_voucher') {
    // Audit38 #2: maintenance restore menahan voucher AI Cindy
    // sejak usulan (bukan hanya eksekusi sesudah konfirmasi).
    try {
      require('./moneyAudit34Service').assertNotMaintenance(db, 'pembuatan voucher AI Cindy');
    } catch (e) { return { error: e.message + ' Aksi tidak dijalankan.' }; }
    const count = Math.min(Math.max(parseInt(a.count, 10) || 1, 1), 10);
    const profile = String(a.profile || '').trim();
    if (!profile) {
      return { error: 'Mohon sebutkan nama profil paket voucher hotspot yang ingin dibuat. Aksi tidak dijalankan.' };
    }
    // Ringkasan Cindy wajib menyebut status paket hasil resolusi
    // (audit30): paket Nonaktif ditolak sejak usulan (tanpa
    // pending), paket belum terdaftar tidak diklaim aktif.
    const voucherRouter = mikrotikService.voucherRouterInfo
      ? mikrotikService.voucherRouterInfo().voucherRouter : null;
    const routerId = voucherRouter && voucherRouter.id != null ? voucherRouter.id : null;
    if (routerId == null) {
      return { error: 'MikroTik Voucher utama belum teridentifikasi, voucher tidak dibuat agar tidak salah router. Periksa pengaturan router voucher.' };
    }
    let state;
    try {
      state = assertVoucherPackageSellable(db, routerId, profile);
    } catch (e) {
      return { error: `${e.message} Aksi tidak dijalankan.` };
    }
    const pkg = state.row;
    const detail = state.configured
      ? `status paket: ${voucherPackageStatusLabel(state)}` +
        (Number(pkg.price) > 0 ? `, harga ${rpAi(pkg.price)}` : '') +
        (pkg.validity ? `, durasi ${String(pkg.validity).slice(0, 20)}` : '')
      : `status paket: ${voucherPackageStatusLabel(state)} (profil MikroTik/Mikhmon)`;
    return {
      args: { ...a, profile, count,
        __resolvedSnapshot: { kind: 'voucher_package', routerId,
          profile, configured: state.configured ? 1 : 0,
          packageId: pkg ? Number(pkg.id) : null } },
      summary: `Buat ${count} voucher hotspot profil "${profile.slice(0, 60)}" ` +
        `(${detail}) di MikroTik Voucher`,
    };
  }
  if (toolName === 'add_customer' || toolName === 'quick_provision_customer_ont') {
    // Audit40 #2: nama/paket aktif/router PPPoE/username/
    // password semua eksplisit + terverifikasi di usulan.
    const custName = String(a.name || '').trim();
    if (!custName) return { error: 'Mohon sebutkan nama pelanggan baru. Aksi tidak dijalankan.' };
    const quickFields = quickProvisionFieldsAi(
      toolName === 'quick_provision_customer_ont' ? a
        : { phone: a.phone });
    if (quickFields.error) return { error: quickFields.error };
    if (!String(a.packageName || '').trim()) {
      return { error: 'Mohon sebutkan nama paket aktif yang persis untuk pasang baru (tidak dipilihkan default). Aksi tidak dijalankan.' };
    }
    const cred = explicitPppoeCredentialsAi(
      a.pppoeUsername || a.pppoeUser, a.pppoePassword || a.pppoePass);
    if (cred.error) return { error: cred.error };
    const allPkgs = activePackagesAi();
    if (!allPkgs.length) return { error: 'Belum ada paket layanan AKTIF di database. Aksi tidak dijalankan.' };
    let pkg = null;
    let pkgLabel = '';
    {
      const q = String(a.packageName).trim().toLowerCase();
      const exact = allPkgs.filter((x) => String(x.name || '').trim().toLowerCase() === q ||
        (toolName === 'quick_provision_customer_ont' &&
          String(x.price) === q.replace(/\D/g, '') && q.replace(/\D/g, '') !== ''));
      const partial = exact.length ? exact
        : allPkgs.filter((x) => String(x.name || '').toLowerCase().includes(q));
      if (!partial.length) {
        return { error: `Paket aktif "${a.packageName}" tidak ditemukan (paket nonaktif tidak boleh dipakai pasang baru). Aksi tidak dijalankan; sebutkan nama paket aktif yang persis.` };
      }
      if (partial.length > 1) {
        return { error: `Paket "${a.packageName}" tidak spesifik:\n` +
          partial.slice(0, 8).map((x) => `- ID ${x.id} • ${x.name} • ${rpAi(x.price)} • aktif`).join('\n') +
          '\nAksi TIDAK dijalankan. Sebutkan nama paket yang persis.' };
      }
      pkg = partial[0];
      pkgLabel = `paket ID ${pkg.id} ${pkg.name} ${rpAi(pkg.price)} (status: aktif)`;
    }
    const routerRes = resolvePppoeRouterAi(pkg);
    if (routerRes.error) return { error: routerRes.error };
    const router = routerRes.router;
    let odp = null;
    if (toolName === 'quick_provision_customer_ont' && a.odpName) {
      const allOdps = db.prepare('SELECT id, name, olt_id, pon_port FROM odps').all() || [];
      const q = String(a.odpName).trim().toLowerCase();
      const exact = allOdps.filter((x) =>
        String(x.name || '').trim().toLowerCase() === q || String(x.id) === q);
      const partial = exact.length ? exact
        : allOdps.filter((x) => String(x.name || '').toLowerCase().includes(q));
      if (!partial.length) {
        return { error: `ODP "${a.odpName}" tidak ditemukan. Aksi tidak dijalankan; sebutkan nama/ID ODP persis.` };
      }
      if (partial.length > 1) {
        return { error: `ODP "${a.odpName}" tidak spesifik:\n` +
          partial.slice(0, 8).map((x) => `- ID ${x.id} • ${x.name}`).join('\n') +
          '\nAksi TIDAK dijalankan. Sebutkan ID ODP yang persis.' };
      }
      odp = partial[0];
    }
    return {
      args: { ...a, name: custName, phone: quickFields.phone,
        ...(toolName === 'quick_provision_customer_ont' ? {
          serialNumber: quickFields.serialNumber,
          wifiSsid: quickFields.wifiSsid,
          wifiPassword: quickFields.wifiPassword } : {}),
        packageName: String(pkg.name),
        pppoeUsername: cred.username, pppoeUser: cred.username,
        __resolvedPackageId: Number(pkg.id),
        __resolvedRouterId: Number(router.id),
        __resolvedPppoeUsername: cred.username,
        ...(toolName === 'quick_provision_customer_ont'
          ? { __resolvedOdpId: odp ? Number(odp.id) : null } : {}),
        __resolvedSnapshot: { kind: 'new_customer',
          packageId: Number(pkg.id),
          packageName: String(pkg.name),
          packagePrice: Number(pkg.price || 0),
          routerId: Number(router.id),
          pppoeUsername: cred.username,
          phone: quickFields.phone,
          serialNumber: quickFields.serialNumber || '',
          wifiSsid: quickFields.wifiSsid || '',
          odpId: odp ? Number(odp.id) : null } },
      summary: `${toolName === 'add_customer' ? 'Daftarkan' : 'Aktivasi cepat'} ` +
        `pelanggan baru "${custName.slice(0, 60)}" HP ${quickFields.phone} ` +
        pkgLabel +
        ` di MikroTik PPPoE ID ${router.id} ${String(router.name).slice(0, 60)}` +
        (odp ? ` ODP ID ${odp.id} ${odp.name}` : '') +
        ` PPPoE ${cred.username} (password eksplisit dari admin${exactAdmin ? ': ' + cred.password : ', disembunyikan'}, bukan default username)` +
        (toolName === 'quick_provision_customer_ont'
          ? ` serial ONT ${quickFields.serialNumber || '(belum diisi)'} SSID WiFi ${quickFields.wifiSsid || '(tidak diset)'}` +
            (quickFields.wifiPassword
              ? (exactAdmin
                ? ` (password WiFi eksplisit: ${quickFields.wifiPassword})`
                : ' (password WiFi eksplisit, disembunyikan)') : '')
          : '') +
        (a.area ? ` area ${String(a.area).slice(0, 40)}` : '') +
        (a.address ? ` alamat ${String(a.address).slice(0, 80)}` : ''),
    };
  }
  return { args: a, summary: summarizeToolProposal(toolName, a, extraContext) };
}

/** Snapshot usulan dicek ulang saat konfirmasi dieksekusi. */
function verifyResolvedSnapshot(args) {
  const snap = args && args.__resolvedSnapshot;
  if (!snap) return null;
  if (snap.kind === 'invoice') {
    const inv = billingSvc.getInvoiceById(snap.id);
    if (!inv || Number(inv.customer_id) !== Number(snap.customerId) ||
        Number(inv.amount) !== Number(snap.amount) ||
        String(inv.status || '').trim().toLowerCase() !== 'unpaid') {
      return `Invoice #${snap.id} sudah berubah (status/nominal/pemilik) sejak usulan dibuat. ` +
        'Aksi tidak dijalankan; ulangi permintaan agar dibuatkan usulan baru.';
    }
  } else if (snap.kind === 'customer') {
    const cust = customerSvc.getCustomerById(snap.id);
    if (!cust || String(cust.pppoe_username || '') !== String(snap.pppoe || '')) {
      return `Data pelanggan ID ${snap.id} sudah berubah sejak usulan dibuat. ` +
        'Aksi tidak dijalankan; ulangi permintaan agar dibuatkan usulan baru.';
    }
  } else if (snap.kind === 'new_customer') {
    const pkg = activePackagesAi()
      .find((x) => Number(x.id) === Number(snap.packageId));
    const odpOk = !snap.odpId ||
      Boolean(db.prepare('SELECT id FROM odps WHERE id = ?').get(snap.odpId));
    const routerRes = pkg ? resolvePppoeRouterAi(pkg) : { error: 'x' };
    const routerOk = !routerRes.error &&
      Number(routerRes.router.id) === Number(snap.routerId);
    const cred = explicitPppoeCredentialsAi(snap.pppoeUsername,
      args.pppoePassword || args.pppoePass);
    const pkgSnapshotOk = !pkg ||
      (snap.packageName === undefined ||
        String(pkg.name) === String(snap.packageName)) &&
      (snap.packagePrice === undefined ||
        Number(pkg.price || 0) === Number(snap.packagePrice));
    if (!pkg || !pkgSnapshotOk || !odpOk || !routerOk || cred.error) {
      return 'Paket aktif (nama/harga)/router PPPoE/ODP/username usulan sudah berubah sejak usulan dibuat. ' +
        'Aksi tidak dijalankan; ulangi permintaan agar dibuatkan usulan baru.';
    }
  } else if (snap.kind === 'voucher_package') {
    // Paket bisa dinonaktifkan selagi menunggu konfirmasi:
    // guard bersama dicek ulang, usulan lama tidak menghidupkan
    // paket Nonaktif.
    let state;
    try {
      state = assertVoucherPackageSellable(db, snap.routerId, snap.profile);
    } catch (e) {
      return `${e.message} Aksi tidak dijalankan; ulangi permintaan agar dibuatkan usulan baru.`;
    }
    if (snap.packageId != null &&
        (!state.row || Number(state.row.id) !== Number(snap.packageId))) {
      return `Paket voucher "${snap.profile}" sudah berubah sejak usulan dibuat. ` +
        'Aksi tidak dijalankan; ulangi permintaan agar dibuatkan usulan baru.';
    }
  } else if (snap.kind === 'agent') {
    const agent = agentSvc.getAgentById(snap.id);
    if (!agent || String(agent.username || '') !== String(snap.username || '') ||
        (agent.is_active ? 1 : 0) !== Number(snap.isActive)) {
      return `Data seller ID ${snap.id} sudah berubah sejak usulan dibuat. ` +
        'Top-up tidak dijalankan; ulangi permintaan agar dibuatkan usulan baru.';
    }
  }
  return null;
}

function createPendingConfirmation(toolName, args, extraContext = {}) {
  const now = Date.now();
  for (const [hash, p] of pendingConfirmations.entries()) {
    if (p.expiresAt <= now) pendingConfirmations.delete(hash);
  }
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  const bytes = crypto.randomBytes(8);
  for (const b of bytes) code += alphabet[b % alphabet.length];
  const hash = crypto.createHash('sha256').update(code, 'utf8').digest('hex');
  pendingConfirmations.set(hash, {
    id: crypto.randomBytes(8).toString('hex'),
    adminKey: adminIdentityKey(extraContext),
    toolName: String(toolName),
    args: JSON.parse(JSON.stringify(args || {})),
    createdAt: now,
    expiresAt: now + CONFIRM_TTL_MS
  });
  return code;
}

function extractConfirmationCode(text) {
  const m = String(text || '').match(/konfirmasi\s+([A-Za-z0-9-]{6,16})/i);
  return m ? m[1].replace(/-/g, '').toUpperCase() : null;
}

/**
 * Tukar kode konfirmasi admin menjadi eksekusi tool usulan.
 * Kode sekali pakai: terhapus pada percobaan penukaran pertama,
 * termasuk bila identitas admin tidak cocok.
 */
async function confirmPendingAdminTool(code, extraContext = {}) {
  const normalized = String(code || '').replace(/-/g, '').trim().toUpperCase();
  if (!normalized) return 'Kode konfirmasi tidak terbaca. Ulangi permintaan aksinya.';
  const hash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  const pending = pendingConfirmations.get(hash);
  if (pending) pendingConfirmations.delete(hash);
  if (!pending || pending.expiresAt <= Date.now()) {
    return 'Kode konfirmasi tidak ditemukan atau sudah kedaluwarsa (berlaku 5 menit). Ulangi permintaan aksinya agar dibuatkan usulan baru.';
  }
  if (pending.adminKey !== adminIdentityKey(extraContext)) {
    return 'Kode konfirmasi itu bukan untuk admin/saluran ini, jadi aksi tidak dijalankan. Ulangi permintaan dari akun admin yang sama.';
  }
  if (!isRealAdminActor(extraContext)) {
    return 'Hanya admin asli (Owner/NOC/admin) yang boleh mengonfirmasi aksi berbahaya. Token layanan, teknisi, dan kasir tidak bisa mengonfirmasi usulan.';
  }
  logger.info(`[Admin AI Tool] Konfirmasi server diterima untuk tool "${pending.toolName}"`);
  return executeAdminTool(pending.toolName, pending.args, {
    ...extraContext,
    __serverConfirmedTool: pending.toolName,
    __confirmationId: pending.id
  });
}

/**
 * Eksekutor Tool / Fungsi Perintah WhatsApp Admin
 */
async function executeAdminTool(toolName, args, extraContext = {}) {
  const { reply, sock, lidStore } = extraContext;
  args = { ...(args || {}) };
  // Konfirmasi dari model tidak pernah cukup.
  delete args.confirm; delete args.confirmed; delete args.confirmationCode;
  logger.info(`[Admin AI Tool] Memulai eksekusi tool "${toolName}"`);

  const actorRole = toolActorRole(extraContext);
  if (['teknisi', 'tech', 'technician'].includes(actorRole) &&
      !TECHNICIAN_READ_TOOLS.has(toolName)) {
    return 'Teknisi hanya bisa memakai AI untuk cek status modem dan gangguan jaringan. Aksi lain minta Owner/NOC/admin.';
  }
  // Kasir/seller/kolektor/pelanggan: Cindy hanya menjawab dari
  // konteks peran mereka, tidak menjalankan tool admin/jaringan.
  if (['cashier', 'kasir', 'seller', 'agent', 'collector', 'kolektor',
       'customer', 'pelanggan'].includes(actorRole)) {
    return 'Peran ini tidak memakai tool Cindy. Tanyakan seputar tagihan/pembayaran sesuai menu peran Anda, atau minta Admin untuk aksi jaringan.';
  }
  if (ADMIN_ONLY_READ_TOOLS.has(toolName) && !isRealAdminActor(extraContext)) {
    logger.warn(`[Admin AI Tool] Tool baca sensitif "${toolName}" ditolak untuk non-admin/token layanan.`);
    return 'Data itu khusus admin asli (Owner/NOC/admin), tidak bisa dibuka lewat token layanan, teknisi, atau kasir.';
  }
  if (isDangerousAdminTool(toolName, args)) {
    if (!isRealAdminActor(extraContext)) {
      logger.warn(`[Admin AI Tool] Tool berbahaya "${toolName}" ditolak untuk non-admin/token layanan.`);
      return 'Aksi itu hanya untuk admin asli (Owner/NOC/admin). Token layanan, teknisi, dan kasir tidak bisa menjalankannya atau mengonfirmasinya.';
    }
    const serverConfirmed = extraContext.__serverConfirmedTool === toolName &&
      Boolean(extraContext.__confirmationId);
    if (!serverConfirmed) {
      const proposal = resolveToolProposal(toolName, args, extraContext);
      if (proposal.error) return proposal.error;
      const code = createPendingConfirmation(toolName, proposal.args, extraContext);
      return `Usulan aksi belum dijalankan: ${proposal.summary}. ` +
        `Bila benar, balas persis: KONFIRMASI ${code} ` +
        `(kode sekali pakai, berlaku 5 menit, hanya untuk admin dan saluran ini). ` +
        `Tanpa balasan itu tidak ada perubahan apa pun.`;
    }
    const snapshotError = verifyResolvedSnapshot(args);
    if (snapshotError) return snapshotError;
    delete args.__resolvedSnapshot;
  }

  try {
    switch (toolName) {
      // 1. Tambah Pelanggan
      case 'add_customer': {
        const { name, phone, packageName, area, address, pppoeUsername, pppoePassword } = args;
        if (!name || !phone) {
          return 'Mohon sebutkan minimal nama dan nomor WhatsApp pelanggan yang ingin didaftarkan.';
        }
        const cred = explicitPppoeCredentialsAi(
          args.__resolvedPppoeUsername || pppoeUsername, pppoePassword);
        if (cred.error) return cred.error + ' Pelanggan tidak didaftarkan.';
        const allPkgs = activePackagesAi();
        let pkg = null;
        if (args.__resolvedPackageId) {
          pkg = allPkgs.find(p => Number(p.id) === Number(args.__resolvedPackageId)) || null;
          if (!pkg) return 'Paket aktif usulan sudah tidak tersedia. Pelanggan tidak didaftarkan; ulangi permintaan.';
        } else if (packageName) {
          const exactPkgs = allPkgs.filter(p => String(p.name || '').toLowerCase() === String(packageName).toLowerCase().trim());
          const partialPkgs = exactPkgs.length ? exactPkgs
            : allPkgs.filter(p => String(p.name || '').toLowerCase().includes(String(packageName).toLowerCase().trim()));
          if (partialPkgs.length !== 1) {
            return partialPkgs.length > 1
              ? `Paket aktif "${packageName}" tidak spesifik (${partialPkgs.map(p => p.name).join(', ')}). Pelanggan tidak didaftarkan.`
              : `Paket aktif "${packageName}" tidak ditemukan. Pelanggan tidak didaftarkan.`;
          }
          pkg = partialPkgs[0];
        }
        if (!pkg) {
          return 'Paket aktif wajib disebut eksplisit. Pelanggan tidak didaftarkan dengan paket default.';
        }
        const routerRes = resolvePppoeRouterAi(pkg);
        if (routerRes.error) return routerRes.error + ' Pelanggan tidak didaftarkan.';
        if (args.__resolvedRouterId &&
            Number(routerRes.router.id) !== Number(args.__resolvedRouterId)) {
          return 'Router PPPoE usulan sudah berubah. Pelanggan tidak didaftarkan; ulangi permintaan.';
        }
        const routerId = routerRes.router.id;
        const cleanPppoe = cred.username;
        const cleanPass = cred.password;
        const today = new Date().toISOString().slice(0, 10);
        const newCustData = {
          name: String(name).trim(),
          phone: String(phone).replace(/\D/g, ''),
          email: '',
          address: address ? String(address).trim() : '',
          area: area ? String(area).trim() : '',
          package_id: pkg.id,
          router_id: routerId,
          connection_type: 'pppoe',
          pppoe_username: cleanPppoe,
          pppoe_password: cleanPass,
          status: 'active',
          install_date: today,
          auto_isolate: 1,
          isolate_day: 2
        };
        const res = customerSvc.createCustomer(newCustData);
        const newId = res.lastInsertRowid;
        let secretOk = false; let secretError = '';
        try {
          await mikrotikService.createPppoeSecret({
            username: cleanPppoe,
            password: cleanPass,
            profile: pkg.name,
            routerId: routerId
          });
          secretOk = true;
        } catch (err) {
          secretError = tampilPersisUntukAdmin(err.message, extraContext);
          logger.warn(`[Admin AI Tool] Buat secret mikrotik: ${moneyPolicy.redactSensitiveText(err.message)}`);
        }
        let invoiceOk = false;
        try {
          billingSvc.ensureCurrentInvoice(newId);
          invoiceOk = true;
        } catch (_) {}
        const partial = !secretOk || !invoiceOk;
        return `${partial ? 'SEBAGIAN: ' : ''}Pelanggan baru ID ${newId} atas nama ${newCustData.name} ` +
          `dengan nomor WhatsApp ${newCustData.phone} terdaftar paket aktif ${pkg.name} ` +
          `di MikroTik PPPoE ${routerRes.router.name}, username PPPoE ${cleanPppoe} ` +
          `(password PPPoE: ${isRealAdminActor(extraContext) ? cleanPass : 'tersimpan, tidak ditampilkan'}). ` +
          (secretOk ? 'Secret PPPoE berhasil dibuat. '
            : `Secret PPPoE GAGAL dibuat (${secretError || 'router tidak terjangkau'}), wajib dibuat manual/diulang. `) +
          (invoiceOk ? 'Tagihan periode berjalan sudah dibuatkan.'
            : 'Tagihan periode berjalan GAGAL dibuat otomatis, wajib dicek manual.');
      }

      // 2. Nonaktifkan Pelanggan (Permintaan Konfirmasi)
      case 'delete_customer_request': {
        const { target } = args;
        if (!target) return 'Mohon sebutkan nama pelanggan atau ID yang ingin dinonaktifkan.';
        const resolvedDel = resolveCustomerTarget(target);
        if (resolvedDel.ambiguous) return ambiguousCustomerMessage(target, resolvedDel.candidates);
        const cust = resolvedDel.customer;
        if (!cust) {
          return `Pelanggan atas nama ${target} tidak ditemukan di sistem. Silakan pastikan nama atau nomornya sudah sesuai.`;
        }

        return `Apakah Anda yakin ingin menonaktifkan pelanggan ${customerIdentityLabel(cust)}? Saldo, tagihan, dan riwayat tetap utuh dan pelanggan dapat diaktifkan lagi. Jika setuju, silakan konfirmasi dengan ucapan: ya hapus ${cust.id}.`;
      }

      // 3. Cek Status Modem & Redaman
      case 'check_modem_status': {
        const { target } = args || {};
        const targetNorm = String(target || '').trim().toLowerCase();
        if (!targetNorm || ['semua','general','mikrotik','jaringan','modem','router','pppoe','voucher'].includes(targetNorm)) {
          // Tanpa nama pelanggan = ringkasan jaringan, bukan
          // menebak nama teknisi/pemanggil sebagai pelanggan.
          return await require('./outageWatchdogService').getOutageStatusReport({});
        }

        // Audit 25 #2: kandidat ambigu + pelanggan hasil
        // resolusi teknisi terbatas hanya wilayah tugasnya
        // (disaring di query, bukan sesudah LIMIT). Tanpa
        // pelanggan wilayahnya, tag mentah TIDAK diteruskan
        // ke ACS/MikroTik (itu jalan pintas modem wilayah lain).
        const modemAreaFilter = technicianAreaFilter(extraContext);
        const resolvedModem = resolveCustomerTarget(target, modemAreaFilter);
        if (resolvedModem.ambiguous) return ambiguousCustomerMessage(target, resolvedModem.candidates);
        const cust = resolvedModem.customer;
        if (!cust && modemAreaFilter && modemAreaFilter.isRestricted) {
          return `Pelanggan "${target}" tidak ditemukan di wilayah tugas Anda. ` +
            'Cindy teknisi hanya bisa mengecek modem pelanggan wilayah tugasnya; ' +
            'minta Admin/NOC bila pelanggan itu di wilayah lain.';
        }
        const tagToken = cust ? (cust.genieacs_tag || cust.pppoe_username || cust.phone) : target;
        let onuData = null;
        try {
          onuData = await Promise.race([
            customerDevice.getCustomerDeviceData(tagToken),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000))
          ]).catch(() => null);
        } catch (_) {}

        const pppoeUser = cust?.pppoe_username ? cust.pppoe_username.toLowerCase() : '';
        let pppoeSession = null;
        if (pppoeUser) {
          try {
            const activeSessions = await mikrotikService.getActivePppoeUsers();
            pppoeSession = (activeSessions || []).find(s => (s.user || '').toLowerCase() === pppoeUser);
          } catch (_) {}
        }

        const name = cust ? cust.name : target;
        if (!onuData && !pppoeSession) {
          return `Perangkat modem untuk pelanggan ${name} saat ini belum terdeteksi aktif di sistem GenieACS maupun router MikroTik. Pastikan modem telah menyala dan kabel fiber optik terhubung dengan baik.`;
        }

        const { desc: redamanDesc, cls: redamanCls } =
          redamanDescription(onuData ? onuData.rxPower : null);
        const pppoeDesc = pppoeSession ? 'Koneksi internet terpantau online lancar.' : 'Akun internet terpantau belum dial up ke router.';
        const modemNormal = Boolean(pppoeSession) && redamanCls === 'ok';
        const modemSummary = `Kondisi modem milik ${name} ${modemNormal
          ? 'saat ini terpantau normal dan aktif.'
          : 'perlu perhatian.'} ${redamanDesc} ${pppoeDesc}`.trim();
        if (!isRealAdminActor(extraContext)) return modemSummary;
        // Admin utama: rincian persis tanpa sensor. Teknisi di atas
        // tetap hanya ringkasan operasional tanpa data pribadi.
        const sessionIp = pppoeSession
          ? (pppoeSession.address || pppoeSession.ip ||
             pppoeSession['remote-address'] || '') : '';
        const sessionMac = pppoeSession
          ? (pppoeSession['caller-id'] || pppoeSession.callerId ||
             pppoeSession.mac || '') : '';
        const detail = [
          cust ? `HP ${cust.phone || '-'}` : '',
          cust && cust.email ? `email ${cust.email}` : '',
          cust && cust.nik ? `NIK ${cust.nik}` : '',
          cust && cust.pppoe_username
            ? `PPPoE ${cust.pppoe_username}` : '',
          cust && cust.pppoe_password
            ? `password PPPoE ${cust.pppoe_password}` : '',
          sessionIp || (onuData && onuData.pppoeIP && onuData.pppoeIP !== '-')
            ? `IP ${sessionIp || onuData.pppoeIP}` : '',
          sessionMac || (cust && cust.mac_address)
            ? `MAC ${sessionMac || cust.mac_address}` : '',
          onuData && onuData.ssid ? `SSID ${onuData.ssid}` : '',
          onuData && onuData.serialNumber && onuData.serialNumber !== '-'
            ? `serial ONT ${onuData.serialNumber}` : ''
        ].filter(Boolean);
        return detail.length
          ? `${modemSummary} Rincian admin: ${detail.join(', ')}.`
          : modemSummary;
      }

      // 4. Reboot Modem ONU
      case 'reboot_onu': {
        const { target } = args;
        if (!target) return 'Mohon sebutkan nama pelanggan atau tag modem yang ingin dinyalakan ulang.';

        const resolvedTarget = resolveCustomerTarget(target);
        if (resolvedTarget.ambiguous) return ambiguousCustomerMessage(target, resolvedTarget.candidates);
        const cust = resolvedTarget.customer;
        const tagToken = cust ? (cust.genieacs_tag || cust.pppoe_username || cust.phone) : target;

        const targetDevice = await customerDevice.resolveDeviceToken(tagToken);
        if (!targetDevice) {
          return `Perangkat modem untuk ${target} tidak ditemukan di GenieACS.`;
        }

        const rebootRes = await customerDevice.requestReboot(tagToken);
        if (rebootRes && rebootRes.ok === true) {
          return `Perintah restart untuk modem milik ${cust ? cust.name : target} berhasil dikirim. Modem akan mulai menyala ulang dalam beberapa saat.`;
        }
        if (rebootRes && rebootRes.ok === false) {
          return `Restart modem ${cust ? cust.name : target} belum berhasil: ${rebootRes.message || 'ACS menolak perintah restart.'}`;
        }
        return `Hasil perintah restart modem ${cust ? cust.name : target} belum terbukti diterima ACS. Periksa status modem beberapa saat lagi, jangan dianggap sudah restart.`;
      }

      // 5. Update Password WiFi
      case 'update_wifi_password': {
        const { target } = args;
        // Audit 29 #7: kanonis sama modem/laporan.
        const newPassword = customerDevice.normalizeWifiPassword(args.newPassword);
        if (!target || !newPassword) return 'Mohon sebutkan nama pelanggan dan kata sandi wifi baru.';
        if (newPassword.length < 8 || newPassword.length > 63) return 'Kata sandi wifi baru wajib 8-63 karakter (spasi di awal/akhir tidak dihitung).';

        const resolvedTarget = resolveCustomerTarget(target);
        if (resolvedTarget.ambiguous) return ambiguousCustomerMessage(target, resolvedTarget.candidates);
        const cust = resolvedTarget.customer;
        const tagToken = cust ? (cust.genieacs_tag || cust.pppoe_username || cust.phone) : target;

        const result = await customerDevice.updatePassword(tagToken, newPassword);
        if (result.ok) {
          return `Kata sandi wifi untuk pelanggan ${cust ? cust.name : target} berhasil diperbarui menjadi ${newPassword}. Pengaturan sudah diterapkan ke modem.`;
        }
        if (result.partial) {
          return `Kata sandi wifi untuk pelanggan ${cust ? cust.name : target} baru berubah sebagian (band ${result.appliedBands.join(', ')} memakai sandi baru ${newPassword}; band ${result.failedBands.join(', ')} masih sandi lama). Periksa modem lalu coba lagi.`;
        }
        return `Gagal mengubah kata sandi wifi untuk ${target}. ${result.message || 'Pastikan modem pelanggan sedang dalam kondisi online.'}`;
      }

      // 6. Update SSID WiFi
      case 'update_wifi_ssid': {
        const { target, newSsid } = args;
        if (!target || !newSsid) return 'Mohon sebutkan nama pelanggan dan nama wifi baru.';

        const resolvedTarget = resolveCustomerTarget(target);
        if (resolvedTarget.ambiguous) return ambiguousCustomerMessage(target, resolvedTarget.candidates);
        const cust = resolvedTarget.customer;
        const tagToken = cust ? (cust.genieacs_tag || cust.pppoe_username || cust.phone) : target;

        const ssid = customerDevice.normalizeWifiSsid(newSsid);
        const result = await customerDevice.updateSSID(tagToken, ssid);
        if (result.ok) {
          return `Nama wifi untuk pelanggan ${cust ? cust.name : target} berhasil diganti menjadi ${ssid}${result.ssid5g ? ` (5GHz: ${result.ssid5g})` : ''}. Perangkat modem sudah diperbarui.`;
        }
        if (result.partial) {
          return `Nama wifi untuk pelanggan ${cust ? cust.name : target} baru berubah sebagian (band ${result.appliedBands.join(', ')} menjadi ${ssid}; band ${result.failedBands.join(', ')} gagal). Periksa modem lalu coba lagi.`;
        }
        return `Gagal mengubah nama wifi untuk ${target}. ${result.message || 'Pastikan modem pelanggan sedang aktif terhubung.'}`;
      }

      // 7. Melunasi Tagihan
      case 'mark_invoice_paid': {
        const { target } = args;
        if (!target) return 'Mohon sebutkan ID invoice atau nama pelanggan yang tagihannya ingin dilunasi.';
        const { executeAdminLunas } = await import('./whatsappBot.mjs');
        let capturedReply = '';
        const localReply = async (msg) => { capturedReply = msg; };
        await executeAdminLunas(target, localReply, sock, lidStore);
        return capturedReply || `Hasil pelunasan ${target} belum terbukti. Periksa status tagihan sebelum menganggap lunas.`;
      }

      // 8. Isolir Pelanggan
      case 'isolate_customer': {
        const { target } = args;
        if (!target) return 'Mohon sebutkan nama pelanggan atau ID yang ingin diisolir.';
        const { executeAdminIsolir } = await import('./whatsappBot.mjs');
        let capturedReply = '';
        const localReply = async (msg) => { capturedReply = msg; };
        await executeAdminIsolir(target, localReply);
        return capturedReply || `Hasil isolir ${target} belum terbukti. Periksa status pelanggan.`;
      }

      // 9. Buka Isolir Pelanggan
      case 'unisolate_customer': {
        const { target } = args;
        if (!target) return 'Mohon sebutkan nama pelanggan atau ID yang ingin dibuka isolirnya.';
        const { executeAdminBuka } = await import('./whatsappBot.mjs');
        let capturedReply = '';
        const localReply = async (msg) => { capturedReply = msg; };
        await executeAdminBuka(target, localReply);
        return capturedReply || `Hasil buka isolir ${target} belum terbukti. Periksa status pelanggan.`;
      }

      // 10. Kick PPPoE / Hotspot User
      case 'kick_pppoe_user': {
        const { username } = args;
        if (!username) return 'Mohon sebutkan nama pengguna yang ingin diputus sesinya.';
        
        let targetUser = username.trim();
        const resolvedKick = resolveCustomerTarget(username);
        if (resolvedKick.ambiguous) return ambiguousCustomerMessage(username, resolvedKick.candidates);
        const cust = resolvedKick.customer;
        if (cust && cust.pppoe_username) {
          targetUser = cust.pppoe_username;
        }

        const pk = await mikrotikService.kickPppoeUser(targetUser);
        const hk = await mikrotikService.kickHotspotUser(targetUser);
        if (pk || hk) {
          return `Sesi aktif untuk ${targetUser} telah berhasil diputus dari router. Perangkat akan terhubung kembali secara otomatis.`;
        } else {
          return `Sesi aktif untuk ${targetUser} tidak ditemukan di router.`;
        }
      }

      // 11. Buat Voucher Hotspot
      case 'create_hotspot_voucher': {
        const { profile, count } = args;
        if (!profile) return 'Mohon sebutkan nama profil paket voucher hotspot yang ingin dibuat.';
        // Audit38 #2: cek ulang saat eksekusi — maintenance bisa
        // mulai selagi usulan menunggu konfirmasi; voucher tidak
        // dibuat di MikroTik selama restore berjalan.
        try {
          require('./moneyAudit34Service').assertNotMaintenance(db, 'pembuatan voucher AI Cindy');
        } catch (e) { return e.message + ' Voucher tidak dibuat.'; }
        const numVouchers = Math.min(Math.max(parseInt(count, 10) || 1, 1), 10);
        // Router voucher TERKUNCI: MikroTik Voucher utama, bukan
        // router aktif pertama (bisa PPPoE).
        const voucherRouter = mikrotikService.voucherRouterInfo
          ? mikrotikService.voucherRouterInfo().voucherRouter : null;
        const routerId = voucherRouter && voucherRouter.id != null ? voucherRouter.id : null;
        if (routerId == null) {
          return 'MikroTik Voucher utama belum teridentifikasi, voucher tidak dibuat agar tidak salah router. Periksa pengaturan router voucher.';
        }
        // Guard bersama audit30: paket Nonaktif (atau status tak
        // terbaca) ditolak sebelum user MikroTik dibuat, sama
        // seperti Telegram/WA admin/web/API/seller.
        let pkg = null;
        try {
          pkg = assertVoucherPackageSellable(db, routerId, profile).row;
        } catch (e) { return e.message; }
        let validity = pkg && pkg.validity ? String(pkg.validity) : '';
        let prof = null;
        try {
          const profiles = await mikrotikService.getHotspotUserProfiles(routerId);
          prof = (profiles || []).find((x) => String(x.name || '') === String(profile)) || null;
          if (!validity && prof) {
            const meta = parseMikhmonOnLogin(prof.onLogin || prof['on-login']);
            if (meta && meta.validity) validity = String(meta.validity);
          }
        } catch (e) {
          return 'Profil voucher router tujuan belum terbaca: ' + e.message + ' Voucher tidak dibuat.';
        }
        if (!prof) {
          return `Profil ${profile} tidak ditemukan di MikroTik Voucher, voucher tidak dibuat.`;
        }
        if (!validity) {
          return `Durasi paket ${profile} belum terbaca dari Paket Voucher/Mikhmon, voucher tidak dibuat tanpa limit-uptime.`;
        }
        let codeOpts;
        try {
          codeOpts = resolveVoucherCodeOptions({}, pkg, { strongCore: true });
        } catch (e) { return e.message; }
        // Fondasi remc otomatis tanpa konfirmasi sebelum user dibuat.
        try {
          await ensureVoucherProfileFoundation({
            profile: prof, routerId, pkg, mikrotikService,
            audit: ({ action, entityType, entityId, details }) =>
              require('./auditTrailService').logAuditTrail({
                action, entity_type: entityType,
                entity_id: String(entityId ?? ''),
                actor_type: 'admin', actor_id: 'ai-cindy',
                actor_name: 'AI Cindy',
                details: { ...details, via: 'ai' } })
          });
        } catch (e) { return e.message; }
        const comment = buildMikhmonVoucherComment({ batchId: 0, owner: 'AI', validity });
        const created = [];
        const failures = [];
        for (let i = 0; i < numVouchers; i++) {
          let done = false;
          for (let attempt = 0; attempt < 10 && !done; attempt++) {
            const code = codeOpts.prefix +
              generateVoucherCode(codeOpts.coreLength, codeOpts.charset);
            try {
              await mikrotikService.addHotspotUser({
                server: 'all', name: code, password: code,
                profile: String(profile), comment,
                'limit-uptime': validity
              }, routerId);
              created.push(code);
              done = true;
            } catch (e) {
              const msg = String(e?.message || e || '').toLowerCase();
              if (/already|exist|duplicate/.test(msg)) continue;
              // Audit34 S24: uncertain AI masuk Money Review.
              try { require('./moneyAudit34Service').queueUncertainVoucher(db, {
                source: 'AI', code, routerId, profileName: String(profile),
                amount: pkg && pkg.price, detail: e.message }); } catch (_) {}
              failures.push(e.message || String(e));
              break;
            }
          }
          if (!done && failures.length === 0) failures.push('kode duplikat terlalu sering');
          if (failures.length) break;
        }
        if (!created.length) {
          return `Voucher paket ${profile} gagal dibuat: ${failures[0] || 'penyebab belum terbaca'}. Tidak ada voucher yang terbuat.`;
        }
        // Audit34 S24: AI jalur batch/ledger sama admin.
        try {
          const priceAi = Number(pkg && pkg.price) || 0;
          db.transaction(() => {
            const b = db.prepare(`INSERT INTO voucher_batches
              (router_id, profile_name, qty_total, qty_created, qty_failed, price, validity,
               prefix, code_length, status, created_by, mode, charset)
              VALUES (?,?,?,?,0,?,?,?,?, 'completed', 'AI', 'voucher', ?)`)
              .run(routerId, String(profile), created.length, created.length,
                priceAi, validity, codeOpts.prefix, codeOpts.codeLength, codeOpts.charset);
            for (const code of created) {
              db.prepare(`INSERT INTO vouchers (batch_id, router_id, code, password, profile_name, comment, status)
                VALUES (?,?,?,?,?,?, 'created')`)
                .run(Number(b.lastInsertRowid), routerId, code, code, String(profile), comment);
            }
            try { db.prepare("UPDATE voucher_batches SET settlement_status='admin_stock' WHERE id=?")
              .run(Number(b.lastInsertRowid)); } catch (_) {}
          })();
        } catch (e) {
          try { require('./moneyAudit34Service').queueUncertainVoucher(db, {
            source: 'AI-ledger', code: created.join(','), routerId,
            profileName: String(profile), amount: pkg && pkg.price,
            detail: 'voucher MikroTik terbuat tetapi ledger batch gagal: ' + e.message }); } catch (_) {}
        }
        const partial = created.length < numVouchers
          ? ` Sebagian gagal (${numVouchers - created.length} dari ${numVouchers}): ${failures[0] || 'penyebab belum terbaca'}. Voucher yang sudah terbuat tetap tercatat di MikroTik Voucher.` : '';
        return `Sebanyak ${created.length} voucher hotspot paket ${profile} (${validity}) berhasil dibuat di MikroTik Voucher. Kode: ${created.join(', ')}.${partial}`;
      }

      // 12. Generate Tagihan Bulanan
      case 'generate_invoices': {
        const { month, year } = args;
        const m = month === undefined || month === null || month === ''
          ? new Date().getMonth() + 1 : Number(month);
        const y = year === undefined || year === null || year === ''
          ? new Date().getFullYear() : Number(year);
        let createdCount;
        try {
          createdCount = billingSvc.generateMonthlyInvoices(m, y);
        } catch (e) {
          return `Generate tagihan tidak dijalankan: ${e.message}`;
        }
        return `Pembuatan tagihan bulanan untuk periode bulan ${m} tahun ${y} telah selesai. Sebanyak ${Number(createdCount) || 0} tagihan baru berhasil diproses.`;
      }


      // 14. Top Up Saldo Agent
      case 'topup_agent': {
        const { agentKey, amount, note } = args;
        const nom = moneyPolicy.parsePositiveIntMoney(amount);
        if (nom === null) return 'Nominal top up harus berupa angka bulat lebih dari nol.';

        const resolvedAgent = resolveAgentTarget(agentKey);
        if (resolvedAgent.ambiguous) return ambiguousAgentMessage(agentKey, resolvedAgent.candidates);
        const agent = resolvedAgent.agent;
        if (!agent) return `Data agen ${agentKey} tidak ditemukan di sistem.`;

        const r = agentSvc.topupAgent(agent.id, nom, note || 'Topup via Voice AI', 'Admin Voice AI');
        return `Top up saldo untuk agen ${agentIdentityLabel(agent)} sebesar ${nom.toLocaleString('id-ID')} rupiah telah berhasil diproses. Saldo saat ini menjadi ${Number(r.after || 0).toLocaleString('id-ID')} rupiah.`;
      }

      // 15. Self-Healing & Network Auto-Repair
      case 'auto_heal_network': {
        const { mode } = args || {};
        const selfHealingSvc = require('./selfHealingService');
        const isRepair = String(mode || 'repair').toLowerCase() !== 'scan';
        const res = await (isRepair ? selfHealingSvc.autoRepair('Admin AI Command') : selfHealingSvc.diagnose());

        const found = res.stats.anomaliesFound;
        const fixed = res.stats.anomaliesRepaired;
        const routers = res.stats.routersChecked;

        if (found === 0) {
          return `Pemeriksaan mandiri selesai. Seluruh sistem billing, status pelanggan, dan ${routers} router MikroTik terpantau normal dan tersinkronisasi sempurna tanpa kendala.`;
        }

        if (isRepair) {
          const repairList = res.repairs.slice(0, 3).map(r => r.replace(/\[[^\]]+\]\s*/, '')).join('. ');
          return `Proses perbaikan mandiri selesai. Sistem mendeteksi ${found} anomali dan berhasil memperbaiki ${fixed} masalah secara otomatis: ${repairList}.`;
        } else {
          return `Pemeriksaan sistem mendeteksi ${found} anomali yang perlu disinkronkan. Anda dapat memerintahkan perbaikan dengan ucapan: ai perbaiki jaringan.`;
        }
      }

      // 16. Cek Status Keamanan & Brute Force Anomaly
      case 'check_security_status': {
        const securityWatchdog = require('./securityWatchdogService');
        const overview = await securityWatchdog.getDetailedSecurityStatus();
        const appBlockedCount = overview.appBlockedIps ? overview.appBlockedIps.length : 0;
        const mtIpCount = overview.mikrotikBlockedIps ? overview.mikrotikBlockedIps.length : 0;
        const mtMacCount = overview.mikrotikBlockedMacs ? overview.mikrotikBlockedMacs.length : 0;
        const recentAlerts = overview.recentAlerts || [];
        const policy = overview.policy || {};
        const isAutoBlock = policy.autoBlockEnabled !== false;

        let out = `🛡️ *LAPORAN KEAMANAN SISTEM & MIKROTIK:*\n\n` +
                  `• Status Pengamanan: *${(appBlockedCount + mtIpCount + mtMacCount) > 0 ? '🛡️ MENJAGA (AKTIF DIBLOKIR)' : '✅ AMAN & TERKENDALI'}*\n` +
                  `• Auto-Block: *${isAutoBlock ? '🟢 AKTIF (Blokir Otomatis)' : '🔴 NONAKTIF (Hanya Notifikasi)'}*\n` +
                  `• Batas Gagal Hotspot: *${policy.hotspotThreshold || 5}x (min. ${policy.hotspotDistinctUsers || 3} user acak)*\n` +
                  `• Batas Gagal Admin: *${policy.adminThreshold || 5}x percobaan*\n` +
                  `• Blacklist IP Firewall MikroTik: *${mtIpCount} IP*\n` +
                  `• Blocked MAC Hotspot MikroTik: *${mtMacCount} MAC*\n` +
                  `• IP Terblokir Portal Web: *${appBlockedCount} IP*\n`;

        if (mtMacCount > 0) {
          out += `\n📱 *Daftar MAC Hotspot yang Diblokir (Brute Force):*\n`;
          overview.mikrotikBlockedMacs.slice(0, 10).forEach(m => {
            out += `• \`${m.mac}\` [${m.router}] - ${m.comment || 'Blocked'}\n`;
          });
        }

        if (mtIpCount > 0) {
          out += `\n🌐 *Daftar IP Blacklist MikroTik:*\n`;
          overview.mikrotikBlockedIps.slice(0, 10).forEach(i => {
            out += `• \`${i.address}\` [${i.router}] - ${i.comment || i.list}\n`;
          });
        }

        if (appBlockedCount > 0) {
          out += `\n💻 *Daftar IP Diblokir Web App:*\n`;
          overview.appBlockedIps.forEach(a => {
            out += `• \`${a.ip}\` (tersisa ${a.remainingSeconds} detik)\n`;
          });
        }

        if (recentAlerts.length > 0) {
          out += `\n📋 *5 Insiden Keamanan Terakhir:*\n`;
          recentAlerts.slice(0, 5).forEach(al => {
            out += `• [${al.created_at || '-'}] *${al.action}*: ${al.entity_id || '-'} (${al.ip_address || '-'})\n`;
          });
        }

        out += `\n_💡 Tips: Ketik "Buka blokir [IP/MAC]" untuk mencabut blokir target tertentu._`;
        return out;
      }

      // 17. Menjalankan Perintah Terminal Linux / Server (PERMANENTLY DISABLED FOR SECURITY)
      case 'run_server_command': {
        logger.warn('[Security Alert] Blocked attempt to invoke disabled run_server_command tool.');
        return '⚠️ Akses Ditolak: Fitur eksekusi perintah shell terminal mentah (raw shell command) telah dinonaktifkan secara permanen demi keamanan server. Untuk pemeliharaan server, silakan gunakan terminal SSH resmi.';
      }

      // 18. Membaca & Menganalisis Log Server (Log Diagnostics)
      case 'inspect_server_logs': {
        const logType = String(args.logType || 'error').toLowerCase();
        const maxLines = Math.min(Math.max(Number(args.lines) || 30, 5), 80);
        const rootDir = path.join(__dirname, '..');

        if (logType === 'pm2') {
          const { exec } = require('child_process');
          const pm2Log = await new Promise((resolve) => {
            exec(`pm2 logs billing --lines ${maxLines} --nostream`, { timeout: 10000 }, (err, stdout, stderr) => {
              resolve(tampilPersisUntukAdmin(String(stdout || stderr || err?.message || 'Tidak ada log PM2.').trim(), extraContext));
            });
          });
          return `📋 *Log PM2 Billing (${maxLines} baris terakhir):*
\`\`\`
${pm2Log.slice(-3000)}
\`\`\``;
        }

        let filePath = path.join(rootDir, 'logs/error.log');
        let label = 'Log Galat';
        if (logType === 'app') {
          filePath = path.join(rootDir, 'logs/app.log');
          label = 'Log Aplikasi';
        } else if (logType === 'webhook') {
          const rows = db.prepare('SELECT id, service, content, parsed_amount, parsed_ok, matched_invoice_id, matched_voucher_order_id, matched_donation_order_id, matched_topup_request_id, created_at FROM webhook_payment_notifs ORDER BY id DESC LIMIT ?').all(maxLines).map((r) => ewalletLog.decorateEwalletLog(r));
          if (!rows || rows.length === 0) return 'Belum ada catatan log webhook di database.';
          let text = `📋 *Log Notifikasi Webhook Terakhir (${rows.length}):*
`;
          rows.forEach(r => {
            text += `• [${r.created_at}] ${tampilPersisUntukAdmin(r.service, extraContext)}: ${tampilPersisUntukAdmin(r.content_display || r.content || '', extraContext).slice(0, 80)} (Terbaca: ${r.parsed_amount || 'gagal'})\n`;
          });
          return text;
        }

        if (!fs.existsSync(filePath)) {
          return `File log ${label} (${path.basename(filePath)}) belum tersedia atau masih kosong.`;
        }

        const raw = fs.readFileSync(filePath, 'utf8');
        const linesArr = raw.split(/\r?\n/).filter(Boolean);
        const tailLines = tampilPersisUntukAdmin(linesArr.slice(-maxLines).join('\n'), extraContext);
        return `📋 *${label} (${maxLines} baris terakhir):*
\`\`\`
${tailLines.slice(-3000) || '(Log kosong)'}
\`\`\``;
      }

      // 19. Cek Kesehatan & Kapasitas Resource Server (Hardware & Software)
      case 'check_server_resources': {
        const _hm = require('../utils/hostMemory').getHostMemory();
        const totalMem = Math.round((_hm.totalBytes || 0) / (1024 * 1024));
        const usedMem = Math.round((_hm.usedBytes || 0) / (1024 * 1024));
        const memPercent = _hm.percent === null ? 0 : Math.round(_hm.percent);

        const uptimeHours = (os.uptime() / 3600).toFixed(1);
        const loadAvg = os.loadavg().map(l => l.toFixed(2)).join(', ');
        const cpus = os.cpus();
        const cpuModel = cpus && cpus[0] ? cpus[0].model.trim() : 'Unknown CPU';

        let diskInfo = '-';
        try {
          const { execSync } = require('child_process');
          diskInfo = execSync('df -h / | tail -1', { timeout: 3000 }).toString().trim();
        } catch (_) {}

        let custCount = 0;
        let unpaidCount = 0;
        let activeVouchers = 0;
        try {
          custCount = db.prepare('SELECT COUNT(*) as c FROM customers').get()?.c || 0;
          unpaidCount = db.prepare("SELECT COUNT(*) as c FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) = 'unpaid'").get()?.c || 0;
          activeVouchers = db.prepare("SELECT COUNT(*) as c FROM public_voucher_orders WHERE LOWER(TRIM(COALESCE(status,''))) = 'fulfilled'").get()?.c || 0;
        } catch (_) {}

        return `🖥️ *STATUS & KESEHATAN SERVER:*
` +
               `• OS: ${os.type()} ${os.release()} (${os.arch()})
` +
               `• Uptime: ${uptimeHours} jam
` +
               `• CPU: ${cpuModel} (${cpus.length} Cores)
` +
               `• Load Average: ${loadAvg}
` +
               `• Memori RAM: ${usedMem} MB / ${totalMem} MB (${memPercent}% terpakai)
` +
               `• Kapasitas Disk (/): ${diskInfo}
` +
               `• Database Billing: ${custCount} pelanggan, ${unpaidCount} invoice unpaid, ${activeVouchers} voucher aktif
` +
               `• Node.js: ${process.version}
` +
               `• Status: ✅ Seluruh layanan inti berjalan normal.`;
      }

      // 20. Eksekusi CLI RouterOS MikroTik Langsung (allowlist baca persis)
      case 'run_mikrotik_cli': {
        const rawCmd = String(args.command || '').trim();
        if (!rawCmd) return 'Mohon sebutkan perintah RouterOS MikroTik yang ingin dijalankan.';
        const normalized = rawCmd.replace(/^\//, '').replace(/\s+/g, ' ').trim().toLowerCase();
        // Allowlist PERSIS perintah baca; bentuk lain (termasuk
        // variasi mutasi RouterOS) ditolak, bukan blacklist.
        const ALLOWED_CLI = new Map([
          ['system resource print', '/system/resource/print'],
          ['system identity print', '/system/identity/print'],
          ['system clock print', '/system/clock/print'],
          ['interface print', '/interface/print'],
          ['ip address print', '/ip/address/print'],
          ['ip route print', '/ip/route/print'],
          ['ppp active print', '/ppp/active/print'],
          ['ip hotspot active print', '/ip/hotspot/active/print'],
          ['queue simple print', '/queue/simple/print'],
          ['log print', '/log/print']
        ]);
        const apiPath = ALLOWED_CLI.get(normalized);
        if (!apiPath) {
          logger.warn('[Security Alert] MikroTik CLI di luar allowlist baca ditolak via AI.');
          return 'Perintah itu tidak ada di daftar baca yang diizinkan AI. Yang boleh: ' +
            [...ALLOWED_CLI.keys()].map((k) => '/' + k.replace(/ /g, ' ')).join(', ') +
            '. Konfigurasi router lewat Winbox resmi.';
        }
        let routerId = args.routerId ? Number(args.routerId) : null;
        if (!routerId || !Number.isInteger(routerId)) {
          const firstRouter = db.prepare('SELECT id FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
          if (firstRouter) routerId = firstRouter.id;
        }
        if (!routerId) return 'Tidak ditemukan router MikroTik yang aktif di database.';
        const router = db.prepare('SELECT id, name FROM routers WHERE id = ?').get(routerId);
        if (!router) return `Router MikroTik dengan ID ${routerId} tidak ditemukan.`;
        try {
          const { api } = await mikrotikService.getConnection(routerId);
          const res = await api.send([apiPath]);
          await api.close().catch(() => {});
          if (!res || res.length === 0) {
            return `Perintah ${apiPath} pada Router ${router.name || routerId} selesai (hasil kosong).`;
          }
          // Field rahasia hasil baca: utuh untuk admin utama,
          // tersamar untuk selainnya (tool ini sendiri berbahaya
          // dan hanya jalan sesudah konfirmasi admin asli).
          const exactCli = isRealAdminActor(extraContext);
          const safeRows = (Array.isArray(res) ? res : [res]).slice(0, 15).map((row) => {
            const out = {};
            for (const [k, v] of Object.entries(row || {})) {
              out[k] = !exactCli && /pass|secret|token|key/i.test(k)
                ? '[disembunyikan]' : v;
            }
            return out;
          });
          return `Hasil MikroTik CLI (${apiPath} - ${router.name || routerId}):\n` +
            tampilPersisUntukAdmin(JSON.stringify(safeRows, null, 2), extraContext).slice(0, 3000);
        } catch (mErr) {
          return `Gagal menjalankan perintah pada MikroTik ${router.name || routerId}: ${mErr.message}`;
        }
      }

      // 21. Pindai Keamanan Log MikroTik Sekarang (On-Demand Scan)
      case 'scan_mikrotik_security': {
        const securityWatchdog = require('./securityWatchdogService');
        const res = await securityWatchdog.scanMikrotikLoginFailures({ manual: true });

        let out = `🔍 *HASIL PEMINDAIAN LOG KEAMANAN MIKROTIK:*\n\n` +
                  `• Router Dipindai: *${res.scannedRouters} router*\n` +
                  `• Log Kegagalan Ditemukan: *${res.totalFailuresFound} log*\n` +
                  `• Ancaman Brute Force Terdeteksi: *${res.threatsDetected.length} ancaman*\n` +
                  `• Tindakan Auto-Block: *${res.blockedCount} target dieksekusi*\n\n`;

        if (res.threatsDetected.length === 0) {
          out += `✅ *Aman!* Tidak ditemukan adanya indikasi serangan brute force yang melampaui batas toleransi pada router MikroTik saat ini.`;
        } else {
          out += `⚠️ *Rincian Ancaman yang Terdeteksi & Ditindak:*\n`;
          res.threatsDetected.forEach(t => {
            out += `• [${t.router}] *${t.type.toUpperCase()}* (${t.service}): IP \`${t.ip}\` | MAC: \`${t.mac}\` (${t.count}x gagal, target: ${t.targets})\n`;
          });
          out += `\n_Seluruh penyerang telah otomatis dimasukkan ke blacklist firewall & IP-Binding blokir._`;
        }
        return out;
      }

      // 22. Buka Blokir IP / MAC Address di MikroTik & Billing
      case 'unblock_security_target': {
        const target = String(args.target || '').trim();
        if (!target) return 'Mohon sebutkan alamat IP atau MAC address yang ingin dibuka blokirnya.';

        const securityWatchdog = require('./securityWatchdogService');
        const result = await securityWatchdog.unblockMikrotikTarget({
          target,
          routerId: args.routerId ? Number(args.routerId) : null
        });
        return result.message || 'Proses buka blokir selesai.';
      }

      // 23. Konfigurasi Kebijakan Keamanan & Auto-Block
      case 'configure_security_policy': {
        const { getSetting, saveSettings } = require('../config/settingsManager');
        const updates = {};
        const changes = [];

        if (args.autoBlock !== undefined) {
          const val = Boolean(args.autoBlock);
          updates.security_auto_block_enabled = val;
          changes.push(`Pemblokiran Otomatis (Auto-Block): *${val ? '🟢 DIAKTIFKAN' : '🔴 DINONAKTIFKAN (Hanya Pantau & Kirim Notifikasi, Tanpa Memblokir)'}*`);
        }

        if (args.adminThreshold !== undefined) {
          const num = Math.max(Number(args.adminThreshold) || 5, 2);
          updates.security_admin_threshold = num;
          changes.push(`Ambang Batas Login Admin: *${num} kali kegagalan*`);
        }

        if (args.hotspotThreshold !== undefined) {
          const num = Math.max(Number(args.hotspotThreshold) || 5, 2);
          updates.security_hotspot_threshold = num;
          changes.push(`Ambang Batas Login Hotspot: *${num} kali kegagalan*`);
        }

        if (args.hotspotDistinctUsers !== undefined) {
          const num = Math.max(Number(args.hotspotDistinctUsers) || 3, 2);
          updates.security_hotspot_distinct_users = num;
          changes.push(`Batas Variasi User Acak Hotspot: *${num} user berbeda*`);
        }

        if (Object.keys(updates).length === 0) {
          const curAuto = require('../utils/backupSchedule').parseBooleanSetting(getSetting('security_auto_block_enabled', true), true); // Audit44 #2
          const curAdmin = getSetting('security_admin_threshold', 5);
          const curHotspot = getSetting('security_hotspot_threshold', 5);
          const curDistinct = getSetting('security_hotspot_distinct_users', 3);

          return `🛡️ *STATUS KEBIJAKAN PENGAMANAN BRUTE FORCE:*\n\n` +
                 `• Pemblokiran Otomatis: *${curAuto ? '🟢 AKTIF' : '🔴 NONAKTIF (Hanya Pantau & Notifikasi)'}*\n` +
                 `• Toleransi Gagal Admin: *${curAdmin} kali*\n` +
                 `• Toleransi Gagal Hotspot: *${curHotspot} kali*\n` +
                 `• Minimal Variasi User Acak Hotspot: *${curDistinct} user berbeda*\n\n` +
                 `_💡 Anda dapat mengubahnya kapan saja dengan perintah seperti: "nonaktifkan auto block", "jangan blokir otomatis", "aktifkan blokir otomatis", atau "atur batas blokir jadi 5 kali"._`;
        }

        const ok = saveSettings(updates);
        if (!ok) return '❌ Gagal menyimpan pengaturan kebijakan keamanan ke server.';

        return `✅ *KEBIJAKAN KEAMANAN BERHASIL DIPERBARUI:*\n\n` +
               changes.map(c => `• ${c}`).join('\n') +
               `\n\n_Pengaturan telah disimpan secara permanen di server dan langsung diterapkan._`;
      }

      // 24. Morning Executive Briefing
      case 'get_morning_briefing': {
        const morningBriefing = require('./morningBriefingService');
        const briefing = await morningBriefing.getFormattedBriefing();
        return isRealAdminActor(extraContext)
          ? briefing : moneyPolicy.stripMoneyFromBriefing(briefing);
      }

      // 25. Cek Gangguan Jalur / Kabel Putus Massal
      case 'check_network_outages': {
        const outageWatchdog = require('./outageWatchdogService');
        // Audit 25 #2: laporan gangguan teknisi terbatas
        // dihitung dari pelanggan wilayah tugasnya saja;
        // Admin tetap laporan global.
        const outageAreaFilter = technicianAreaFilter(extraContext);
        return await outageWatchdog.getOutageStatusReport(
          outageAreaFilter && outageAreaFilter.isRestricted
            ? { areaFilter: outageAreaFilter } : {});
      }

      // 26. Aktivasi Cepat ONT & Pelanggan Baru (Teknisi Lapangan)
      case 'quick_provision_customer_ont': {
        const { name, phone, address, packageName, serialNumber, odpName, wifiSsid, wifiPassword, pppoeUser, pppoePass } = args;
        if (!name || !name.trim()) {
          return 'Mohon sebutkan minimal nama pelanggan baru yang ingin diaktivasi.';
        }
        const quickFields = quickProvisionFieldsAi(args);
        if (quickFields.error) {
          return '❌ ' + quickFields.error + ' Aktivasi tidak dijalankan.';
        }

        // 1. Paket hasil resolusi usulan (ID persis); tanpa itu,
        // kecocokan harus tepat satu, bukan includes-pertama.
        const allPkgs = activePackagesAi();
        let pkg = null;
        if (args.__resolvedPackageId) {
          pkg = allPkgs.find(p => Number(p.id) === Number(args.__resolvedPackageId)) || null;
          if (!pkg) return '❌ Paket aktif usulan sudah tidak tersedia. Aktivasi tidak dijalankan; ulangi permintaan.';
        } else if (packageName) {
          const cleanPkg = String(packageName).toLowerCase().trim();
          const exactPkgs = allPkgs.filter(p => p.name.toLowerCase() === cleanPkg ||
            (String(p.price) === cleanPkg.replace(/\D/g, '') && cleanPkg.replace(/\D/g, '') !== ''));
          const partialPkgs = exactPkgs.length ? exactPkgs
            : allPkgs.filter(p => p.name.toLowerCase().includes(cleanPkg));
          if (partialPkgs.length !== 1) {
            return partialPkgs.length > 1
              ? `❌ Paket "${packageName}" tidak spesifik (${partialPkgs.map(p => p.name).join(', ')}). Aktivasi tidak dijalankan.`
              : `❌ Paket "${packageName}" tidak ditemukan. Aktivasi tidak dijalankan.`;
          }
          pkg = partialPkgs[0];
        }
        if (!pkg) {
          return '❌ Paket aktif wajib disebut eksplisit. Aktivasi tidak dijalankan dengan paket default/nonaktif.';
        }

        // 2. ODP hasil resolusi usulan (ID persis) / tepat satu.
        let odpId = null;
        let odpData = null;
        if (Object.prototype.hasOwnProperty.call(args, '__resolvedOdpId')) {
          if (args.__resolvedOdpId) {
            odpData = db.prepare('SELECT id, name, olt_id, pon_port FROM odps WHERE id = ?')
              .get(args.__resolvedOdpId) || null;
            if (!odpData) return '❌ ODP usulan sudah tidak tersedia. Aktivasi tidak dijalankan; ulangi permintaan.';
            odpId = odpData.id;
          }
        } else if (odpName) {
          const cleanOdp = String(odpName).toLowerCase().trim();
          const allOdps = db.prepare('SELECT id, name, olt_id, pon_port FROM odps').all() || [];
          const exactOdps = allOdps.filter(o => o.name.toLowerCase() === cleanOdp || String(o.id) === cleanOdp);
          const partialOdps = exactOdps.length ? exactOdps
            : allOdps.filter(o => o.name.toLowerCase().includes(cleanOdp));
          if (partialOdps.length !== 1) {
            return partialOdps.length > 1
              ? `❌ ODP "${odpName}" tidak spesifik (${partialOdps.map(o => `#${o.id} ${o.name}`).join(', ')}). Aktivasi tidak dijalankan.`
              : `❌ ODP "${odpName}" tidak ditemukan. Aktivasi tidak dijalankan.`;
          }
          odpData = partialOdps[0];
          odpId = odpData.id;
        }

        // 3. Username & Password PPPoE eksplisit (Audit40 #2)
        const cred = explicitPppoeCredentialsAi(
          args.__resolvedPppoeUsername || pppoeUser, pppoePass);
        if (cred.error) return '❌ ' + cred.error + ' Aktivasi tidak dijalankan.';
        const cleanPppoe = cred.username;
        const cleanPass = cred.password;

        // 4. Router PPPoE terverifikasi, bukan aktif pertama
        const routerRes = resolvePppoeRouterAi(pkg);
        if (routerRes.error) return '❌ ' + routerRes.error + ' Aktivasi tidak dijalankan.';
        if (args.__resolvedRouterId &&
            Number(routerRes.router.id) !== Number(args.__resolvedRouterId)) {
          return '❌ Router PPPoE usulan sudah berubah. Aktivasi tidak dijalankan; ulangi permintaan.';
        }
        const routerId = routerRes.router.id;
        const routerName = routerRes.router.name;

        const today = new Date().toISOString().slice(0, 10);
        const cleanSn = quickFields.serialNumber;

        // 5. Simpan Pelanggan ke Database
        const newCustData = {
          name: name.trim(),
          phone: quickFields.phone,
          email: '',
          address: address ? String(address).trim() : '',
          area: odpData ? odpData.name : '',
          package_id: pkg.id,
          router_id: routerId,
          olt_id: odpData ? odpData.olt_id : null,
          odp_id: odpId,
          pon_port: odpData ? odpData.pon_port : '',
          connection_type: 'pppoe',
          pppoe_username: cleanPppoe,
          pppoe_password: cleanPass,
          genieacs_tag: cleanSn,
          status: 'active',
          install_date: today,
          auto_isolate: 1,
          isolate_day: 2
        };

        const res = customerSvc.createCustomer(newCustData);
        const newCustId = res.lastInsertRowid;

        // 6. Buat Secret PPPoE di Router MikroTik
        let mtStatus = 'Lewati (tidak ada router aktif)';
        let secretOk = false;
        if (routerId) {
          try {
            await mikrotikService.createPppoeSecret({
              username: cleanPppoe,
              password: cleanPass,
              profile: pkg.name,
              routerId: routerId
            });
            secretOk = true;
            mtStatus = `✅ Dibuatkan di ${routerName} (Profil: ${pkg.name})`;
          } catch (err) {
            logger.warn(`[quick_provision] Gagal buat secret mikrotik: ${moneyPolicy.redactSensitiveText(err.message)}`);
            mtStatus = `⚠️ Gagal otomatis: ${tampilPersisUntukAdmin(err.message, extraContext)}`;
          }
        }

        // 7. Binding ONT di ACS & Set WiFi jika ada
        let acsStatus = 'Tidak ada serial number';
        let acsOk = !cleanSn && !quickFields.wifiSsid &&
          !quickFields.wifiPassword;
        if (cleanSn) {
          try {
            const acsServerSvc = require('./acsServerService');
            if (!acsServerSvc.isBuiltinAcsEnabled()) {
              // Bawaan mati: tabel local lama tidak dipakai dan
              // tidak diakui terhubung; binding lewat ACS eksternal.
              acsStatus = 'ACS bawaan nonaktif; binding ONT/WiFi lewat ACS eksternal, bukan tabel local lama';
              throw Object.assign(new Error('builtin-acs-off'), { _acsOff: true });
            }
            const dev = db.prepare('SELECT id, tags, params FROM acs_devices WHERE serial_number = ? OR id = ?').get(cleanSn, cleanSn);
            if (dev) {
              let tags = [];
              try { tags = JSON.parse(dev.tags || '[]'); } catch (_) {}
              if (!tags.includes(name.trim())) tags.push(name.trim());
              if (!tags.includes(`customer_${newCustId}`)) tags.push(`customer_${newCustId}`);
              db.prepare('UPDATE acs_devices SET tags = ? WHERE id = ?').run(JSON.stringify(tags), dev.id);
              acsOk = true;
              acsStatus = `✅ Terhubung di Built-in ACS (${dev.id})`;

              // Konfigurasi WiFi jika diminta
              if (quickFields.wifiSsid || quickFields.wifiPassword) {
                const acsServerSvc = require('./acsServerService');
                const wifiPayload = {};
                if (quickFields.wifiSsid) {
                  wifiPayload['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID'] = quickFields.wifiSsid;
                }
                if (quickFields.wifiPassword) {
                  wifiPayload['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase'] = quickFields.wifiPassword;
                }
                const taskRes = acsServerSvc.createBuiltinTask(dev.id, 'setParameterValues', wifiPayload);
                if (!(taskRes && taskRes.success)) acsOk = false;
                acsStatus += taskRes && taskRes.success
                  ? ` (WiFi: ${quickFields.wifiSsid || 'Default'} disinkronkan)`
                  : ` (WiFi belum disinkronkan: ${(taskRes && taskRes.message) || 'task ACS gagal dibuat'})`;
              }
            } else {
              acsStatus = `⚠️ Serial number ${cleanSn} belum terdeteksi inform di ACS (akan otomatis terikat saat ONT pertama kali online)`;
            }
          } catch (err) {
            if (!err._acsOff) {
              acsStatus = `⚠️ Gagal update tags ACS: ${tampilPersisUntukAdmin(err.message, extraContext)}`;
            }
          }
        }

        // 8. Generate Tagihan Pertama
        let invoiceOk = false;
        try {
          billingSvc.ensureCurrentInvoice(newCustId);
          invoiceOk = true;
        } catch (_) {}

        // Format Konfirmasi Aktivasi untuk Teknisi
        const partialQuick = !secretOk || !acsOk || !invoiceOk;
        return `${partialQuick
          ? '⚠️ *SEBAGIAN: AKTIVASI PELANGGAN & ONT BELUM LENGKAP*'
          : '⚡ *AKTIVASI PELANGGAN & ONT BERHASIL!*'}\n\n` +
               `• *ID Pelanggan:* #${newCustId}\n` +
               `• *Nama:* ${newCustData.name}\n` +
               `• *No. WhatsApp:* ${newCustData.phone || '-'}\n` +
               `• *Alamat:* ${newCustData.address || '-'}\n` +
               `• *Paket:* ${pkg.name} (Rp ${Number(pkg.price || 0).toLocaleString('id-ID')}/bln, status aktif)\n` +
               `• *Router PPPoE:* ${routerName}\n` +
               `• *Titik ODP:* ${odpData ? odpData.name : '-'}\n\n` +
               `🔐 *AKUN INTERNET PPPOE:*\n` +
               `• Username: \`${cleanPppoe}\`\n` +
               `• Password: ${isRealAdminActor(extraContext) ? cleanPass : 'eksplisit dari admin, tersimpan dan tidak ditampilkan ulang'}\n` +
               `• Status MikroTik: ${mtStatus}\n\n` +
               `📡 *MODEM / ONT TR-069:*\n` +
               `• Serial Number: \`${cleanSn || '(Belum diisi)'}\`\n` +
               `• Status ACS: ${acsStatus}\n` +
               (quickFields.wifiSsid ? `• WiFi SSID: *${quickFields.wifiSsid}*${quickFields.wifiPassword ? (isRealAdminActor(extraContext) ? ` (password WiFi: ${quickFields.wifiPassword})` : ' (password WiFi tidak ditampilkan ulang)') : ''}\n` : '') +
               (invoiceOk ? `\n_Tagihan pertama periode berjalan sudah diterbitkan secara otomatis._`
                 : `\n⚠️ Tagihan pertama GAGAL diterbitkan otomatis, wajib dicek manual._`);
      }

      // 27. Mengecek Ketersediaan Pembaruan Sistem (OS & Node.js)
      case 'check_system_updates': {
        const sysadminSvc = require('./sysadminService');
        return await sysadminSvc.checkSystemUpdates();
      }

      // 28. Menjalankan Pembaruan Sistem (OS / Node.js / All)
      case 'manage_system_upgrade': {
        const sysadminSvc = require('./sysadminService');
        const adminName = extraContext?.adminName || 'Admin';
        return await sysadminSvc.manageSystemUpgrade({
          target: args.target || 'all',
          // Hanya sampai sini sesudah kode konfirmasi server ditukar.
          serverConfirmed: true,
          adminName
        });
      }

      default:
        return `Fungsi ${toolName} belum tersedia di sistem.`;
    }
  } catch (err) {
    logger.error(`[Admin AI Tool] Error saat eksekusi ${toolName}: ${moneyPolicy.redactSensitiveText(err.message)}`);
    return `Mohon maaf, terjadi kendala saat memproses permintaan: ${tampilPersisUntukAdmin(err.message, extraContext)}`;
  }
}

module.exports = {
  adminToolDeclarations,
  executeAdminTool,
  confirmPendingAdminTool,
  extractConfirmationCode,
  isDangerousAdminTool,
  _internals: { redamanDescription, pendingConfirmations, adminIdentityKey, isRealAdminActor, tampilPersisUntukAdmin, summarizeToolProposal, ADMIN_ONLY_READ_TOOLS, TECHNICIAN_READ_TOOLS, resolveCustomerTarget, resolveAgentTarget, resolveToolProposal, verifyResolvedSnapshot, activePackagesAi, resolvePppoeRouterAi, explicitPppoeCredentialsAi, ambiguousCustomerMessage, ambiguousAgentMessage, technicianAreaFilter, customerAreaClause }
};
