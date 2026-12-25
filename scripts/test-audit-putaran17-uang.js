'use strict';
/** Audit putaran 17 kelompok UANG: topup seller web method manual
 * saat gateway online, nominal unik topup seller manual di luar
 * registry, CSV formula injection, upload bukti bayar, route
 * lama agent-topup, open redirect /lang.
 * Lokal saja: DB in-memory, gateway/WA di-stub, tanpa
 * build/upload, tanpa mengubah matching gateway. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    pppoe_username TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'unpaid', period_month INTEGER,
    period_year INTEGER, qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00',
    paid_at TEXT, notes TEXT DEFAULT '');
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, profile_name TEXT,
    price INTEGER, buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    payment_expires_at TEXT, payment_order_id TEXT, proof_url TEXT,
    proof_status TEXT, proof_hash TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'pending', qris_unique_code INTEGER,
    qris_amount_unique INTEGER, qris_assigned_at TEXT, payment_expires_at TEXT,
    payment_order_id TEXT, payment_payload TEXT, paid_at TEXT,
    proof_url TEXT, proof_status TEXT, proof_hash TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
    status TEXT DEFAULT 'pending', qris_amount_unique INTEGER, phone TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT,
    phone TEXT DEFAULT '', balance INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
    password TEXT DEFAULT 'pw-agent');
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, amount INTEGER, payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '', payment_payload TEXT,
    payment_expires_at TEXT, status TEXT DEFAULT 'pending', paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00',
    updated_at TEXT DEFAULT '2026-12-24 09:00:00');
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, type TEXT, amount_buy INTEGER, amount_sell INTEGER,
    fee INTEGER, balance_before INTEGER, balance_after INTEGER, note TEXT,
    created_at TEXT DEFAULT '2026-12-24 10:00:00');
`);
const db = {
  prepare(sql) {
    const st = rawDb.prepare(sql);
    return { get: (...a) => st.get(...a), all: (...a) => st.all(...a), run: (...a) => st.run(...a) };
  },
  exec: (sql) => rawDb.exec(sql),
  transaction(fn) {
    return (...args) => {
      rawDb.exec('BEGIN');
      try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
      catch (e) { try { rawDb.exec('ROLLBACK'); } catch (_) {} throw e; }
    };
  },
};
const seed = (sql, ...a) => rawDb.prepare(sql).run(...a);
seed("INSERT INTO agents (id,username,name,phone,balance,is_active,password) VALUES (1,'seller1','Seller Satu','081300000001',100000,1,'pw-agent')");
seed("INSERT INTO customers VALUES (1,'Pelanggan Satu','081200000001','cust1','TAG1','active',0)");

// ---------- Settings + stub modul ----------
let currentSettings = {};
const gatewayCalls = [];
let tripayChannels = [{ code: 'QRIS', min_amount: 1000, max_amount: 10000000 }];
const notifyEvents = [];
function gwResult(prefix, inv) {
  return { success: true, link: 'https://pay.example/' + inv.id,
    order_id: inv.id, reference: inv.id, payload: {} };
}
const paymentSvcStub = {
  getTripayChannels: async () => tripayChannels,
  createMidtransTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'midtrans', amount: inv.amount, method }); return gwResult('midtrans', inv);
  },
  createXenditTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'xendit', amount: inv.amount, method }); return gwResult('xendit', inv);
  },
  createDuitkuTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'duitku', amount: inv.amount, method }); return gwResult('duitku', inv);
  },
  createTripayTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'tripay', amount: inv.amount, method }); return gwResult('tripay', inv);
  },
  isGatewayConfigured: (settings, g) => {
    const v = settings && settings[g + '_enabled'];
    return v === true || v === 'true' || v === 1 || v === '1';
  },
  resolvePaymentExpiresAt: () => null,
  gatewayDefaultExpiresAtIso: () => null,
  gatewayNoTransactionError: (m) => Object.assign(new Error(m), { code: 'GATEWAY_NO_TRANSACTION' }),
  isGatewayNoTransactionError: (e) => Boolean(e && e.code === 'GATEWAY_NO_TRANSACTION'),
  verifyTripayWebhook: () => true,
  verifyMidtransWebhook: () => true,
  verifyDuitkuWebhook: () => true,
  resolvePublicTokenSecret: () => 'test-secret',
  signPublicToken: (payload, secret) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    return body + '.' + sig;
  },
  verifyPublicToken: (token, secret) => {
    try {
      const [body, sig] = String(token || '').split('.');
      const want = crypto.createHmac('sha256', secret).update(body).digest('base64url');
      if (sig !== want) return null;
      return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch (_) { return null; }
  },
};
const settingsStub = {
  getSetting: (k, d) => (k in currentSettings ? currentSettings[k] : d),
  getSettings: () => currentSettings,
  getSettingsWithCache: () => currentSettings,
  saveSettings: () => {}, normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 0, saveBroadcastDelaySeconds: () => {},
  getNowLocal: () => '2026-12-24 10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({}), getNowLocalISO: () => '2026-12-24T10:00:00',
  formatDateLocal: (v) => String(v || ''), formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''), parseDateInTimezone: (v) => new Date(v),
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) return settingsStub;
  // Audit33 integrasi: service uang asli (bukan generic stub)
  // agar offset hutang/konfirmasi secret teruji perilaku nyata.
  if (/services\/moneyAudit3[23]Service(\.js)?$/.test(request) ||
      /services\/moneyReversalService(\.js)?$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/services\/paymentService$/.test(request)) return paymentSvcStub;
  if (/services\/paymentNotifyService$/.test(request)) {
    return { notifyPaymentAdmin: (ev) => { notifyEvents.push(ev); } };
  }
  if (/services\/techWaNotifyService$/.test(request)) {
    return { enqueuePaymentCustomer: () => ({ queued: 0 }) };
  }
  if (/services\/agentService$/.test(request)) {
    return {
      getAgentById: (id) => db.prepare('SELECT * FROM agents WHERE id=?').get(id) || null,
      getAgentPrices: () => [], listAgentTransactions: () => [],
      authenticate: () => null,
    };
  }
  if (/services\/billingService$/.test(request)) {
    return {
      getInvoiceById: (id) => {
        const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(id);
        return inv ? { ...inv, customer_name: 'Pelanggan Satu', customer_phone: '081200000001' } : null;
      },
      getInvoicesByAny: () => [],
    };
  }
  if (/services\/customerService$/.test(request)) {
    return {
      getAllCustomers: () => db.prepare('SELECT * FROM customers').all(),
      findCustomerByAny: () => db.prepare('SELECT * FROM customers WHERE id=1').get(),
      getCustomerById: (id) => db.prepare('SELECT * FROM customers WHERE id=?').get(id) || null,
      getAllPackages: () => [],
    };
  }
  if (/services\/uniqueCodeService(\.js)?$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/services\//.test(request) || /middleware\/attendanceUpload$/.test(request)) {
    if (/attendanceUpload/.test(request)) {
      const mw = (req, res, next) => next();
      return { uploadExists: () => false,
        uploadAttendance: { single: () => mw, array: () => mw, fields: () => mw },
        verifyAttendanceImageFile: () => {}, removeAttendanceFile: () => {},
        annotateAttendancePhotos: (v) => v };
    }
    return genericStub;
  }
  if (request === 'jimp') return { Jimp: class {} };
  if (request === '@zxing/library') {
    return { BinaryBitmap: class {}, HybridBinarizer: class {},
      RGBLuminanceSource: class {}, MultiFormatReader: class {},
      BarcodeFormat: {}, DecodeHintType: {} };
  }
  return origLoad.apply(this, arguments);
};

const proofDir = path.join(root, 'public/uploads/payment_proofs');
const proofFiles = () => (fs.existsSync(proofDir) ? fs.readdirSync(proofDir).sort() : []);
const proofBefore = proofFiles();

(async () => {
  // ===== 2. Allocator registry lintas entitas =====
  const uniqueCode = require(path.join(root, 'services/uniqueCodeService.js'));
  seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year,qris_unique_code,qris_amount_unique) VALUES (101,1,100000,'unpaid',12,2026,123,100123)");
  seed("INSERT INTO public_voucher_orders (id,profile_name,price,status,qris_unique_code,qris_amount_unique) VALUES (101,'1hari',100000,'pending',124,100124)");
  seed("INSERT INTO customer_topup_requests (id,customer_id,amount,status,qris_unique_code,qris_amount_unique) VALUES (101,1,100000,'pending',125,100125)");
  seed("INSERT INTO public_donation_orders (id,amount,status,qris_amount_unique) VALUES (101,100000,'pending',100126)");
  seed(`INSERT INTO agent_topup_requests (agent_id,amount,payment_gateway,payment_payload,status)
        VALUES (1,100000,'manual',?,'pending')`,
    JSON.stringify({ unique_code: 127, total_amount: 100127, method: 'MANUAL_BANK' }));
  for (const amt of [100123, 100124, 100125, 100126, 100127]) {
    eq(uniqueCode.isQrisAmountAvailable(amt), false, `nominal ${amt} terpakai di registry`);
  }
  eq(uniqueCode.isQrisAmountAvailable(100128), true, 'nominal bebas tetap tersedia');
  let alloc = uniqueCode.allocateUniqueCode(100000, { preferredCode: 127, randomize: false });
  ok(alloc.amountUnique !== 100127, 'alokasi tidak memberi total pending seller');
  alloc = uniqueCode.allocateUniqueCode(100100, { preferredCode: 27, randomize: false });
  ok(alloc.amountUnique !== 100127, 'total seller memblokir alokasi base lain yang tabrakan');
  // Payload lama/rusak: amount dasar konservatif terpakai
  seed("INSERT INTO agent_topup_requests (agent_id,amount,payment_gateway,payment_payload,status) VALUES (1,300111,'manual',NULL,'pending')");
  eq(uniqueCode.isQrisAmountAvailable(300111), false, 'pending seller legacy tanpa payload tetap memblokir amount-nya');
  // Cleanup pending seller kedaluwarsa membebaskan slot
  const oldIns = seed(`INSERT INTO agent_topup_requests (agent_id,amount,payment_gateway,payment_payload,status,created_at)
        VALUES (1,200000,'manual',?,'pending','2026-12-01 09:00:00')`,
    JSON.stringify({ unique_code: 123, total_amount: 200123, method: 'MANUAL_BANK' }));
  uniqueCode.allocateUniqueCode(200000, { preferredCode: 123, randomize: false });
  eq(db.prepare('SELECT status FROM agent_topup_requests WHERE id=?')
    .get(Number(oldIns.lastInsertRowid)).status, 'expired',
    'pending seller >7 hari kedaluwarsa saat alokasi');
  eq(uniqueCode.isQrisAmountAvailable(200123), true, 'slot seller kedaluwarsa bebas lagi');
  const appSrc = read('app-customer.js');
  // Audit32: kandidat topup seller kini IKUT dihitung eksplisit
  // (pending + nominal unik persis) dalam total kandidat, dan
  // penyelesaian hanya bila total kandidat tepat satu; ambigu
  // lintas entitas tidak dilunasi diam-diam.
  ok(appSrc.includes("FROM agent_topup_requests WHERE status='pending' AND qris_amount_unique=?") &&
     appSrc.includes('(Array.isArray(aCandidates) ? aCandidates.length : 0)') &&
     appSrc.includes('if (totalCandidates === 1)'),
    'payment-notif menghitung kandidat seller dalam ambiguitas');

  // ===== HTTP harness =====
  const express = require('express');
  const agentPortal = require(path.join(root, 'routes/agentPortal.js'));
  const customerPortal = require(path.join(root, 'routes/customerPortal.js'));
  const app = express();
  app.set('trust proxy', true);
  app.set('views', path.join(root, 'views'));
  app.engine('ejs', (file, opts, cb) => cb(null, JSON.stringify({
    info: opts.info || null, error: opts.error || null, kind: opts.kind || null,
  })));
  app.set('view engine', 'ejs');
  app.use((req, res, next) => {
    req.session = { isAgent: true, agentId: 1, phone: '081200000001', customerId: 1 };
    // Sesi fixture = login sesudah update audit19 (dicap sidik
    // kredensial); sesi lama tanpa cap memang wajib login ulang.
    require(path.join(root, 'utils/roleSession.js'))
      .stampSessionCredential(req.session, 'agent', 1);
    require(path.join(root, 'utils/roleSession.js'))
      .stampSessionCredential(req.session, 'customer', 1);
    next();
  });
  app.use('/agent', agentPortal);
  app.use('/customer', customerPortal);
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const postForm = (urlPath, fields, headers = {}) => fetch(base + urlPath, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
  const agentRows = () => db.prepare('SELECT * FROM agent_topup_requests ORDER BY id').all();
  const payloadOf = (row) => JSON.parse(row.payment_payload || '{}');

  try {
    // ===== 1. Empat gateway: manual ditolak, nominal=total=kredit =====
    const gwCases = [
      ['midtrans', 'SNAP', 51000, { midtrans_enabled: true, midtrans_server_key: 'k' }],
      ['xendit', 'XENDIT', 52000, { xendit_enabled: true, xendit_api_key: 'k' }],
      ['duitku', 'DUITKU', 53000, { duitku_enabled: true, duitku_merchant_code: 'm', duitku_api_key: 'k' }],
      ['tripay', 'QRIS', 54000, { tripay_enabled: true, tripay_api_key: 'k', tripay_private_key: 'p', tripay_merchant_code: 'm' }],
    ];
    for (const [gw, method, amount, cfg] of gwCases) {
      currentSettings = { default_gateway: gw, whatsapp_enabled: false, ...cfg };
      const rowsBefore = agentRows().length;
      const callsBefore = gatewayCalls.length;
      let res = await postForm('/agent/topup/create', { amount: String(amount), method: 'MANUAL_BANK' });
      eq(res.status, 302, `${gw}: method manual ditolak redirect`);
      eq(agentRows().length, rowsBefore, `${gw}: method manual tanpa baris pending`);
      eq(gatewayCalls.length, callsBefore, `${gw}: method manual tanpa transaksi gateway`);
      res = await postForm('/agent/topup/create', { amount: String(amount), method: 'QRIS_MANUAL' });
      eq(agentRows().length, rowsBefore, `${gw}: QRIS_MANUAL juga ditolak`);
      res = await postForm('/agent/topup/create', { amount: String(amount), method });
      eq(res.status, 302, `${gw}: method aktif diterima`);
      const row = agentRows()[agentRows().length - 1];
      const p = payloadOf(row);
      eq(row.payment_gateway, gw, `${gw}: payment_gateway tersimpan`);
      eq([p.unique_code, p.total_amount, p.credit_amount, p.manual_verification],
        [0, amount, amount, false], `${gw}: total=kredit=amount kode unik 0`);
      const call = gatewayCalls[gatewayCalls.length - 1];
      eq([call.gateway, call.amount], [gw, amount], `${gw}: nominal transaksi gateway = total`);
      // Selesaikan pending agar batas 3 tidak mengganggu kasus berikut
      seed("UPDATE agent_topup_requests SET status='expired' WHERE id=?", row.id);
    }
    // Method tidak aktif midtrans + saluran tripay belum terbaca
    currentSettings = { default_gateway: 'midtrans', midtrans_enabled: true, midtrans_server_key: 'k' };
    let rowsBefore = agentRows().length;
    await postForm('/agent/topup/create', { amount: '55000', method: 'FOO' });
    eq(agentRows().length, rowsBefore, 'method tidak aktif ditolak tanpa baris');
    tripayChannels = [];
    currentSettings = { default_gateway: 'tripay', tripay_enabled: true,
      tripay_api_key: 'k', tripay_private_key: 'p', tripay_merchant_code: 'm' };
    await postForm('/agent/topup/create', { amount: '56000', method: 'QRIS' });
    eq(agentRows().length, rowsBefore, 'saluran tripay belum terbaca: topup tidak dibuat');
    tripayChannels = [{ code: 'QRIS', min_amount: 1000, max_amount: 10000000 }];

    // ===== Manual tegas terpisah (tanpa gateway + QRIS statis) =====
    seed("UPDATE agent_topup_requests SET status='expired' WHERE agent_id=1 AND status='pending'");
    currentSettings = { default_gateway: 'tripay', whatsapp_enabled: false,
      bank_name: 'BCA', bank_account_number: '123', bank_account_holder: 'Owner' };
    const callsBeforeManual = gatewayCalls.length;
    let res = await postForm('/agent/topup/create', { amount: '60000', method: 'MANUAL_BANK' });
    eq(res.status, 302, 'manual tanpa gateway diterima');
    let row = agentRows()[agentRows().length - 1];
    let p = payloadOf(row);
    eq(row.payment_gateway, 'manual', 'manual: payment_gateway manual tegas');
    ok(p.unique_code >= 1 && p.unique_code <= 999 &&
       p.total_amount === 60000 + p.unique_code && p.credit_amount === p.total_amount,
      'manual: total = amount + kode unik allocator');
    eq([p.manual_verification, p.verification], [true, 'manual_admin'],
      'manual: verifikasi manual admin eksplisit di payload');
    ok(String(p.qr_warning || '').includes('verifikasi manual admin'),
      'manual: peringatan UI verifikasi manual tampil');
    eq(gatewayCalls.length, callsBeforeManual, 'manual: tanpa transaksi gateway');
    eq(uniqueCode.isQrisAmountAvailable(p.total_amount), false,
      'manual: total pending seller masuk registry alokasi lain');
    // Audit32: topup nominal+method sama boleh dua pending,
    // masing-masing kode unik/total berbeda (tidak digabung
    // diam-diam ke pending lama).
    rowsBefore = agentRows().length;
    res = await postForm('/agent/topup/create', { amount: '60000', method: 'MANUAL_BANK' });
    const row2 = agentRows()[agentRows().length - 1];
    ok(row2.id !== row.id &&
       String(res.headers.get('location') || '').includes('topup_id=' + row2.id),
      'manual dobel membuat pending kedua terpisah');
    eq(agentRows().length, rowsBefore + 1, 'manual dobel satu baris baru');
    ok(payloadOf(row2).total_amount !== p.total_amount &&
       payloadOf(row2).unique_code !== p.unique_code,
      'manual dobel kode unik dan total berbeda');
    // Status eksplisit
    res = await fetch(`${base}/agent/topup/status/${row.id}`);
    const statusJson = await res.json();
    eq([statusJson.manualVerification, statusJson.verification],
      [true, 'manual_admin'], 'status seller menyebut verifikasi manual');
    ok(String(statusJson.verificationLabel || '').includes('tidak masuk otomatis'),
      'label status manual jujur tidak otomatis');
    seed("UPDATE agent_topup_requests SET status='expired' WHERE id IN (?,?)", row.id, row2.id);
    // QRIS statis = jalur manual yang sama
    currentSettings = { default_gateway: 'qris_static', qris_static_enabled: true,
      qris_static_qr_url: '/uploads/qris/x.png', bank_account_number: '123' };
    await postForm('/agent/topup/create', { amount: '61000', method: 'QRIS' });
    row = agentRows()[agentRows().length - 1];
    p = payloadOf(row);
    eq([row.payment_gateway, p.manual_verification], ['manual', true],
      'QRIS statis seller = manual verifikasi admin');
    ok(p.total_amount > 61000, 'QRIS statis seller total berkode unik allocator');
    seed("UPDATE agent_topup_requests SET status='expired' WHERE id=?", row.id);

    // ===== Callback kredit guard =====
    currentSettings = { default_gateway: 'tripay', tripay_enabled: true,
      tripay_private_key: 'p', whatsapp_enabled: false };
    const balance = () => db.prepare('SELECT balance FROM agents WHERE id=1').get().balance;
    const mkRow = (amount, gateway, payload) => {
      const ins = seed(`INSERT INTO agent_topup_requests
        (agent_id,amount,payment_gateway,payment_payload,status) VALUES (1,?,?,?,'pending')`,
        amount, gateway, JSON.stringify(payload));
      const id = Number(ins.lastInsertRowid);
      seed('UPDATE agent_topup_requests SET payment_order_id=? WHERE id=?', 'AGTOP' + id, id);
      return id;
    };
    // Callback Tripay nyata membawa total_amount (audit31:
    // nominal callback wajib cocok persis order tersimpan).
    const callback = (id, totalAmount) => fetch(base + '/customer/payment/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-callback-signature': 'sig' },
      body: JSON.stringify({ merchant_ref: 'AGTOP' + id, status: 'PAID', total_amount: totalAmount }),
    });
    let balBefore = balance();
    let id = mkRow(70000, 'midtrans',
      { unique_code: 123, total_amount: 70123, method: 'MANUAL_BANK' });
    res = await callback(id, 70123);
    eq(res.status, 500, 'callback baris manual-di-gateway ditahan review admin');
    eq(balance(), balBefore, 'kode unik tak dibayar tidak dikredit');
    id = mkRow(74000, 'manual',
      { unique_code: 123, total_amount: 74123, method: 'QRIS', manual_verification: true });
    res = await callback(id, 74123);
    eq(res.status, 500, 'callback jalur manual tidak mengkredit otomatis');
    eq(balance(), balBefore, 'saldo manual tidak berubah oleh callback');
    id = mkRow(73000, 'tripay',
      { unique_code: 123, total_amount: 73500, method: 'QRIS' });
    res = await callback(id, 73500);
    eq(res.status, 500, 'total tidak konsisten ditahan');
    eq(balance(), balBefore, 'total tidak konsisten tanpa kredit');
    id = mkRow(71000, 'tripay',
      { unique_code: 0, total_amount: 71000, method: 'QRIS', manual_verification: false });
    res = await callback(id, 71000);
    eq(res.status, 200, 'callback gateway sah diterima');
    eq(balance(), balBefore + 71000, 'kredit gateway persis total');
    res = await callback(id, 71000);
    eq(balance(), balBefore + 71000, 'callback dobel tidak kredit dua kali');
    balBefore = balance();
    id = mkRow(72000, 'tripay',
      { unique_code: 456, total_amount: 72000, method: 'QRIS' });
    res = await callback(id, 72000);
    eq(res.status, 200, 'baris gateway lama total=amount tetap bisa lunas');
    eq(balance(), balBefore + 72000, 'kredit baris lama persis amount');

    // ===== 5. Route lama hilang =====
    rowsBefore = agentRows().length;
    res = await postForm('/customer/agent-topup/create', { amount: '999999999' });
    eq(res.status, 404, 'route lama agent-topup/create sudah dihapus');
    eq(agentRows().length, rowsBefore, 'route lama tanpa efek baris');
    ok(!read('routes/customerPortal.js').includes("router.post('/agent-topup/create'"),
      'sumber route lama tidak ada');
    const apiSrc = read('routes/customerAPI.js');
    const apiSeg = apiSrc.slice(apiSrc.indexOf("router.post('/agent/topup/create'"),
      apiSrc.indexOf('// Cek Status Top-Up Deposit Agen'));
    ok(apiSeg.includes('uniqueCodeService.allocateUniqueCode(amount') &&
       !apiSeg.includes('agent.id * 31') &&
       apiSeg.includes('manual_verification: manualVerification') &&
       apiSeg.includes('payment_payload'),
      'API seller memakai allocator sama + reservasi payload + flag manual');

    // ===== 4. Bukti bayar =====
    currentSettings = { qris_static_enabled: true,
      qris_static_qr_url: '/uploads/qris/x.png', whatsapp_enabled: false,
      app_url: 'https://example.test' };
    seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (10,1,100000,'unpaid',10,2026)");
    seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (11,1,100000,'paid',9,2026)");
    const png = (tag) => Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('proof-' + tag),
    ]);
    const postProof = (urlPath, buf, ip, name = 'bukti.png') => {
      const fd = new FormData();
      fd.append('proof', new Blob([buf], { type: 'image/png' }), name);
      return fetch(base + urlPath, {
        method: 'POST', redirect: 'manual', body: fd,
        headers: { 'x-forwarded-for': ip, accept: 'application/json' },
      });
    };
    const filesNow = async () => { await sleep(60); return proofFiles(); };
    let files = await filesNow();
    const notifyBefore = notifyEvents.length;
    res = await postProof('/customer/payment/proof/10', png('sama'), '1.1.1.1');
    eq(res.status, 200, 'bukti invoice diterima');
    const body1 = await res.json();
    ok(String(body1.info || '').includes('berhasil'), 'bukti invoice info berhasil');
    eq(notifyEvents.length, notifyBefore + 1, 'notif bukti invoice terkirim sekali');
    ok(/payment-proof:invoice:10:[0-9a-f]{64}$/.test(notifyEvents[notifyEvents.length - 1].dedupeKey),
      'dedupe notif per entitas + hash isi');
    ok(String(db.prepare('SELECT notes FROM invoices WHERE id=10').get().notes).includes('Bukti bayar:'),
      'bukti invoice tercatat di catatan');
    files = await filesNow();
    const afterFirst = files.length;
    ok(afterFirst === proofBefore.length + 1, 'file bukti sah tersimpan satu');
    // Duplikat isi sama dari IP lain: tanpa notif/file baru
    res = await postProof('/customer/payment/proof/10', png('sama'), '2.2.2.2');
    eq(res.status, 200, 'bukti duplikat dijawab jujur');
    const bodyDup = await res.json();
    ok(String(bodyDup.info || '').includes('sudah diterima'),
      'bukti duplikat disebut sudah diterima');
    eq(notifyEvents.length, notifyBefore + 1, 'bukti duplikat tanpa notif ulang');
    eq((await filesNow()).length, afterFirst, 'file bukti duplikat dihapus');
    // Cooldown entitas+IP sesudah diterima
    res = await postProof('/customer/payment/proof/10', png('baru'), '1.1.1.1');
    eq(res.status, 429, 'cooldown bukti per entitas+IP aktif');
    eq((await filesNow()).length, afterFirst, 'cooldown menolak sebelum file tertulis');
    // Gagal sesudah multer: invoice sudah lunas -> file dihapus
    res = await postProof('/customer/payment/proof/11', png('lunas'), '3.3.3.3');
    eq(res.status, 200, 'bukti invoice lunas dijawab error render');
    eq((await filesNow()).length, afterFirst, 'file bukti gagal (lunas) dihapus');
    // Voucher: rate 5/10mnt per entitas+IP, lalu sukses + duplikat
    seed("INSERT INTO public_voucher_orders (id,profile_name,price,buyer_phone,status,created_at) VALUES (20,'1hari',50000,'081200000001','pending','2027-01-01 09:00:00')");
    const token = paymentSvcStub.signPublicToken({ voucherOrderId: 20 }, 'test-secret');
    for (let i = 0; i < 5; i++) {
      res = await postProof(`/customer/voucher/proof/20?t=${encodeURIComponent(token)}`,
        Buffer.from('bukan gambar'), '4.4.4.4');
      eq(res.status, 400, `unggahan bukti tidak sah ke-${i + 1} ditolak`);
    }
    res = await postProof(`/customer/voucher/proof/20?t=${encodeURIComponent(token)}`,
      png('voucher'), '4.4.4.4');
    eq(res.status, 429, 'rate bukti voucher per entitas+IP membatasi percobaan ke-6');
    eq((await filesNow()).length, afterFirst, 'file tidak sah/rate tidak tertinggal');
    const notifyVoucherBefore = notifyEvents.length;
    res = await postProof(`/customer/voucher/proof/20?t=${encodeURIComponent(token)}`,
      png('voucher'), '5.5.5.5');
    eq(res.status, 200, 'bukti voucher sah diterima');
    ok(String(db.prepare('SELECT proof_url FROM public_voucher_orders WHERE id=20').get().proof_url || '')
      .includes('/uploads/payment_proofs/'), 'bukti voucher tersimpan di order');
    eq(notifyEvents.length, notifyVoucherBefore + 1, 'notif bukti voucher sekali');
    ok(/payment-proof:voucher:20:[0-9a-f]{64}$/.test(notifyEvents[notifyEvents.length - 1].dedupeKey),
      'dedupe voucher per entitas + hash');
    const afterVoucher = (await filesNow()).length;
    res = await postProof(`/customer/voucher/proof/20?t=${encodeURIComponent(token)}`,
      png('voucher'), '6.6.6.6');
    eq(res.status, 302, 'bukti voucher duplikat dijawab redirect');
    ok(decodeURIComponent(res.headers.get('location') || '').includes('sudah diterima'),
      'duplikat voucher disebut sudah diterima');
    eq(notifyEvents.length, notifyVoucherBefore + 1, 'duplikat voucher tanpa notif ulang');
    eq((await filesNow()).length, afterVoucher, 'file duplikat voucher dihapus');
    // Topup pelanggan: sukses + jalur gagal lunas menghapus file
    seed("INSERT INTO customer_topup_requests (id,customer_id,amount,status,payment_payload) VALUES (30,1,50000,'pending','{}')");
    seed("INSERT INTO customer_topup_requests (id,customer_id,amount,status,payment_payload) VALUES (31,1,50000,'paid','{}')");
    const notifyTopupBefore = notifyEvents.length;
    res = await postProof('/customer/topup/proof/30', png('topup'), '7.7.7.7');
    eq(res.status, 302, 'bukti topup sah diterima');
    eq(notifyEvents.length, notifyTopupBefore + 1, 'notif bukti topup sekali');
    ok(/payment-proof:topup:30:[0-9a-f]{64}$/.test(notifyEvents[notifyEvents.length - 1].dedupeKey),
      'dedupe topup per entitas + hash');
    const afterTopup = (await filesNow()).length;
    res = await postProof('/customer/topup/proof/31', png('topup-lunas'), '8.8.8.8');
    eq(res.status, 302, 'bukti topup lunas dijawab redirect');
    eq((await filesNow()).length, afterTopup, 'file bukti topup gagal dihapus');
    // Bersihkan file bukti uji yang sah tersimpan
    for (const f of proofFiles()) {
      if (!proofBefore.includes(f)) {
        try { fs.unlinkSync(path.join(proofDir, f)); } catch (_) {}
      }
    }
    eq(proofFiles(), proofBefore, 'file bukti uji dibersihkan');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // ===== 3. CSV formula injection =====
  const adminPortal = require(path.join(root, 'routes/adminPortal.js'));
  const csvCell = adminPortal._csvCell;
  eq(csvCell('=2+5'), '"\'=2+5"', 'CSV = dinetralkan');
  eq(csvCell('+2+5'), '"\'+2+5"', 'CSV + dinetralkan');
  eq(csvCell('-2+5'), '"\'-2+5"', 'CSV - rumus dinetralkan');
  eq(csvCell('@SUM(A1)'), '"\'@SUM(A1)"', 'CSV @ dinetralkan');
  eq(csvCell('\t=2+5'), '"\'\t=2+5"', 'CSV tab+rumus dinetralkan');
  eq(csvCell('\r=2+5'), '"\'\r=2+5"', 'CSV CR+rumus dinetralkan');
  eq(csvCell('  =2+5'), '"\'  =2+5"', 'CSV spasi+rumus dinetralkan');
  eq(csvCell('-5000'), '"-5000"', 'CSV angka negatif murni tetap angka');
  eq(csvCell(-5000), '"-5000"', 'CSV number negatif tetap angka');
  eq(csvCell('+628120000001'), '"\'+628120000001"', 'CSV nomor +62 tidak jadi rumus/angka');
  eq(csvCell('a,"b"\nc'), '"a,""b""\nc"', 'CSV kutip/koma/newline aman dalam sel');
  eq(csvCell(null), '""', 'CSV null jadi sel kosong');
  const adminSrc = read('routes/adminPortal.js');
  eq((adminSrc.match(/text\/csv/g) || []).length, 4, 'empat ekspor CSV admin terpetakan');
  ok((adminSrc.match(/map\(csvCell\)/g) || []).length >= 5 &&
     !adminSrc.includes("const esc = v =>") &&
     !adminSrc.includes('const cell = (v) =>') &&
     adminSrc.includes("csvCell(`Laporan Keuangan"),
    'semua ekspor CSV memakai helper bersama');

  // ===== 6. Open redirect /lang =====
  const seg = appSrc.slice(appSrc.indexOf('function safeLangRedirectTarget'),
    appSrc.indexOf("app.get('/lang/:lang'"));
  const safe = new Function('safeRedirectTarget', seg + '\nreturn safeLangRedirectTarget;')(require(path.join(root,'utils/safeRedirect.js')).safeRedirectTarget);
  eq(safe('https://evil.example/phish', 'www.gobes.my.id'), '/', 'lang referer luar jatuh ke /');
  eq(safe('//evil.example/phish', 'www.gobes.my.id'), '/', 'lang protocol-relative jatuh ke /');
  eq(safe('/\\evil.example', 'www.gobes.my.id'), '/', 'lang backslash jatuh ke /');
  eq(safe('javascript:alert(1)', 'www.gobes.my.id'), '/', 'lang skema lain jatuh ke /');
  eq(safe('', 'www.gobes.my.id'), '/', 'lang tanpa referer jatuh ke /');
  eq(safe('https://www.gobes.my.id/customer/dashboard?x=1#y', 'www.gobes.my.id'),
    '/customer/dashboard?x=1#y', 'lang host sama jadi path internal');
  eq(safe('/agent?topup_id=3', 'www.gobes.my.id'), '/agent?topup_id=3',
    'lang path internal dipertahankan');
  eq(safe('https://www.gobes.my.id.evil.example/', 'www.gobes.my.id'), '/',
    'lang host mirip ditolak');
  ok(appSrc.includes('safeLangRedirectTarget(req.get(\'referer\'), req.get(\'host\'))'),
    'route lang memakai helper aman');

  console.log(`\n${n} pemeriksaan audit17 uang lulus.`);
  // Modul route nyata bisa meninggalkan timer/watcher; tes selesai.
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
