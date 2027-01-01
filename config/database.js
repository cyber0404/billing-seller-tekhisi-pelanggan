/**
 * Inisialisasi database SQLite untuk billing RTRWnet
 */
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { PREMIUM_MENU_KEYS, DONATION_MINIMUM_IDR, decideInstallProfile } = require('./sidebarPremium');

const dbDir = path.join(__dirname, '../database');
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const dbPath = path.join(dbDir, 'billing.db');
// Bukti instalasi lama harus dicatat SEBELUM file database dibuat:
// file billing.db (atau -wal) yang sudah berisi sebelum start pertama
// berarti server ini sudah pernah jalan / hasil restore backup.
function fileHasContent(file) {
  try { return fs.statSync(file).size > 0; } catch (_) { return false; }
}
const dbFileExistedBefore = fileHasContent(dbPath) || fileHasContent(dbPath + '-wal');

let db;
try {
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('cache_size = -64000');   // 64MB page cache (negatif = KB)
  db.pragma('synchronous = NORMAL');  // Lebih cepat dari FULL, masih aman dengan WAL
  db.pragma('temp_store = MEMORY');   // Tabel temp di RAM
  db.pragma('mmap_size = 134217728'); // Memory-mapped I/O 128MB
  db.pragma('busy_timeout = 5000');   // Tunggu 5 detik jika DB locked sebelum error

  // Menambahkan fungsi waktu lokal untuk SQLite sesuai setting timezone
  db.function('NOW_LOCAL', () => {
    const { getSetting } = require('./settingsManager');
    const tz = getSetting('timezone', 'Asia/Jakarta');
    const now = new Date();
    
    // Format: YYYY-MM-DD HH:mm:ss
    const options = {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    };
    
    const formatter = new Intl.DateTimeFormat('en-US', options);
    const parts = formatter.formatToParts(now);
    const p = {};
    parts.forEach(part => p[part.type] = part.value);
    
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  });
} catch (err) {
  console.error('[DB] Gagal membuka database:', err.message);
  process.exit(1);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS areas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    description TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS expense_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    parent_id INTEGER REFERENCES expense_categories(id),
    description TEXT,
    icon TEXT DEFAULT 'bi bi-tag',
    color TEXT DEFAULT '#6366f1',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date DATE NOT NULL,
    category TEXT NOT NULL,
    subcategory TEXT,
    amount INTEGER NOT NULL,
    description TEXT NOT NULL,
    vendor TEXT,
    receipt_number TEXT,
    payment_method TEXT DEFAULT 'cash',
    recorded_by_role TEXT,
    recorded_by_name TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS cash_in (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date DATE NOT NULL,
    category TEXT NOT NULL,
    amount INTEGER NOT NULL,
    description TEXT,
    reference_type TEXT,
    reference_id INTEGER,
    receipt_number TEXT,
    payment_method TEXT DEFAULT 'cash',
    recorded_by_role TEXT,
    recorded_by_name TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    price INTEGER NOT NULL DEFAULT 0,
    speed_down INTEGER DEFAULT 0,
    speed_up INTEGER DEFAULT 0,
    description TEXT DEFAULT '',
    billing_type TEXT DEFAULT 'postpaid',
    duration_days INTEGER DEFAULT 30,
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nik TEXT DEFAULT '',
    name TEXT NOT NULL,
    phone TEXT DEFAULT '',
    address TEXT DEFAULT '',
    area TEXT DEFAULT '',
    package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL,
    genieacs_tag TEXT DEFAULT '',
    pppoe_username TEXT DEFAULT '',
    isolir_profile TEXT DEFAULT 'isolir',
    status TEXT DEFAULT 'active',
    install_date DATE,
    expired_at DATETIME DEFAULT NULL,
    notes TEXT DEFAULT '',
    no_broadcast_tagihan INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS technicians (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT DEFAULT '',
    area TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS cashiers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS collectors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT DEFAULT '',
    area TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1,
    auto_approve INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS collector_payment_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    collector_id INTEGER NOT NULL REFERENCES collectors(id) ON DELETE CASCADE,
    invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL DEFAULT 0,
    note TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', -- pending, approved, rejected
    decided_by_role TEXT DEFAULT '', -- admin, cashier
    decided_by_name TEXT DEFAULT '',
    decided_note TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    decided_at DATETIME
  );

  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    period_month INTEGER NOT NULL,
    period_year INTEGER NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    status TEXT DEFAULT 'unpaid',
    paid_at DATETIME,
    paid_by_name TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- NULL = tugas umum SOP tanpa pelanggan (bukan 0).
    customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT DEFAULT 'open', -- open, in_progress, resolved
    technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
    technician_notes TEXT DEFAULT '',
    photos TEXT DEFAULT '', -- JSON array of photo paths
    photo_metadata TEXT DEFAULT '', -- JSON array of metadata (timestamp, gps, etc)
    customer_photos TEXT DEFAULT '', -- JSON array of customer uploaded photos
    customer_photo_metadata TEXT DEFAULT '', -- JSON array of customer photo metadata
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS routers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER DEFAULT 8728,
    user TEXT NOT NULL,
    password TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS promo_slides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT DEFAULT '',
    description TEXT DEFAULT '',
    image_path TEXT NOT NULL,
    url TEXT DEFAULT '',
    open_in_new_tab INTEGER DEFAULT 0,
    sort_order INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    start_date DATE,
    end_date DATE,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS olts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    snmp_community TEXT DEFAULT 'public',
    snmp_port INTEGER DEFAULT 161,
    brand TEXT DEFAULT 'zte', -- zte, huawei, vsol, hioso, hsqg, etc.
    description TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS odps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    olt_id INTEGER REFERENCES olts(id) ON DELETE SET NULL,
    pon_port TEXT DEFAULT '',
    port_capacity INTEGER NOT NULL DEFAULT 16,
    lat TEXT,
    lng TEXT,
    description TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS voucher_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL,
    profile_name TEXT NOT NULL,
    qty_total INTEGER NOT NULL DEFAULT 0,
    qty_created INTEGER NOT NULL DEFAULT 0,
    qty_failed INTEGER NOT NULL DEFAULT 0,
    price INTEGER NOT NULL DEFAULT 0,
    validity TEXT DEFAULT '',
    prefix TEXT DEFAULT '',
    code_length INTEGER NOT NULL DEFAULT 6,
    status TEXT DEFAULT 'creating',
    created_by TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS vouchers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER NOT NULL REFERENCES voucher_batches(id) ON DELETE CASCADE,
    router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL,
    code TEXT NOT NULL,
    password TEXT NOT NULL,
    profile_name TEXT NOT NULL,
    comment TEXT DEFAULT '',
    status TEXT DEFAULT 'pending',
    used_at DATETIME,
    last_seen_comment TEXT DEFAULT '',
    last_seen_uptime TEXT DEFAULT '',
    last_seen_at DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(router_id, code)
  );

  CREATE TABLE IF NOT EXISTS public_voucher_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL,
    profile_name TEXT NOT NULL,
    validity TEXT DEFAULT '',
    price INTEGER NOT NULL DEFAULT 0,
    buyer_phone TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    paid_at DATETIME,
    fulfilled_at DATETIME,
    voucher_code TEXT DEFAULT '',
    voucher_password TEXT DEFAULT '',
    voucher_comment TEXT DEFAULT '',
    wa_sent INTEGER NOT NULL DEFAULT 0,
    wa_sent_at DATETIME,
    wa_error TEXT DEFAULT '',
    payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '',
    payment_payload TEXT,
    payment_expires_at DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS public_ppob_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER,
    buyer_phone TEXT NOT NULL,
    sku TEXT NOT NULL,
    product_name TEXT DEFAULT '',
    target TEXT NOT NULL,
    price INTEGER NOT NULL DEFAULT 0,
    payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '',
    payment_payload TEXT,
    payment_expires_at DATETIME,
    status TEXT DEFAULT 'pending', 
    paid_at DATETIME,
    fulfilled_at DATETIME,
    digi_ref_id TEXT DEFAULT '',
    digi_trx_id TEXT DEFAULT '',
    digi_sn TEXT DEFAULT '',
    digi_message TEXT DEFAULT '',
    wa_sent INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS customer_topup_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '',
    payment_payload TEXT,
    payment_expires_at DATETIME,
    qris_unique_code INTEGER,
    qris_amount_unique INTEGER,
    qris_assigned_at DATETIME,
    qris_paid_notif_id INTEGER,
    status TEXT DEFAULT 'pending',
    paid_at DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS agent_topup_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '',
    payment_payload TEXT,
    payment_expires_at DATETIME,
    status TEXT DEFAULT 'pending',
    paid_at DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT DEFAULT '',
    balance INTEGER NOT NULL DEFAULT 0,
    billing_fee INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS agent_hotspot_prices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL,
    profile_name TEXT NOT NULL,
    validity TEXT DEFAULT '',
    buy_price INTEGER NOT NULL DEFAULT 0,
    sell_price INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(agent_id, router_id, profile_name)
  );

  CREATE TABLE IF NOT EXISTS agent_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    type TEXT NOT NULL, -- topup, invoice_payment, voucher_sale, adjust
    invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
    customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
    router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL,
    profile_name TEXT DEFAULT '',
    voucher_code TEXT DEFAULT '',
    voucher_password TEXT DEFAULT '',
    amount_invoice INTEGER NOT NULL DEFAULT 0,
    amount_buy INTEGER NOT NULL DEFAULT 0,
    amount_sell INTEGER NOT NULL DEFAULT 0,
    fee INTEGER NOT NULL DEFAULT 0,
    balance_before INTEGER NOT NULL DEFAULT 0,
    balance_after INTEGER NOT NULL DEFAULT 0,
    note TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS digiflazz_staff_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role TEXT NOT NULL DEFAULT 'admin', -- admin, cashier
    actor_phone TEXT DEFAULT '',
    actor_name TEXT DEFAULT '',
    sku TEXT NOT NULL,
    target TEXT NOT NULL,
    ref_id TEXT NOT NULL UNIQUE,
    trx_id TEXT DEFAULT '',
    sn TEXT DEFAULT '',
    status TEXT DEFAULT '',
    message TEXT DEFAULT '',
    price INTEGER NOT NULL DEFAULT 0,
    sell_price INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS webhook_payment_notifs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service TEXT DEFAULT '',
    content TEXT NOT NULL,
    parsed_amount INTEGER,
    parsed_ok INTEGER NOT NULL DEFAULT 0,
    matched_invoice_id INTEGER,
    matched_voucher_order_id INTEGER,
    ip TEXT DEFAULT '',
    user_agent TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE INDEX IF NOT EXISTS idx_voucher_batches_router ON voucher_batches(router_id);
  CREATE INDEX IF NOT EXISTS idx_vouchers_batch ON vouchers(batch_id);
  CREATE INDEX IF NOT EXISTS idx_vouchers_code ON vouchers(code);
  CREATE INDEX IF NOT EXISTS idx_public_voucher_orders_status ON public_voucher_orders(status);
  CREATE INDEX IF NOT EXISTS idx_public_voucher_orders_created ON public_voucher_orders(created_at);

  CREATE INDEX IF NOT EXISTS idx_agents_username ON agents(username);
  CREATE INDEX IF NOT EXISTS idx_agent_prices_agent ON agent_hotspot_prices(agent_id);
  CREATE INDEX IF NOT EXISTS idx_agent_prices_router_profile ON agent_hotspot_prices(router_id, profile_name);
  CREATE INDEX IF NOT EXISTS idx_agent_tx_agent ON agent_transactions(agent_id);
  CREATE INDEX IF NOT EXISTS idx_agent_tx_created ON agent_transactions(created_at);
  CREATE INDEX IF NOT EXISTS idx_digi_staff_tx_created ON digiflazz_staff_transactions(created_at);
  CREATE INDEX IF NOT EXISTS idx_digi_staff_tx_role ON digiflazz_staff_transactions(role);
  CREATE INDEX IF NOT EXISTS idx_digi_staff_tx_ref ON digiflazz_staff_transactions(ref_id);

  CREATE INDEX IF NOT EXISTS idx_collectors_username ON collectors(username);
  CREATE INDEX IF NOT EXISTS idx_collector_pay_req_status ON collector_payment_requests(status);
  CREATE INDEX IF NOT EXISTS idx_invoices_customer_status ON invoices(customer_id, status);
  CREATE INDEX IF NOT EXISTS idx_collector_pay_req_invoice ON collector_payment_requests(invoice_id);
  CREATE INDEX IF NOT EXISTS idx_collector_pay_req_collector ON collector_payment_requests(collector_id);
  CREATE INDEX IF NOT EXISTS idx_collector_pay_req_created ON collector_payment_requests(created_at);

  CREATE INDEX IF NOT EXISTS idx_webhook_payment_notifs_created ON webhook_payment_notifs(created_at);
  CREATE INDEX IF NOT EXISTS idx_webhook_payment_notifs_service ON webhook_payment_notifs(service);

  -- ─── INVENTORY / WAREHOUSE ───────────────────────────────────────────
  CREATE TABLE IF NOT EXISTS inventory_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    description TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS inventory_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER REFERENCES inventory_categories(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    brand TEXT DEFAULT '',
    model TEXT DEFAULT '',
    unit TEXT DEFAULT 'pcs', -- pcs, meter, roll, etc.
    min_stock INTEGER DEFAULT 5,
    description TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS inventory_stock (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
    serial_number TEXT UNIQUE, -- Optional, for items like ONT/Router
    quantity INTEGER NOT NULL DEFAULT 0,
    condition TEXT DEFAULT 'new', -- new, used, broken
    location TEXT DEFAULT 'Gudang Utama',
    status TEXT DEFAULT 'available', -- available, assigned, broken, lost
    assigned_to_customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
    holder_technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
    price INTEGER DEFAULT 0,
    supplier TEXT DEFAULT '',
    note TEXT DEFAULT '',
    updated_at DATETIME DEFAULT (NOW_LOCAL()),
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS inventory_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
    stock_id INTEGER REFERENCES inventory_stock(id) ON DELETE SET NULL,
    type TEXT NOT NULL, -- in (stock masuk), out (stock keluar/dipakai), adjust (penyesuaian), broken, return
    quantity INTEGER NOT NULL DEFAULT 0,
    remaining_stock INTEGER DEFAULT 0,
    actor TEXT DEFAULT 'Admin',
    recipient TEXT DEFAULT '',
    reference_no TEXT DEFAULT '',
    note TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE INDEX IF NOT EXISTS idx_inventory_items_cat ON inventory_items(category_id);
  CREATE INDEX IF NOT EXISTS idx_inventory_stock_item ON inventory_stock(item_id);
  CREATE INDEX IF NOT EXISTS idx_inventory_stock_sn ON inventory_stock(serial_number);
  CREATE INDEX IF NOT EXISTS idx_inventory_logs_item ON inventory_logs(item_id);
  CREATE INDEX IF NOT EXISTS idx_inventory_logs_created ON inventory_logs(created_at);

  CREATE TABLE IF NOT EXISTS genieacs_servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    cwmp_url TEXT,
    username TEXT,
    password TEXT,
    location TEXT DEFAULT '',
    status TEXT DEFAULT 'active',
    device_count INTEGER DEFAULT 0,
    last_sync DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS wa_chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    direction TEXT NOT NULL DEFAULT 'outbound',
    gateway TEXT NOT NULL DEFAULT 'baileys',
    sender_phone TEXT,
    recipient_phone TEXT,
    customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
    customer_name TEXT,
    message_text TEXT NOT NULL,
    status TEXT DEFAULT 'sent',
    meta_message_id TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );
  CREATE INDEX IF NOT EXISTS idx_wa_chat_messages_phone ON wa_chat_messages(sender_phone, recipient_phone);
  CREATE INDEX IF NOT EXISTS idx_wa_chat_messages_created ON wa_chat_messages(created_at);
`);

// Inisialisasi tabel voucher_packages (Paket Voucher Hotspot Real-time)
db.exec(`
  CREATE TABLE IF NOT EXISTS voucher_packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL,
    profile_name TEXT NOT NULL,
    price INTEGER NOT NULL DEFAULT 0,
    validity TEXT DEFAULT '',
    prefix TEXT DEFAULT '',
    code_length INTEGER NOT NULL DEFAULT 6,
    charset TEXT DEFAULT 'mixed',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(router_id, profile_name)
  );

  CREATE TABLE IF NOT EXISTS radius_nas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nasname TEXT NOT NULL UNIQUE,
    shortname TEXT DEFAULT '',
    secret TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS radius_accounting (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    nas_ip TEXT DEFAULT '',
    framed_ip TEXT DEFAULT '',
    session_id TEXT NOT NULL,
    status_type INTEGER DEFAULT 1,
    input_octets INTEGER DEFAULT 0,
    output_octets INTEGER DEFAULT 0,
    input_gigawords INTEGER DEFAULT 0,
    output_gigawords INTEGER DEFAULT 0,
    session_time INTEGER DEFAULT 0,
    terminate_cause INTEGER DEFAULT 0,
    calling_station_id TEXT DEFAULT '',
    called_station_id TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE INDEX IF NOT EXISTS idx_radius_acct_user ON radius_accounting(username);
  CREATE INDEX IF NOT EXISTS idx_radius_acct_session ON radius_accounting(session_id);
  CREATE INDEX IF NOT EXISTS idx_radius_acct_status ON radius_accounting(status_type);
`);

// Skema lama di server live bisa tidak punya updated_at (radius_nas versi
// awal memang tanpa kolom itu, padahal route /admin/radius-settings
// memilih & memperbaruinya -> "no such column: updated_at"). CREATE TABLE
// IF NOT EXISTS tidak mengubah tabel yang sudah ada, jadi tambahkan kolom
// yang hilang secara idempotent: cek PRAGMA dulu, ALTER hanya bila perlu,
// lalu isi updated_at lama dari created_at. Aman dijalankan tiap start.
function ensureTimestampColumns(database, table) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all()
    .map((c) => c.name);
  if (columns.length === 0) return; // tabel belum ada: CREATE di atas yang urus
  if (!columns.includes('created_at')) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN created_at DATETIME`);
  }
  if (!columns.includes('updated_at')) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN updated_at DATETIME`);
  }
  database.exec(
    `UPDATE ${table} SET updated_at = created_at ` +
    'WHERE updated_at IS NULL AND created_at IS NOT NULL'
  );
}
try {
  ensureTimestampColumns(db, 'radius_nas');
  ensureTimestampColumns(db, 'radius_accounting');
} catch (e) {
  console.error('[DB] Migrasi kolom timestamp RADIUS gagal:', e.message);
}


/**
 * Kunci menu premium donasi lifetime Rp250.000 — HANYA instalasi baru.
 *
 * Sekali jalan saat penanda profil belum ada:
 * - Instalasi baru (database belum ada sebelum start pertama): menu
 *   premium ditulis terkunci, menu inti/pembayaran tetap tampil.
 * - Instalasi lama (database/data/status menu sudah ada, termasuk server
 *   live Imam dan hasil restore backup): status menu yang sudah ada
 *   dipertahankan persis; menu premium tanpa status tersimpan tetap
 *   tampil seperti bawaan lama. Tidak ada menu yang tiba-tiba terkunci.
 * Sesudah penanda tersimpan, fungsi ini tidak mengubah apa pun lagi,
 * jadi restart/update tidak pernah mengunci atau membuka menu sendiri.
 */
function initializeSidebarPremiumLock() {
  try {
    const SETTINGS_KEY = 'sidebar_menu_states';
    const KEYS_KEY = 'sidebar_activation_keys';
    const PROFILE_KEY = 'sidebar_install_profile_v1';

    const readSetting = (key) => {
      const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch (_) { return null; }
    };

    if (readSetting(PROFILE_KEY)) return; // sudah pernah diinisialisasi

    let states = readSetting(SETTINGS_KEY);
    let keys = readSetting(KEYS_KEY) || {};
    let hasStoredMenuStates = Boolean(states && Object.keys(states).length > 0);

    // Instalasi lama yang status menunya masih di settings.json:
    // pakai status itu sebagai bukti sekaligus sebagai status yang
    // dipertahankan, jangan sampai hilang karena migrasi ke database.
    if (!hasStoredMenuStates) {
      try {
        const fileSettings = JSON.parse(fs.readFileSync(path.join(__dirname, '../settings.json'), 'utf-8'));
        if (fileSettings && fileSettings[SETTINGS_KEY] && Object.keys(fileSettings[SETTINGS_KEY]).length > 0) {
          states = fileSettings[SETTINGS_KEY];
          if (fileSettings[KEYS_KEY]) keys = fileSettings[KEYS_KEY];
          hasStoredMenuStates = true;
        }
      } catch (_) { /* settings.json belum ada: bukan bukti instalasi lama */ }
    }
    states = states && typeof states === 'object' ? { ...states } : {};
    keys = keys && typeof keys === 'object' ? { ...keys } : {};

    let hasExistingData = false;
    try {
      const row = db.prepare(
        'SELECT (SELECT COUNT(*) FROM customers) + (SELECT COUNT(*) FROM invoices) AS total'
      ).get();
      hasExistingData = Number(row && row.total) > 0;
    } catch (_) { /* tabel belum lengkap: andalkan bukti file/status */ }

    const profile = decideInstallProfile({ dbFileExistedBefore, hasExistingData, hasStoredMenuStates });
    const validStates = new Set(['visible', 'hidden', 'locked']);
    for (const menuKey of PREMIUM_MENU_KEYS) {
      if (profile === 'new') {
        states[menuKey] = 'locked';
        delete keys[menuKey];
      } else if (!validStates.has(states[menuKey])) {
        // Instalasi lama tanpa status tersimpan: bawaan lama = tampil.
        states[menuKey] = 'visible';
      }
      // Instalasi lama dengan status tersimpan: dipertahankan persis.
    }

    const now = new Date().toISOString();
    const writeSetting = (key, value) => db.prepare(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)'
    ).run(key, JSON.stringify(value), now);
    writeSetting(SETTINGS_KEY, states);
    writeSetting(KEYS_KEY, keys);
    writeSetting(PROFILE_KEY, {
      profile,
      premiumLockedByDefault: profile === 'new',
      donationMinimumIdr: DONATION_MINIMUM_IDR,
      initializedAt: now
    });
    console.log(profile === 'new'
      ? '[DB] Instalasi baru: menu premium terkunci, aktivasi lifetime donasi minimal Rp250.000 verifikasi manual.'
      : '[DB] Instalasi lama terdeteksi: status menu dipertahankan, tidak ada menu yang dikunci.');
  } catch (e) {
    // Gagal inisialisasi tidak boleh menjatuhkan server pembayaran;
    // sidebarMenuService tetap memakai bawaan aman (premium terkunci
    // untuk profil tak dikenal, status tersimpan tetap dihormati).
    console.error('[DB] Gagal inisialisasi kunci menu premium:', e.message);
  }
}

initializeSidebarPremiumLock();

// Tambahkan kolom baru jika belum ada
try {
  db.exec("ALTER TABLE customers ADD COLUMN auto_isolate INTEGER DEFAULT 1");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN isolate_day INTEGER DEFAULT 2");
} catch (e) { /* ignore if already exists */ }
// Centang per pelanggan "Jangan kirim Broadcast Tagihan (tgl 28)":
// 1 = pelanggan ini dilewati BC28 saja (isolir/pembayaran/manual
// tidak berubah). Migrasi aditif aman: baris lama terisi 0 =
// perilaku lama tetap menerima BC28.
try {
  db.exec("ALTER TABLE customers ADD COLUMN no_broadcast_tagihan INTEGER NOT NULL DEFAULT 0");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN email TEXT DEFAULT ''");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN olt_id INTEGER REFERENCES olts(id) ON DELETE SET NULL");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN pon_port TEXT DEFAULT ''");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN odp_id INTEGER REFERENCES odps(id) ON DELETE SET NULL");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN lat TEXT");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN lng TEXT");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN cable_path TEXT");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN connection_type TEXT DEFAULT 'pppoe'");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN static_ip TEXT");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN mac_address TEXT");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN hotspot_username TEXT DEFAULT ''");
} catch (e) {}
try {
  db.exec("ALTER TABLE customers ADD COLUMN hotspot_password TEXT DEFAULT ''");
} catch (e) {}
try {
  db.exec("ALTER TABLE customers ADD COLUMN hotspot_profile TEXT DEFAULT ''");
} catch (e) {}
try {
  db.exec("ALTER TABLE customers ADD COLUMN pppoe_password TEXT DEFAULT ''");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN pppoe_remote_address TEXT DEFAULT ''");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN wifi_ssid TEXT DEFAULT ''");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE customers ADD COLUMN nik TEXT DEFAULT ''");
} catch (e) { /* ignore if already exists */ }
try { db.exec("ALTER TABLE customers ADD COLUMN birth_date TEXT DEFAULT ''"); } catch(e) {}
// Audit38 #1: serial ONU pelanggan kolom nyata (dulu hanya
// dirujuk query tanpa pernah dibuat) agar mapping ACS
// admin=teknisi=perintah=WA satu definisi.
try { db.exec("ALTER TABLE customers ADD COLUMN onu_sn TEXT DEFAULT ''"); } catch(e) {}
try {
  db.exec("ALTER TABLE customers ADD COLUMN collector_id INTEGER REFERENCES collectors(id) ON DELETE SET NULL");
} catch (e) { /* ignore if already exists */ }
try {
  db.exec("ALTER TABLE collectors ADD COLUMN auto_approve INTEGER DEFAULT 0");
} catch (e) { /* ignore if already exists */ }
try { db.exec("ALTER TABLE odps ADD COLUMN port_capacity INTEGER NOT NULL DEFAULT 16"); } catch (e) { /* ignore if already exists */ }

// Kolom untuk PPN & ULO/USO pada tabel packages
try { db.exec("ALTER TABLE packages ADD COLUMN use_ppn INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN ppn_percentage REAL DEFAULT 11.0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN use_uso INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN uso_percentage REAL DEFAULT 1.75"); } catch (e) {}

// Kolom untuk Prepaid / Prabayar pada packages dan customers
try { db.exec("ALTER TABLE packages ADD COLUMN billing_type TEXT DEFAULT 'postpaid'"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN duration_days INTEGER DEFAULT 30"); } catch (e) {}
try { db.exec("ALTER TABLE customers ADD COLUMN expired_at DATETIME DEFAULT NULL"); } catch (e) {}

// Kolom untuk Tiket Bantuan (Foto & Catatan Teknisi)
try { db.exec("ALTER TABLE tickets ADD COLUMN technician_notes TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE tickets ADD COLUMN photos TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE tickets ADD COLUMN photo_metadata TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE tickets ADD COLUMN customer_photos TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE tickets ADD COLUMN customer_photo_metadata TEXT DEFAULT ''"); } catch (e) {}

// Kolom untuk Payment Gateway di tabel invoices
try { db.exec("ALTER TABLE invoices ADD COLUMN payment_gateway TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN payment_order_id TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN payment_link TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN payment_reference TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN payment_payload TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN payment_expires_at DATETIME"); } catch (e) {}

// Kolom untuk QRIS statis (semi-otomatis via nominal unik)
try { db.exec("ALTER TABLE invoices ADD COLUMN qris_unique_code INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN qris_amount_unique INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN qris_assigned_at DATETIME"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN qris_snapshot_ids TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN qris_snapshot_total INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN qris_paid_notif_id INTEGER"); } catch (e) {}

// Kolom untuk QRIS statis pada voucher publik
try { db.exec("ALTER TABLE public_voucher_orders ADD COLUMN qris_unique_code INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE public_voucher_orders ADD COLUMN qris_amount_unique INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE public_voucher_orders ADD COLUMN qris_assigned_at DATETIME"); } catch (e) {}
try { db.exec("ALTER TABLE public_voucher_orders ADD COLUMN qris_paid_notif_id INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE public_voucher_orders ADD COLUMN proof_url TEXT DEFAULT ''"); } catch (e) {}

// Kolom untuk QRIS pada top-up pelanggan
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_unique_code INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_amount_unique INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_assigned_at DATETIME"); } catch (e) {}
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_paid_notif_id INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE webhook_payment_notifs ADD COLUMN matched_topup_request_id INTEGER"); } catch (e) {}

// Kolom untuk Login OLT (Web/API)
try { db.exec("ALTER TABLE olts ADD COLUMN web_user TEXT DEFAULT 'admin'"); } catch (e) {}
try { db.exec("ALTER TABLE olts ADD COLUMN web_password TEXT DEFAULT 'admin'"); } catch (e) {}
try { db.exec("ALTER TABLE olts ADD COLUMN api_base_url TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE olts ADD COLUMN telnet_port INTEGER DEFAULT 23"); } catch (e) {}
try { db.exec("ALTER TABLE olts ADD COLUMN enable_password TEXT"); } catch (e) {}

try { db.exec("ALTER TABLE voucher_batches ADD COLUMN updated_at DATETIME DEFAULT (NOW_LOCAL())"); } catch (e) {}
try { db.exec("ALTER TABLE vouchers ADD COLUMN last_seen_comment TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE vouchers ADD COLUMN last_seen_uptime TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE vouchers ADD COLUMN last_seen_at DATETIME"); } catch (e) {}
try { db.exec("ALTER TABLE voucher_batches ADD COLUMN mode TEXT DEFAULT 'voucher'"); } catch (e) {}
try { db.exec("ALTER TABLE voucher_batches ADD COLUMN charset TEXT DEFAULT 'numbers'"); } catch (e) {}

// Relasi notifikasi webhook → invoice (untuk audit)
try { db.exec("ALTER TABLE webhook_payment_notifs ADD COLUMN matched_invoice_id INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE webhook_payment_notifs ADD COLUMN matched_voucher_order_id INTEGER"); } catch (e) {}

try { db.exec("ALTER TABLE agent_transactions ADD COLUMN provider TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_sku TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_target TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_ref_id TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_trx_id TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_sn TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_status TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_message TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_price INTEGER NOT NULL DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE agent_transactions ADD COLUMN digi_refunded INTEGER NOT NULL DEFAULT 0"); } catch (e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_agent_tx_digi_ref ON agent_transactions(digi_ref_id)"); } catch (e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_agent_tx_type ON agent_transactions(type)"); } catch (e) {}
try { db.exec("ALTER TABLE public_ppob_orders ADD COLUMN digi_ref_id TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE public_ppob_orders ADD COLUMN wa_sent INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_public_ppob_orders_ref ON public_ppob_orders(digi_ref_id)"); } catch (e) {}
try { db.exec("ALTER TABLE agents ADD COLUMN router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL"); } catch (e) {}

// Kolom untuk Dynamic Speed & FUP di tabel packages
try { db.exec("ALTER TABLE packages ADD COLUMN night_speed_down INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN night_speed_up INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN fup_limit_gb INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN fup_speed_down INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN use_night_speed INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN night_profile_name TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN use_fup INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN fup_profile_name TEXT"); } catch (e) {}

// Promo harga & prorata tagihan pertama (per paket + counter per pelanggan)
try { db.exec("ALTER TABLE packages ADD COLUMN promo_price INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN promo_cycles INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN prorate_first_invoice INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN router_id INTEGER REFERENCES routers(id) ON DELETE SET NULL"); } catch (e) {}
try { db.exec("ALTER TABLE packages ADD COLUMN router_id INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE customers ADD COLUMN promo_cycles_used INTEGER DEFAULT 0"); } catch (e) {}

// Tabel untuk Tracking Pemakaian (Usage) Pelanggan
db.exec(`
  CREATE TABLE IF NOT EXISTS customer_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    period_month INTEGER NOT NULL,
    period_year INTEGER NOT NULL,
    bytes_in INTEGER DEFAULT 0,
    bytes_out INTEGER DEFAULT 0,
    last_total_bytes_in INTEGER DEFAULT 0, -- Untuk menghitung delta
    last_total_bytes_out INTEGER DEFAULT 0,
    updated_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(customer_id, period_month, period_year)
  );
  CREATE INDEX IF NOT EXISTS idx_usage_customer ON customer_usage(customer_id);
  CREATE INDEX IF NOT EXISTS idx_usage_period ON customer_usage(period_month, period_year);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS digiflazz_products (
    sku TEXT PRIMARY KEY,
    product_name TEXT NOT NULL,
    category TEXT DEFAULT '',
    brand TEXT DEFAULT '',
    price_modal INTEGER NOT NULL DEFAULT 0,
    price_sell INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 1,
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS digiflazz_sync_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    total INTEGER NOT NULL DEFAULT 0,
    inserted INTEGER NOT NULL DEFAULT 0,
    updated INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 0,
    inactive INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE INDEX IF NOT EXISTS idx_digiflazz_products_cat ON digiflazz_products(category);
  CREATE INDEX IF NOT EXISTS idx_digiflazz_products_brand ON digiflazz_products(brand);
  CREATE INDEX IF NOT EXISTS idx_digiflazz_products_status ON digiflazz_products(status);
  CREATE INDEX IF NOT EXISTS idx_digiflazz_sync_created ON digiflazz_sync_logs(created_at);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS digiflazz_webhook_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ref_id TEXT DEFAULT '',
    status TEXT DEFAULT '',
    signature TEXT DEFAULT '',
    signature_ok INTEGER NOT NULL DEFAULT 0,
    matched_agent_tx_id INTEGER,
    ip TEXT DEFAULT '',
    payload TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE INDEX IF NOT EXISTS idx_digiflazz_webhook_created ON digiflazz_webhook_logs(created_at);
  CREATE INDEX IF NOT EXISTS idx_digiflazz_webhook_ref ON digiflazz_webhook_logs(ref_id);
`);

// ─── ATTENDANCE / ABSENSI KARYAWAN ───────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_type TEXT NOT NULL, -- technician, admin, cashier, collector
    employee_id INTEGER NOT NULL,
    employee_name TEXT NOT NULL,
    check_in_time DATETIME NOT NULL,
    check_in_lat TEXT DEFAULT '',
    check_in_lng TEXT DEFAULT '',
    check_in_note TEXT DEFAULT '',
    check_in_photo TEXT DEFAULT '', -- Path to check-in photo
    check_out_time DATETIME,
    check_out_lat TEXT DEFAULT '',
    check_out_lng TEXT DEFAULT '',
    check_out_note TEXT DEFAULT '',
    check_out_photo TEXT DEFAULT '', -- Path to check-out photo
    work_duration_minutes INTEGER DEFAULT 0,
    status TEXT DEFAULT 'checked_in', -- checked_in, checked_out
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE INDEX IF NOT EXISTS idx_attendance_employee ON attendance(employee_type, employee_id);
  CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date(check_in_time));
  CREATE INDEX IF NOT EXISTS idx_attendance_status ON attendance(status);
`);

try {
  const attendanceColumns = db.prepare('PRAGMA table_info(attendance)').all().map(c => c.name);
  if (!attendanceColumns.includes('check_in_photo')) {
    db.exec("ALTER TABLE attendance ADD COLUMN check_in_photo TEXT DEFAULT ''");
  }
  if (!attendanceColumns.includes('check_out_photo')) {
    db.exec("ALTER TABLE attendance ADD COLUMN check_out_photo TEXT DEFAULT ''");
  }
  // Anti-pakai-ulang selfie absensi: hash berkas + waktu ambil foto.
  for (const col of ['check_in_photo_sha256', 'check_out_photo_sha256',
    'check_in_photo_captured_at', 'check_out_photo_captured_at']) {
    if (!attendanceColumns.includes(col)) {
      db.exec(`ALTER TABLE attendance ADD COLUMN ${col} TEXT DEFAULT ''`);
    }
  }
  // Audit 22 #7: penanda absen offline (waktu tercatat = cap
  // selfie, bukan waktu sinkron).
  for (const col of ['check_in_offline', 'check_out_offline']) {
    if (!attendanceColumns.includes(col)) {
      db.exec(`ALTER TABLE attendance ADD COLUMN ${col} INTEGER DEFAULT 0`);
    }
  }
  // Index unik parsial hash+akun (masuk & pulang terpisah): balapan
  // dua request foto sama untuk akun sama ditolak database, bukan
  // hanya cek-lalu-tulis aplikasi. DB lama yang SUDAH berisi
  // duplikat tidak boleh menggagalkan start: cek dulu, bila ada
  // duplikat index unik dilewati (cek transaksi di
  // attendanceService tetap menolak pakai-ulang baru) dan dicatat.
  for (const [col, idx] of [
    ['check_in_photo_sha256', 'uq_attendance_checkin_photo_hash_account'],
    ['check_out_photo_sha256', 'uq_attendance_checkout_photo_hash_account']
  ]) {
    try {
      const dup = db.prepare(
        `SELECT 1 AS x FROM attendance
          WHERE ${col} IS NOT NULL AND ${col} <> ''
          GROUP BY employee_type, employee_id, ${col}
          HAVING COUNT(*) > 1 LIMIT 1`).get();
      if (dup) {
        console.warn(`[DB] Index unik ${idx} dilewati: data lama sudah berisi hash foto duplikat untuk akun sama. Pakai-ulang baru tetap ditolak cek transaksi.`);
        continue;
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${idx}
        ON attendance(employee_type, employee_id, ${col})
        WHERE ${col} IS NOT NULL AND ${col} <> ''`);
    } catch (e) {
      console.warn(`[DB] Index unik ${idx} belum terpasang: ${e.message}`);
    }
  }
  // Audit 13 #26: unik GLOBAL per kolom hash (bukan hanya per akun)
  // + trigger lintas kolom masuk/pulang, agar balapan lintas akun/
  // fase tetap ditolak database. Data lama duplikat: index dilewati
  // dengan peringatan (startup tidak gagal), trigger hanya menolak
  // penulisan hash BARU yang duplikat.
  for (const [col, other, idx] of [
    ['check_in_photo_sha256', 'check_out_photo_sha256', 'uq_attendance_checkin_photo_hash_global'],
    ['check_out_photo_sha256', 'check_in_photo_sha256', 'uq_attendance_checkout_photo_hash_global']
  ]) {
    try {
      const dup = db.prepare(
        `SELECT 1 AS x FROM attendance
          WHERE ${col} IS NOT NULL AND ${col} <> ''
          GROUP BY ${col} HAVING COUNT(*) > 1 LIMIT 1`).get();
      if (dup) {
        console.warn(`[DB] Index unik global ${idx} dilewati: data lama sudah berisi hash foto duplikat. Trigger + cek aplikasi tetap menolak pakai-ulang baru.`);
      } else {
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${idx}
          ON attendance(${col}) WHERE ${col} IS NOT NULL AND ${col} <> ''`);
      }
      // Migrasi versi trigger: definisi lama (IF NOT EXISTS) tidak
      // pernah terbarui; drop lalu buat definisi audit14 yang juga
      // menolak hash masuk=pulang dalam SATU baris insert baru.
      db.exec(`DROP TRIGGER IF EXISTS trg_attendance_${col}_global_insert`);
      db.exec(`DROP TRIGGER IF EXISTS trg_attendance_${col}_global_update`);
      db.exec(`CREATE TRIGGER trg_attendance_${col}_global_insert
        BEFORE INSERT ON attendance
        WHEN NEW.${col} IS NOT NULL AND NEW.${col} <> ''
          AND (NEW.${other} = NEW.${col} OR EXISTS (
          SELECT 1 FROM attendance WHERE check_in_photo_sha256 = NEW.${col}
             OR check_out_photo_sha256 = NEW.${col}))
        BEGIN SELECT RAISE(ABORT, 'Foto selfie sudah pernah dipakai'); END`);
      db.exec(`CREATE TRIGGER trg_attendance_${col}_global_update
        BEFORE UPDATE OF ${col} ON attendance
        WHEN NEW.${col} IS NOT NULL AND NEW.${col} <> ''
          AND (OLD.${col} IS NULL OR OLD.${col} <> NEW.${col})
          AND (NEW.${other} = NEW.${col} OR EXISTS (
            SELECT 1 FROM attendance WHERE id <> NEW.id AND (
              check_in_photo_sha256 = NEW.${col} OR check_out_photo_sha256 = NEW.${col})))
        BEGIN SELECT RAISE(ABORT, 'Foto selfie sudah pernah dipakai'); END`);
    } catch (e) {
      console.warn(`[DB] Penjaga hash global ${col} belum terpasang: ${e.message}`);
    }
  }
  // Satu record terbuka per karyawan (re-check-in sesudah pulang
  // tetap boleh). Duplikat lama: index dilewati + peringatan,
  // guard transaksi attendanceService tetap jalan.
  try {
    const dupOpen = db.prepare(
      `SELECT 1 AS x FROM attendance
        WHERE status = 'checked_in' AND check_out_time IS NULL
        GROUP BY employee_type, employee_id HAVING COUNT(*) > 1 LIMIT 1`).get();
    if (dupOpen) {
      console.warn('[DB] Index unik absensi terbuka dilewati: data lama berisi record terbuka ganda. Guard transaksi tetap menolak check-in ganda baru.');
    } else {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_one_open_employee
        ON attendance(employee_type, employee_id)
        WHERE status = 'checked_in' AND check_out_time IS NULL`);
    }
  } catch (e) {
    console.warn(`[DB] Index unik absensi terbuka belum terpasang: ${e.message}`);
  }
} catch (e) {}

/**
 * Helper untuk App Settings (Database)
 */
const getAppSetting = (key, defaultValue = null) => {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : defaultValue;
  } catch (e) {
    return defaultValue;
  }
};

const saveAppSetting = (key, value) => {
  try {
    const jsonValue = JSON.stringify(value);
    db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, (NOW_LOCAL()))').run(key, jsonValue);
    return true;
  } catch (e) {
    console.error(`[DB] Error saving setting ${key}:`, e.message);
    return false;
  }
};

// ─── PAYROLL / GAJI KARYAWAN ─────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS payroll_settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_type TEXT NOT NULL,
    employee_id INTEGER NOT NULL,
    base_salary INTEGER DEFAULT 0,
    transport_allowance INTEGER DEFAULT 0,
    meal_allowance INTEGER DEFAULT 0,
    phone_allowance INTEGER DEFAULT 0,
    other_allowance INTEGER DEFAULT 0,
    other_allowance_note TEXT DEFAULT '',
    absence_deduction_per_day INTEGER DEFAULT 0,
    bonus_per_ticket INTEGER DEFAULT 0,
    commission_percentage REAL DEFAULT 0,
    working_days_per_month INTEGER DEFAULT 26,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(employee_type, employee_id)
  );

  CREATE TABLE IF NOT EXISTS payroll_slips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_type TEXT NOT NULL,
    employee_id INTEGER NOT NULL,
    employee_name TEXT NOT NULL,
    period_month INTEGER NOT NULL,
    period_year INTEGER NOT NULL,
    base_salary INTEGER DEFAULT 0,
    transport_allowance INTEGER DEFAULT 0,
    meal_allowance INTEGER DEFAULT 0,
    phone_allowance INTEGER DEFAULT 0,
    other_allowance INTEGER DEFAULT 0,
    other_allowance_note TEXT DEFAULT '',
    working_days INTEGER DEFAULT 0,
    absent_days INTEGER DEFAULT 0,
    late_days INTEGER DEFAULT 0,
    overtime_hours REAL DEFAULT 0,
    total_tickets_resolved INTEGER DEFAULT 0,
    total_collection_amount INTEGER DEFAULT 0,
    ticket_bonus INTEGER DEFAULT 0,
    collection_commission INTEGER DEFAULT 0,
    overtime_bonus INTEGER DEFAULT 0,
    absence_deduction INTEGER DEFAULT 0,
    late_deduction INTEGER DEFAULT 0,
    other_deduction INTEGER DEFAULT 0,
    other_deduction_note TEXT DEFAULT '',
    gross_salary INTEGER DEFAULT 0,
    total_deductions INTEGER DEFAULT 0,
    net_salary INTEGER DEFAULT 0,
    status TEXT DEFAULT 'draft',
    approved_at DATETIME,
    paid_at DATETIME,
    notes TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    UNIQUE(employee_type, employee_id, period_month, period_year)
  );

  CREATE INDEX IF NOT EXISTS idx_payroll_settings_emp ON payroll_settings(employee_type, employee_id);
  CREATE INDEX IF NOT EXISTS idx_payroll_slips_emp ON payroll_slips(employee_type, employee_id);
  CREATE INDEX IF NOT EXISTS idx_payroll_slips_period ON payroll_slips(period_month, period_year);
  CREATE INDEX IF NOT EXISTS idx_payroll_slips_status ON payroll_slips(status);
`);

// ─── BUILT-IN ACS (TR-069) ──────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS acs_devices (
    id TEXT PRIMARY KEY,
    serial_number TEXT,
    manufacturer TEXT,
    product_class TEXT,
    oui TEXT,
    software_version TEXT,
    hardware_version TEXT,
    ip_address TEXT,
    connection_request_url TEXT,
    connection_request_user TEXT,
    connection_request_pass TEXT,
    tags TEXT DEFAULT '[]',
    params TEXT DEFAULT '{}',
    last_inform DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE TABLE IF NOT EXISTS acs_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    name TEXT NOT NULL,
    payload TEXT DEFAULT '{}',
    status TEXT DEFAULT 'pending',
    result TEXT,
    retry_count INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL())
  );

  CREATE INDEX IF NOT EXISTS idx_acs_devices_sn ON acs_devices(serial_number);
  CREATE INDEX IF NOT EXISTS idx_acs_devices_inform ON acs_devices(last_inform);
  CREATE INDEX IF NOT EXISTS idx_acs_tasks_device ON acs_tasks(device_id);
  CREATE INDEX IF NOT EXISTS idx_acs_tasks_status ON acs_tasks(status);
`);

// Tambahkan kategori pengeluaran default jika belum ada
try {
  db.exec(`
    INSERT OR IGNORE INTO expense_categories (name, parent_id, description, icon, color) VALUES
    ('Perangkat', NULL, 'Pembelian perangkat jaringan', 'bi bi-router', '#3b82f6'),
    ('Utilitas', NULL, 'Biaya utilitas (listrik, internet, dll)', 'bi bi-lightning-charge', '#f59e0b'),
    ('Gaji & Tunjangan', NULL, 'Gaji karyawan dan tunjangan', 'bi bi-wallet2', '#10b981'),
    ('Maintenance', NULL, 'Biaya perawatan dan perbaikan', 'bi bi-tools', '#ef4444'),
    ('Operasional', NULL, 'Biaya operasional lainnya', 'bi bi-briefcase', '#8b5cf6');
  `);
} catch (e) {}

// Safe migration for PPOB Digiflazz sell_price
try {
  const digiCols = db.prepare("PRAGMA table_info(digiflazz_staff_transactions)").all();
  if (!digiCols.find(c => c.name === 'sell_price')) {
    db.exec("ALTER TABLE digiflazz_staff_transactions ADD COLUMN sell_price INTEGER NOT NULL DEFAULT 0");
  }
} catch(e) {
  console.error('Failed to migrate digiflazz_staff_transactions:', e);
}

// Safe migration: tambah kolom balance, area, dan is_radius ke tabel customers, collectors, dan technicians
try {
  const custCols = db.prepare("PRAGMA table_info(customers)").all();
  if (!custCols.find(c => c.name === 'balance')) {
    db.exec("ALTER TABLE customers ADD COLUMN balance INTEGER NOT NULL DEFAULT 0");
  }
  if (!custCols.find(c => c.name === 'area')) {
    db.exec("ALTER TABLE customers ADD COLUMN area TEXT DEFAULT ''");
  }
  if (!custCols.find(c => c.name === 'is_radius')) {
    db.exec("ALTER TABLE customers ADD COLUMN is_radius INTEGER DEFAULT 1");
  }

  const colCols = db.prepare("PRAGMA table_info(collectors)").all();
  if (!colCols.find(c => c.name === 'area')) {
    db.exec("ALTER TABLE collectors ADD COLUMN area TEXT DEFAULT ''");
  }

  const techCols = db.prepare("PRAGMA table_info(technicians)").all();
  if (!techCols.find(c => c.name === 'area')) {
    db.exec("ALTER TABLE technicians ADD COLUMN area TEXT DEFAULT ''");
  }

  const pkgCols = db.prepare("PRAGMA table_info(packages)").all();
  if (!pkgCols.find(c => c.name === 'speed_down_upto')) {
    db.exec("ALTER TABLE packages ADD COLUMN speed_down_upto INTEGER DEFAULT 0");
  }
  if (!pkgCols.find(c => c.name === 'speed_up_upto')) {
    db.exec("ALTER TABLE packages ADD COLUMN speed_up_upto INTEGER DEFAULT 0");
  }
} catch(e) {
  console.error('Failed to migrate customer columns:', e);
}

// Safe migration: sync area-area yang sudah pernah diinput ke tabel areas
try {
  const hasCustArea = db.prepare("PRAGMA table_info(customers)").all().some(c => c.name === 'area');
  const hasColArea = db.prepare("PRAGMA table_info(collectors)").all().some(c => c.name === 'area');
  const hasTechArea = db.prepare("PRAGMA table_info(technicians)").all().some(c => c.name === 'area');

  const syncQueries = [];
  if (hasCustArea) syncQueries.push("SELECT area FROM customers WHERE area IS NOT NULL AND TRIM(area) != ''");
  if (hasColArea) syncQueries.push("SELECT area FROM collectors WHERE area IS NOT NULL AND TRIM(area) != ''");
  if (hasTechArea) syncQueries.push("SELECT area FROM technicians WHERE area IS NOT NULL AND TRIM(area) != ''");

  if (syncQueries.length > 0) {
    db.exec(`
      INSERT OR IGNORE INTO areas (name)
      SELECT DISTINCT TRIM(area) FROM (
        ` + syncQueries.join(' UNION ') + `
      );
    `);
  }
} catch(e) {}

// Safe migration: public_donation_orders table & indexes
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_donation_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      donor_name TEXT,
      donor_phone TEXT NOT NULL,
      amount INTEGER NOT NULL DEFAULT 0,
      qris_amount_unique INTEGER,
      qris_unique_code INTEGER,
      notes TEXT,
      status TEXT DEFAULT 'pending',
      paid_at DATETIME,
      qris_paid_notif_id INTEGER,
      activation_code TEXT DEFAULT '',
      wa_sent INTEGER DEFAULT 0,
      wa_sent_at DATETIME,
      wa_error TEXT,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_donation_orders_status ON public_donation_orders(status);
    CREATE INDEX IF NOT EXISTS idx_donation_orders_unique ON public_donation_orders(qris_amount_unique, status);
  `);

  const colNotifs = db.prepare("PRAGMA table_info(webhook_payment_notifs)").all();
  if (colNotifs.length > 0 && !colNotifs.some(c => c.name === 'matched_donation_order_id')) {
    db.exec("ALTER TABLE webhook_payment_notifs ADD COLUMN matched_donation_order_id INTEGER");
  }
} catch(e) {
  console.error('Failed to migrate public_donation_orders:', e);
}

// Safe migration: inventory enhancements (remaining_stock, recipient, reference_no, price, supplier)
try {
  const colLogs = db.prepare("PRAGMA table_info(inventory_logs)").all();
  if (colLogs.length > 0) {
    if (!colLogs.some(c => c.name === 'remaining_stock')) {
      db.exec("ALTER TABLE inventory_logs ADD COLUMN remaining_stock INTEGER DEFAULT 0");
    }
    if (!colLogs.some(c => c.name === 'recipient')) {
      db.exec("ALTER TABLE inventory_logs ADD COLUMN recipient TEXT DEFAULT ''");
    }
    if (!colLogs.some(c => c.name === 'reference_no')) {
      db.exec("ALTER TABLE inventory_logs ADD COLUMN reference_no TEXT DEFAULT ''");
    }
  }

  const colStock = db.prepare("PRAGMA table_info(inventory_stock)").all();
  if (colStock.length > 0) {
    if (!colStock.some(c => c.name === 'price')) {
      db.exec("ALTER TABLE inventory_stock ADD COLUMN price INTEGER DEFAULT 0");
    }
    if (!colStock.some(c => c.name === 'supplier')) {
      db.exec("ALTER TABLE inventory_stock ADD COLUMN supplier TEXT DEFAULT ''");
    }
  }
} catch (e) {
  console.error('Failed to migrate inventory columns:', e);
}

// ─── API TEKNISI LENGKAP (migrasi aditif, idempotent) ───────────────────────
// Hanya menambah kolom/tabel baru. Data lama tidak diubah/dihapus.
// Nilai yang belum pernah diisi tetap NULL/kosong — API wajib jujur, tidak mengarang.
try {
  const addColumnIfMissing = (table, column, definition) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (cols.length && !cols.some(c => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };

  // Tiket: jadwal, prioritas, darurat, hasil kerja, garansi, penilaian.
  addColumnIfMissing('tickets', 'priority', "TEXT DEFAULT 'normal'"); // low|normal|high|urgent
  addColumnIfMissing('tickets', 'category', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'scheduled_at', 'DATETIME');
  addColumnIfMissing('tickets', 'due_at', 'DATETIME');
  addColumnIfMissing('tickets', 'source', "TEXT DEFAULT ''"); // customer|admin|tech|emergency
  addColumnIfMissing('tickets', 'is_emergency', 'INTEGER DEFAULT 0');
  addColumnIfMissing('tickets', 'emergency_group_id', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'started_trip_at', 'DATETIME');
  addColumnIfMissing('tickets', 'arrived_at', 'DATETIME');
  addColumnIfMissing('tickets', 'work_started_at', 'DATETIME');
  addColumnIfMissing('tickets', 'completed_at', 'DATETIME');
  addColumnIfMissing('tickets', 'completion_notes', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'checklist_json', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'customer_signature_path', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'signature_name', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'signed_at', 'DATETIME');
  // Penerimaan pekerjaan tanpa tanda tangan (Imam 2026-12-23): nama
  // penerima + centang "Pekerjaan diterima" + foto sesudah. Kolom tanda
  // tangan lama dipertahankan untuk data/antrean aplikasi lama.
  addColumnIfMissing('tickets', 'receiver_name', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'work_accepted', 'INTEGER DEFAULT 0');
  addColumnIfMissing('tickets', 'work_accepted_at', 'DATETIME');
  addColumnIfMissing('tickets', 'warranty_days', 'INTEGER');
  addColumnIfMissing('tickets', 'warranty_until', 'DATETIME');
  addColumnIfMissing('tickets', 'rating_stars', 'INTEGER');
  addColumnIfMissing('tickets', 'rating_comment', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'rated_at', 'DATETIME');
  addColumnIfMissing('tickets', 'tools_left', "TEXT DEFAULT ''");
  addColumnIfMissing('tickets', 'optical_rx_dbm', 'REAL');
  addColumnIfMissing('tickets', 'optical_tx_dbm', 'REAL');
  addColumnIfMissing('tickets', 'attenuation_db', 'REAL');
  addColumnIfMissing('tickets', 'optical_recorded_at', 'DATETIME');
  addColumnIfMissing('tickets', 'optical_source', "TEXT DEFAULT ''"); // manual|acs|olt
  addColumnIfMissing('tickets', 'speedtest_down_mbps', 'REAL');
  addColumnIfMissing('tickets', 'speedtest_up_mbps', 'REAL');
  addColumnIfMissing('tickets', 'speedtest_ping_ms', 'REAL');
  addColumnIfMissing('tickets', 'speedtest_at', 'DATETIME');
  addColumnIfMissing('tickets', 'client_ticket_id', "TEXT DEFAULT ''");

  // ODP: kolom lama yang dirujuk kode pasang-baru (used_ports) sebenarnya belum ada.
  // API menghitung port terpakai dari customers.odp_id/pon_port; kolom ini hanya kompatibilitas.
  addColumnIfMissing('odps', 'used_ports', 'INTEGER DEFAULT 0');
  addColumnIfMissing('odps', 'photo_path', "TEXT DEFAULT ''");

  // Inventory log: kaitan ke tiket/teknisi + referensi idempotent dari aplikasi.
  addColumnIfMissing('inventory_logs', 'ticket_id', 'INTEGER');
  addColumnIfMissing('inventory_logs', 'technician_id', 'INTEGER');
  addColumnIfMissing('inventory_logs', 'client_ref', "TEXT DEFAULT ''");
  addColumnIfMissing('inventory_stock', 'holder_technician_id', 'INTEGER');

  db.exec(`
    CREATE TABLE IF NOT EXISTS tech_ticket_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL, -- taken|trip_started|arrived|work_started|note|completed|cancelled
      note TEXT DEFAULT '',
      lat REAL, lng REAL, accuracy_m REAL,
      client_event_id TEXT,
      client_created_at DATETIME,
      metadata_json TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, client_event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_events_ticket ON tech_ticket_events(ticket_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tech_events_tech ON tech_ticket_events(technician_id, created_at);

    CREATE TABLE IF NOT EXISTS tech_ticket_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      phase TEXT NOT NULL DEFAULT 'other', -- before|after|other
      file_path TEXT NOT NULL,
      file_name TEXT DEFAULT '',
      mime_type TEXT DEFAULT '',
      size_bytes INTEGER DEFAULT 0,
      sha256 TEXT DEFAULT '',
      source TEXT DEFAULT '', -- camera|gallery (klaim aplikasi, dicatat apa adanya)
      is_live_camera INTEGER DEFAULT 0,
      captured_at DATETIME,
      lat REAL, lng REAL, accuracy_m REAL,
      technician_name TEXT DEFAULT '',
      customer_name TEXT DEFAULT '',
      watermark_text TEXT DEFAULT '',
      client_photo_id TEXT,
      metadata_json TEXT DEFAULT '{}',
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, client_photo_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_photos_ticket ON tech_ticket_photos(ticket_id, phase);

    CREATE TABLE IF NOT EXISTS tech_ticket_materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
      stock_id INTEGER REFERENCES inventory_stock(id) ON DELETE SET NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit TEXT DEFAULT 'pcs',
      note TEXT DEFAULT '',
      client_item_id TEXT,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, client_item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_materials_ticket ON tech_ticket_materials(ticket_id);

    CREATE TABLE IF NOT EXISTS tech_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      technician_id INTEGER NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
      ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
      sender_role TEXT NOT NULL, -- tech|admin
      sender_id INTEGER DEFAULT 0,
      sender_name TEXT DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      attachment_path TEXT DEFAULT '',
      is_read_by_tech INTEGER DEFAULT 0,
      is_read_by_admin INTEGER DEFAULT 0,
      client_message_id TEXT,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(sender_role, sender_id, client_message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_chat_tech ON tech_chat_messages(technician_id, id);
    CREATE INDEX IF NOT EXISTS idx_tech_chat_ticket ON tech_chat_messages(ticket_id, id);

    -- Arsip chat per tiket: snapshot transkrip agar tetap utuh walau tiket
    -- selesai/dihapus (chat live memakai ON DELETE SET NULL).
    CREATE TABLE IF NOT EXISTS ticket_chat_archives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL UNIQUE,
      ticket_subject TEXT DEFAULT '',
      customer_name TEXT DEFAULT '',
      technician_name TEXT DEFAULT '',
      ticket_status TEXT DEFAULT '',
      message_count INTEGER NOT NULL DEFAULT 0,
      first_message_at TEXT DEFAULT '',
      last_message_at TEXT DEFAULT '',
      transcript_json TEXT NOT NULL DEFAULT '[]',
      transcript_hash TEXT NOT NULL DEFAULT '',
      archived_by TEXT DEFAULT '',
      archived_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_archives_updated
      ON ticket_chat_archives(updated_at DESC);

    -- Chat teknisi <-> pelanggan per tiket; admin melihat semua percakapan.
    CREATE TABLE IF NOT EXISTS ticket_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      sender_role TEXT NOT NULL, -- customer|tech|admin
      sender_id INTEGER DEFAULT 0,
      sender_name TEXT DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      is_read_by_customer INTEGER DEFAULT 0,
      is_read_by_tech INTEGER DEFAULT 0,
      is_read_by_admin INTEGER DEFAULT 0,
      client_message_id TEXT,
      profanity_flagged INTEGER DEFAULT 0,
      profanity_words TEXT DEFAULT '',
      profanity_strong INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(sender_role, sender_id, client_message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_ticket ON ticket_chat_messages(ticket_id, id);
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_customer ON ticket_chat_messages(customer_id, id);
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_tech ON ticket_chat_messages(technician_id, id);

    CREATE TABLE IF NOT EXISTS tech_sop_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      category TEXT DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      version TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      created_by TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_tech_sop_active ON tech_sop_documents(is_active, sort_order);

    CREATE TABLE IF NOT EXISTS tech_daily_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      technician_id INTEGER NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
      report_date DATE NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      obstacles TEXT DEFAULT '',
      plan_tomorrow TEXT DEFAULT '',
      client_report_id TEXT,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, report_date),
      UNIQUE(technician_id, client_report_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_reports_tech ON tech_daily_reports(technician_id, report_date);

    CREATE TABLE IF NOT EXISTS tech_emergency_groups (
      id TEXT PRIMARY KEY,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      title TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      area TEXT DEFAULT '',
      odp_id INTEGER REFERENCES odps(id) ON DELETE SET NULL,
      customer_count INTEGER DEFAULT 0,
      ticket_count INTEGER DEFAULT 0,
      cause TEXT DEFAULT '',
      latitude REAL,
      longitude REAL,
      accuracy REAL,
      client_created_at TEXT DEFAULT '',
      client_request_id TEXT,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, client_request_id)
    );

    CREATE TABLE IF NOT EXISTS tech_ticket_ratings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      stars INTEGER NOT NULL,
      comment TEXT DEFAULT '',
      rated_by TEXT DEFAULT '', -- customer (dicatat teknisi saat serah terima)
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_tech_ratings_tech ON tech_ticket_ratings(technician_id, created_at);

    CREATE TABLE IF NOT EXISTS tech_sync_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      technician_id INTEGER NOT NULL,
      client_op_id TEXT NOT NULL,
      op_type TEXT NOT NULL DEFAULT '',
      ticket_id INTEGER,
      status TEXT NOT NULL DEFAULT 'ok', -- ok|error
      result_json TEXT DEFAULT '{}',
      error TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(technician_id, client_op_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_sync_tech ON tech_sync_operations(technician_id, created_at);
  `);
  // Audit 13 #20: klaim clientOpId sebelum eksekusi (status
  // 'processing' + claimed_at lease) agar crash/retry tidak
  // mengeksekusi operasi yang sama dua kali.
  try {
    const syncCols = db.prepare('PRAGMA table_info(tech_sync_operations)').all().map(c => c.name);
    if (!syncCols.includes('claimed_at')) {
      db.exec('ALTER TABLE tech_sync_operations ADD COLUMN claimed_at TEXT DEFAULT \'\'');
    }
    if (!syncCols.includes('updated_at')) {
      db.exec('ALTER TABLE tech_sync_operations ADD COLUMN updated_at TEXT DEFAULT \'\'');
    }
    if (!syncCols.includes('payload_fingerprint')) {
      db.exec('ALTER TABLE tech_sync_operations ADD COLUMN payload_fingerprint TEXT DEFAULT \'\'');
    }
  } catch (e) {
    console.warn('[DB] Migrasi claimed_at tech_sync_operations gagal:', e.message);
  }
  db.exec(`

    CREATE INDEX IF NOT EXISTS idx_tickets_tech_status ON tickets(technician_id, status);
    CREATE INDEX IF NOT EXISTS idx_tickets_scheduled ON tickets(scheduled_at);
    CREATE INDEX IF NOT EXISTS idx_tickets_due ON tickets(due_at);
    CREATE INDEX IF NOT EXISTS idx_tickets_emergency ON tickets(emergency_group_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_logs_client_ref
      ON inventory_logs(client_ref) WHERE client_ref IS NOT NULL AND client_ref != '';
  `);

  // Migrasi darurat massal lama: penyebab + GPS pelapor (database lama
  // belum punya kolom ini; CREATE TABLE di atas hanya untuk instalasi baru).
  const emergencyCols = db.prepare("PRAGMA table_info(tech_emergency_groups)").all().map(c => c.name);
  for (const [col, ddl] of [
    ['cause', "ALTER TABLE tech_emergency_groups ADD COLUMN cause TEXT DEFAULT ''"],
    ['latitude', 'ALTER TABLE tech_emergency_groups ADD COLUMN latitude REAL'],
    ['longitude', 'ALTER TABLE tech_emergency_groups ADD COLUMN longitude REAL'],
    ['accuracy', 'ALTER TABLE tech_emergency_groups ADD COLUMN accuracy REAL'],
    ['client_created_at', "ALTER TABLE tech_emergency_groups ADD COLUMN client_created_at TEXT DEFAULT ''"],
    ['target_signature', "ALTER TABLE tech_emergency_groups ADD COLUMN target_signature TEXT DEFAULT ''"]
  ]) {
    if (!emergencyCols.includes(col)) db.exec(ddl);
  }

  // Laporan stok teknisi wajib + verifikasi admin. Service tidak membuka
  // database sendiri saat dimuat (lazy), jadi aman dipanggil dari migrasi ini.
  require('../services/techStockReportService').ensureTechStockReportSchema(db);
  require('../services/techStockTransferService').ensureTechStockTransferSchema(db);
  // Audit32 uang: pagar skema idempoten (duplikat existing dicatat, tidak crash).
  try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db); } catch (e) { console.warn('[DB] Audit32 schema:', e.message); }
} catch (e) {
  console.error('Failed to migrate technician API tables:', e);
}

// Tugas umum SOP tanpa pelanggan: tickets.customer_id boleh NULL.
// Database lama NOT NULL dibangunk ulang hati-hati (backup VACUUM
// INTO dulu, transaksi, foreign_key_check); gagal = rollback,
// tabel lama utuh dan aplikasi tetap jalan.
try {
  const ticketMigration = require('./ticketsCustomerNullableMigration')
    .migrateTicketsCustomerNullable(db, {
      backupDir: path.join(dbDir, 'backups')
    });
  if (ticketMigration.migrated) {
    console.log('[DB] Migrasi tickets.customer_id boleh NULL selesai; backup: ' +
      ticketMigration.backupPath);
  }
} catch (e) {
  console.error('[DB] Migrasi tickets.customer_id gagal (data lama utuh):', e.message);
}

// Gudang teknisi v194 (paket teknisi 2027-01-01): migrasi aditif
// idempotent, backup VACUUM INTO rotasi 1 sebelum perubahan pertama.
// Hanya skema stok/tugas teknisi + pengeluaran lapangan teknisi;
// trigger username/area + kategori pengeluaran umum v194 tidak diambil.
try {
  const gudangMigration = require('../services/gudangV194Service')
    .migrateGudangV194(db, { backupDir: path.join(dbDir, 'backups') });
  if (gudangMigration.migrated) {
    console.log('[DB] Migrasi gudang v194 selesai; backup: ' +
      gudangMigration.backupPath);
  }
} catch (e) {
  console.error('[DB] Migrasi gudang v194 gagal (data lama utuh):', e.message);
}

module.exports = db;
module.exports.ensureTimestampColumns = ensureTimestampColumns;
module.exports.getAppSetting = getAppSetting;
module.exports.saveAppSetting = saveAppSetting;
