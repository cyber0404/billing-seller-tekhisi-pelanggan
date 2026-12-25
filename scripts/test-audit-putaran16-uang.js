'use strict';
/** Audit putaran 16 kelompok UANG: guard QRIS gabungan lama, AI
 * ambigu, admin-summary, trust proxy LAN, WA alami konfirmasi,
 * XSS whatsapp, status TRIM, pending WA peran, agent integer-safe.
 * Lokal saja: DB in-memory, modul berat di-stub, tanpa WA/MikroTik
 * asli, tanpa build/upload. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };

// ---------- DB in-memory bersama ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    pppoe_username TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    status TEXT DEFAULT 'active', area TEXT DEFAULT '', address TEXT DEFAULT '',
    mac_address TEXT DEFAULT '', package_id INTEGER);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'unpaid', period_month INTEGER,
    period_year INTEGER, qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, created_at TEXT, paid_at TEXT, notes TEXT DEFAULT '');
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT,
    phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
    billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
    router_id INTEGER, created_at TEXT DEFAULT '2026-12-01');
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, type TEXT, router_id INTEGER, profile_name TEXT,
    voucher_code TEXT, voucher_password TEXT, amount_invoice INTEGER,
    amount_buy INTEGER, amount_sell INTEGER, fee INTEGER,
    balance_before INTEGER, balance_after INTEGER, note TEXT,
    created_at TEXT DEFAULT '2026-12-24 10:00:00');
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY, profile_name TEXT,
    price INTEGER, validity TEXT, is_active INTEGER DEFAULT 1,
    router_id INTEGER, prefix TEXT DEFAULT '', code_length INTEGER DEFAULT 8,
    charset TEXT DEFAULT 'numbers');
  CREATE TABLE agent_hotspot_prices (id INTEGER PRIMARY KEY, agent_id INTEGER,
    router_id INTEGER, profile_name TEXT, buy_price INTEGER,
    sell_price INTEGER, is_active INTEGER DEFAULT 1, validity TEXT,
    prefix TEXT DEFAULT '', code_length INTEGER DEFAULT 8,
    charset TEXT DEFAULT 'numbers');
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER);
  CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, olt_id INTEGER, pon_port INTEGER);
  CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE expenses (id INTEGER PRIMARY KEY, amount INTEGER, date TEXT);
`);
const db = {
  prepare(sql) {
    const st = rawDb.prepare(sql);
    return {
      get: (...a) => st.get(...a),
      all: (...a) => st.all(...a),
      run: (...a) => st.run(...a),
    };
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
seed("INSERT INTO routers VALUES (1,'Voucher',1)");
seed("INSERT INTO packages VALUES (1,'HOME 10M',100000),(2,'HOME 20M',150000)");
seed("INSERT INTO odps VALUES (1,'ODP-01',1,1)");
// Pelanggan: dua Budi (ambigu), satu Sobirin (unik)
seed("INSERT INTO customers VALUES (1,'Budi Santoso','081200000001','budi1','TAG1','active','A','','',1)");
seed("INSERT INTO customers VALUES (2,'Budi Hartono','081200000002','budi2','TAG2','active','A','','',1)");
seed("INSERT INTO customers VALUES (3,'Sobirin','081200000003','sobirin','TAG3','suspended','A','','',1)");
seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year,created_at) VALUES (31,3,100000,'unpaid',12,2026,'2026-12-01 08:00:00')");
// Seller: dua Sari (ambigu), satu seller voucher
seed("INSERT INTO agents (id,username,name,phone,balance,is_active,router_id) VALUES (1,'sari1','Sari A','081300000001',50000,1,1)");
seed("INSERT INTO agents (id,username,name,phone,balance,is_active,router_id) VALUES (2,'sari2','Sari B','081300000002',50000,1,1)");
seed("INSERT INTO agents (id,username,name,phone,balance,is_active,router_id) VALUES (3,'seller1','Seller Satu','081300000003',50000,1,1)");
seed("INSERT INTO voucher_packages (id,profile_name,price,validity,is_active,router_id) VALUES (1,'1hari',10000,'1d',1,1)");

// ---------- Stub modul berat ----------
let mikrotikHook = null;
let mikrotikAdds = 0;
let mikrotikDeletes = 0;
const mikrotikStub = {
  lockedVoucherRouterId: (id) => (id == null ? 1 : id),
  getHotspotUserProfiles: async () => [{ name: '1hari' }],
  addHotspotUser: async () => { mikrotikAdds++; if (mikrotikHook) mikrotikHook(); return {}; },
  getHotspotUserByName: async (name) => ({ id: '*1', name, comment: lastComment }),
  deleteHotspotUser: async () => { mikrotikDeletes++; return true; },
  getActivePppoeUsers: async () => [],
  kickPppoeUser: async () => false,
  kickHotspotUser: async () => false,
  voucherRouterInfo: () => ({ voucherRouter: { id: 1 } }),
};
let lastComment = '';
const origAdd = mikrotikStub.addHotspotUser;
mikrotikStub.addHotspotUser = async (data, routerId) => {
  lastComment = data.comment || '';
  return origAdd(data, routerId);
};
const customerSvcStub = {
  getCustomerById: (id) => db.prepare(
    `SELECT c.*, p.name AS package_name FROM customers c
     LEFT JOIN packages p ON p.id=c.package_id WHERE c.id=?`).get(id) || null,
  getAllPackages: () => db.prepare('SELECT * FROM packages ORDER BY id').all(),
  getAllCustomers: () => [],
  findCustomerByAny: () => null,
};
const billingSvcStub = {
  getInvoiceById: (id) => db.prepare(
    `SELECT i.*, c.name AS customer_name, c.phone AS customer_phone,
            c.genieacs_tag, p.name AS package_name
     FROM invoices i JOIN customers c ON c.id=i.customer_id
     LEFT JOIN packages p ON p.id=c.package_id WHERE i.id=?`).get(id) || null,
  getUnpaidInvoicesByCustomerId: (cid) => db.prepare(
    `SELECT * FROM invoices WHERE customer_id=?
     AND LOWER(TRIM(COALESCE(status,'')))='unpaid'
     ORDER BY period_year, period_month, id`).all(cid),
  generateMonthlyInvoices: () => 0,
  ensureCurrentInvoice: () => null,
};
let realAgentSvc = null;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return { getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
      getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00') };
  }
  if (/services\/customerService$/.test(request) || request === './customerService') return customerSvcStub;
  if (/services\/billingService$/.test(request) || request === './billingService') return billingSvcStub;
  if (/mikrotikService$/.test(request)) return mikrotikStub;
  if (/customerDeviceService$/.test(request)) {
    return { getCustomerDeviceData: async () => null,
      resolveDeviceToken: async () => null, requestReboot: async () => ({ ok: true }),
      updatePassword: async () => true, updateSSID: async () => true };
  }
  if (/paymentNotifyService$/.test(request)) return { notifyPaymentAdmin() {} };
  if (/techWaNotifyService$/.test(request)) return { enqueuePaymentCustomer() {} };
  if (/utils\/ewalletLog$/.test(request)) return { decorateEwalletLog: (r) => r };
  if (request === 'axios') return { create: () => ({ post: async () => ({}) }) };
  if (/services\/agentService$/.test(request) && realAgentSvc) return realAgentSvc;
  if (request === './agentService' && realAgentSvc &&
      parent && /adminAiTools/.test(parent.filename || '')) return realAgentSvc;
  return origLoad.apply(this, arguments);
};

(async () => {
  // ===== 1. Guard QRIS gabungan =====
  const uniqueCode = require(path.join(root, 'services/uniqueCodeService.js'));
  const plan = uniqueCode.planCombinedInvoiceSettlement;
  // Des 100rb QR 100123, lalu Jan 100rb terbit: bayar QR lama
  let r = plan({ paidAmount: 100123,
    matchedInvoice: { id: 10, amount: 100000, qris_unique_code: 123,
      qris_assigned_at: '2026-12-01 08:00:00' },
    otherUnpaidInvoices: [{ id: 11, amount: 100000, created_at: '2027-01-01 08:00:00' }] });
  eq(r.settleOtherIds, [], 'QR lama Des tidak melunasi Jan');
  eq(r.heldOtherIds, [11], 'Jan tetap belum bayar (held)');
  ok(!r.ambiguous && r.reason === 'matched_only', 'QR lama satu tagihan bukan ambigu');
  // Gabungan sah 2 invoice total cocok
  r = plan({ paidAmount: 200123,
    matchedInvoice: { id: 11, amount: 100000, qris_unique_code: 123,
      qris_assigned_at: '2027-01-01 08:00:00' },
    otherUnpaidInvoices: [{ id: 10, amount: 100000, created_at: '2026-12-01 08:00:00' }] });
  eq(r.settleOtherIds, [10], 'gabungan sah 2 invoice total cocok lunas semua');
  // Snapshot: Feb terbit sesudah QR gabungan Des+Jan
  r = plan({ paidAmount: 200123,
    matchedInvoice: { id: 11, amount: 100000, qris_unique_code: 123,
      qris_assigned_at: '2027-01-01 08:00:00' },
    otherUnpaidInvoices: [
      { id: 10, amount: 100000, created_at: '2026-12-01 08:00:00' },
      { id: 12, amount: 100000, created_at: '2027-02-01 08:00:00' }] });
  eq(r.settleOtherIds, [10], 'snapshot gabungan melunasi yang termasuk saja');
  eq(r.heldOtherIds, [12], 'tagihan sesudah QR tidak ikut lunas');
  // Komposisi berubah: Des dibayar tunai, Feb nominal sama terbit
  r = plan({ paidAmount: 200123,
    matchedInvoice: { id: 11, amount: 100000, qris_unique_code: 123,
      qris_assigned_at: '2027-01-01 08:00:00' },
    otherUnpaidInvoices: [{ id: 12, amount: 100000, created_at: '2027-02-01 08:00:00' }] });
  ok(r.ambiguous && r.settleOtherIds.length === 0,
    'total kebetulan sama tapi komposisi berubah = tahan review admin');
  // Nominal invoice lain berubah sesudah QR
  r = plan({ paidAmount: 200123,
    matchedInvoice: { id: 11, amount: 100000, qris_unique_code: 123,
      qris_assigned_at: '2027-01-01 08:00:00' },
    otherUnpaidInvoices: [{ id: 10, amount: 120000, created_at: '2026-12-01 08:00:00' }] });
  ok(r.ambiguous && r.settleOtherIds.length === 0, 'total berubah = invoice lain ditahan');
  // Satu invoice normal + legacy tanpa cap waktu
  r = plan({ paidAmount: 100123,
    matchedInvoice: { id: 10, amount: 100000, qris_unique_code: 123 },
    otherUnpaidInvoices: [] });
  ok(!r.ambiguous && r.settleOtherIds.length === 0, 'satu invoice normal tidak diganggu guard');
  r = plan({ paidAmount: 200123,
    matchedInvoice: { id: 11, amount: 100000, qris_unique_code: 123 },
    otherUnpaidInvoices: [{ id: 10, amount: 100000 }] });
  eq(r.settleOtherIds, [10], 'legacy tanpa cap waktu total cocok tetap gabungan');
  const appSrc = read('app-customer.js');
  ok(appSrc.includes('planCombinedInvoiceSettlement') &&
     appSrc.includes('PERLU REVIEW ADMIN') &&
     appSrc.includes('otherUnpaidBefore'),
    'payment-notif memakai guard + catatan review admin');
  // Audit32 lebih ketat: pencocokan e-wallet hanya nominal unik
  // persis; nominal polos (amount=) tidak lagi mencocokkan invoice
  // (ambigu antar pelanggan/entitas).
  ok(appSrc.includes("i.qris_amount_unique = ?") &&
     !appSrc.includes("i.qris_amount_unique IS NULL AND i.amount = ?"),
    'pencocokan nominal gateway hanya nominal unik persis');

  // ===== 2. AI ambigu + usulan beridentitas + pending ID =====
  realAgentSvc = require(path.join(root, 'services/agentService.js'));
  const ai = require(path.join(root, 'services/adminAiTools.js'));
  const adminCtx = { role: 'admin', adminName: 'Owner', contextSource: 'test' };
  let res = ai._internals.resolveCustomerTarget('Budi');
  ok(res.ambiguous && res.candidates.length === 2, 'AI "Budi" ambigu 2 kandidat, bukan pilih pertama');
  res = await ai.executeAdminTool('isolate_customer', { target: 'Budi' }, adminCtx);
  ok(/tidak spesifik/.test(res) && res.includes('ID 1') && res.includes('budi2'),
    'AI isolir ambigu berhenti + daftar ID/nama/PPPoE');
  eq(ai._internals.pendingConfirmations.size, 0, 'AI ambigu tidak membuat pending');
  res = await ai.executeAdminTool('check_modem_status', { target: 'Budi' }, adminCtx);
  ok(/tidak spesifik/.test(res), 'AI cek modem ambigu berhenti');
  // Usulan lunas Sobirin: identitas + nominal/periode, pending = ID invoice
  res = await ai.executeAdminTool('mark_invoice_paid', { target: 'Sobirin' }, adminCtx);
  ok(res.includes('invoice #31') && res.includes('Sobirin') && res.includes('ID 3') &&
     res.includes('sobirin') && res.includes('100.000') && res.includes('12/2026'),
    'usulan AI tampilkan ID+nama+PPPoE+nominal+periode');
  const codeMatch = res.match(/KONFIRMASI ([A-Z0-9]+)/);
  ok(codeMatch, 'usulan AI memberi kode konfirmasi');
  const pendingVals = [...ai._internals.pendingConfirmations.values()];
  eq(pendingVals.length, 1, 'satu pending AI');
  eq(pendingVals[0].args.target, '31', 'pending AI simpan ID invoice hasil resolusi, bukan nama bebas');
  // Nominal berubah sebelum konfirmasi -> snapshot menolak
  seed('UPDATE invoices SET amount=110000 WHERE id=31');
  res = await ai.confirmPendingAdminTool(codeMatch[1], adminCtx);
  ok(/sudah berubah/.test(res), 'konfirmasi AI cek ulang snapshot nominal');
  eq(db.prepare('SELECT status FROM invoices WHERE id=31').get().status, 'unpaid',
    'invoice tidak lunas saat snapshot berubah');
  seed('UPDATE invoices SET amount=100000 WHERE id=31');
  // Topup ambigu lalu exact
  res = await ai.executeAdminTool('topup_agent',
    { agentKey: 'Sari', amount: 20000 }, adminCtx);
  ok(/tidak spesifik/.test(res) && res.includes('sari1') && res.includes('sari2'),
    'AI topup seller ambigu berhenti + daftar kandidat');
  eq(ai._internals.pendingConfirmations.size, 0, 'topup ambigu tanpa pending');
  res = await ai.executeAdminTool('topup_agent',
    { agentKey: 'sari1', amount: 20000 }, adminCtx);
  ok(res.includes('ID 1') && res.includes('Sari A') && res.includes('20.000'),
    'usulan topup tampilkan identitas seller + nominal');
  const topupCode = res.match(/KONFIRMASI ([A-Z0-9]+)/)[1];
  const topupPending = [...ai._internals.pendingConfirmations.values()][0];
  eq(topupPending.args.agentKey, '1', 'pending topup simpan ID seller hasil resolusi');
  res = await ai.confirmPendingAdminTool(topupCode, adminCtx);
  ok(/berhasil/.test(res), 'konfirmasi topup exact berjalan');
  eq(db.prepare('SELECT balance FROM agents WHERE id=1').get().balance, 70000,
    'saldo seller bertambah tepat nominal usulan');

  // ===== 3. admin-summary + TRIM status =====
  const custApi = read('routes/customerAPI.js');
  const summarySeg = custApi.slice(custApi.indexOf("'/app/admin-summary'"),
    custApi.indexOf("'/app/agent-summary'"));
  ok(summarySeg.includes("strftime('%m', date) = ?") &&
     summarySeg.includes("strftime('%Y', date) = ?"),
    'admin-summary monthlyExpense filter bulan berjalan');
  ok(summarySeg.includes('Number(monthlyIncome) - Number(monthlyExpense)') &&
     !summarySeg.includes('Math.max(0, monthlyIncome'),
    'admin-summary netProfit tidak di-clamp 0 (boleh negatif)');
  const trimFiles = ['routes/customerAPI.js', 'utils/adminDashboardFinance.js',
    'utils/receivablePeriod.js', 'services/morningBriefingService.js',
    'services/nocService.js', 'services/anomalyHealthService.js',
    'services/billingService.js', 'services/adminAiTools.js',
    'services/whatsappBot.mjs'];
  for (const f of trimFiles) {
    const bad = (read(f).match(/LOWER\([^)]*status[^)]*\)/g) || [])
      .filter((x) => !x.startsWith('LOWER(TRIM('));
    eq(bad, [], `status LOWER selalu TRIM di ${f}`);
  }
  // Perilaku TRIM pada agregat nyata
  seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (41,1,50000,' Paid ',12,2026)");
  seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (42,2,60000,' LUNAS',12,2026)");
  seed("INSERT INTO customers (id,name,phone,pppoe_username,status,package_id) VALUES (4,'Dedi','081200000004','dedi','active',1)");
  seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (43,4,70000,' Unpaid ',12,2026)");
  const receivable = require(path.join(root, 'utils/receivablePeriod.js'));
  const split = receivable.getReceivableSplit(db, new Date('2026-12-24T10:00:00'));
  ok(split.allAmount === 170000 && split.allCount === 2,
    'piutang menghitung status ber-spasi sebagai unpaid');
  const finance = require(path.join(root, 'utils/adminDashboardFinance.js'));
  const fin = finance.getMonthlyFinance(db, 12, 2026);
  ok(fin && fin.periodBill.pppoe.amount === 110000 &&
     fin.periodBill.pppoe.unpaidAmount === 170000,
    'dashboard finance menghitung Paid/LUNAS ber-spasi');

  // ===== 4. Trust proxy =====
  function evalTrustProxy(settings, envVal) {
    const seg = appSrc.slice(appSrc.indexOf('const trustProxySetting'),
      appSrc.indexOf('// IP/protokol efektif'));
    const fn = new Function('getSetting', 'process', 'app',
      seg + '\nreturn { isTrustedProxyPeer, normalizeProxyIp };');
    return fn((k, d) => (k in settings ? settings[k] : d),
      { env: { TRUSTED_PROXIES: envVal || '' } }, { set() {} });
  }
  let tp = evalTrustProxy({ trust_proxy: true, trusted_proxies: ['172.16.0.5'] },
    '192.168.4.1, 10.0.0.0/8');
  ok(tp.isTrustedProxyPeer('127.0.0.1') && tp.isTrustedProxyPeer('::1') &&
     tp.isTrustedProxyPeer('::ffff:127.0.0.1'),
    'loopback (Cloudflare Tunnel) tetap dipercaya');
  ok(!tp.isTrustedProxyPeer('192.168.4.14') && !tp.isTrustedProxyPeer('10.1.2.3') &&
     !tp.isTrustedProxyPeer('fe80::1') && !tp.isTrustedProxyPeer('8.8.8.8'),
    'seluruh LAN/private/link-local tidak dipercaya');
  ok(tp.isTrustedProxyPeer('192.168.4.1') && !tp.isTrustedProxyPeer('192.168.4.2') &&
     tp.isTrustedProxyPeer('172.16.0.5') && !tp.isTrustedProxyPeer('172.16.0.6'),
    'hanya IP proxy persis terkonfigurasi (setting/env), CIDR ditolak');
  tp = evalTrustProxy({ trust_proxy: false }, '');
  ok(!tp.isTrustedProxyPeer('127.0.0.1'), 'trust_proxy=false mematikan semua');
  ok(appSrc.includes('acct:${peer}|${account}') &&
     appSrc.includes('peerIp(req)'),
    'rate limit kunci peer+akun/IP efektif');

  // ===== 5. WA alami + pending peran =====
  const waSrc = read('services/whatsappBot.mjs');
  const waSeg = waSrc.slice(waSrc.indexOf('export function detectAdminNaturalCommand'),
    waSrc.indexOf('async function createWaAdminVoucher'));
  const waFn = new Function(waSeg.replace(/export function/g, 'function') +
    '\nreturn { detectAdminNaturalCommand, isExplicitWaAdminCommand };')();
  ok(waFn.detectAdminNaturalCommand('bisa lunasin sobirin?')?.isQuestion === true,
    'WA "bisa ...?" terdeteksi pertanyaan');
  ok(waFn.detectAdminNaturalCommand('apakah bisa isolir sobirin?')?.action === 'isolir',
    'WA pertanyaan isolir terdeteksi sebagai alami');
  ok(waFn.isExplicitWaAdminCommand('lunas 31') &&
     waFn.isExplicitWaAdminCommand('lunas sobirin') &&
     waFn.isExplicitWaAdminCommand('isolir 3'),
    'WA perintah eksplisit lunas ID tetap langsung');
  ok(!waFn.isExplicitWaAdminCommand('tolong lunasin sobirin') &&
     !waFn.isExplicitWaAdminCommand('bisa lunasin sobirin?') &&
     !waFn.isExplicitWaAdminCommand('buka isolir sobirin'),
    'WA bahasa alami/pertanyaan bukan eksplisit');
  ok(waSrc.includes('resolveWaNaturalCommand(naturalAdminCmd)') &&
     waSrc.includes("waSetPending(phone, 'natural_' + naturalAdminCmd.action") &&
     waSrc.includes('Balas *ya* untuk menjalankan'),
    'WA alami wajib ringkasan + konfirmasi ya');
  ok(!waSrc.includes('executeAdminLunas(naturalAdminCmd.target'),
    'WA alami tidak eksekusi langsung');
  ok(waSrc.includes('p.role !== role') && waSrc.includes('adminOnlyPending') &&
     waSrc.includes("p.action === 'natural_lunas'"),
    'pending WA cek ulang peran+identitas saat konfirmasi');
  eq((waSrc.match(/waPendingConfirm\.set\(/g) || []).length, 1,
    'semua pending WA lewat waSetPending ber-role');

  // ===== 6. XSS whatsapp.ejs =====
  const waView = read('views/admin/whatsapp.ejs');
  ok(waView.includes('escHtml(gobesErrorText(data && (data.error || data.message)'),
    'whatsapp.ejs data.error di-escHtml');
  const innerBad = (waView.match(/innerHTML\s*=\s*[^;]+/g) || [])
    .filter((x) => /data\.(error|message)/.test(x) && !x.includes('escHtml') && !x.includes('gobesErrorText'));
  eq(innerBad, [], 'whatsapp.ejs innerHTML+data.error/message selalu escHtml');

  // ===== 9. Agent sellVoucher integer-safe + is_active akhir =====
  const agentSvc = realAgentSvc;
  let sale = await agentSvc.sellVoucherAsAgent(3, 'pkg:1');
  eq(db.prepare('SELECT balance FROM agents WHERE id=3').get().balance, 41000,
    'jual voucher normal potong saldo tepat (buy 9000)');
  ok(sale.tx && sale.tx.after === 41000, 'transaksi voucher tercatat saldo akhir');
  // Harga pecahan ditolak sebelum MikroTik
  // Audit34 lebih ketat: harga pecahan ditolak trigger DB saat
  // seed; bila lolos seed, penjualan tetap wajib menolak.
  let pecahanSeedDitolak = false;
  try { seed("INSERT INTO voucher_packages (id,profile_name,price,validity,is_active,router_id) VALUES (2,'pecahan',10000.5,'1d',1,1)"); }
  catch (e) { pecahanSeedDitolak = /nominal|integer|bulat/i.test(String(e.message || e)); }
  const addsBefore = mikrotikAdds;
  if (!pecahanSeedDitolak) await assert.rejects(() => agentSvc.sellVoucherAsAgent(3, 'pkg:2'),
    /rupiah bulat/, 'harga pecahan ditolak');
  n++; console.log('ok - harga pecahan ditolak integer-safe');
  eq(mikrotikAdds, addsBefore, 'harga pecahan tidak membuat user MikroTik');
  // Saldo pecahan ditolak sebelum MikroTik
  let saldoSeedDitolak = false;
  try { seed("INSERT INTO agents (id,username,name,balance,is_active,router_id) VALUES (4,'seller2','Seller Dua',50000.5,1,1)"); }
  catch (e) { saldoSeedDitolak = /saldo|desimal|integer/i.test(String(e.message || e)); }
  if (!saldoSeedDitolak) await assert.rejects(() => agentSvc.sellVoucherAsAgent(4, 'pkg:1'),
    /rupiah bulat/, 'saldo pecahan ditolak');
  n++; console.log('ok - saldo pecahan ditolak integer-safe');
  eq(mikrotikAdds, addsBefore, 'saldo pecahan tidak membuat user MikroTik');
  // Seller dinonaktifkan selagi MikroTik dibuat -> transaksi akhir menolak
  const deletesBefore = mikrotikDeletes;
  mikrotikHook = () => seed('UPDATE agents SET is_active=0 WHERE id=3');
  await assert.rejects(() => agentSvc.sellVoucherAsAgent(3, 'pkg:1'),
    /tidak aktif/, 'seller nonaktif di tengah ditolak transaksi akhir');
  n++; console.log('ok - is_active seller dicek ulang transaksi akhir');
  mikrotikHook = null;
  eq(db.prepare('SELECT balance FROM agents WHERE id=3').get().balance, 41000,
    'saldo tidak terpotong saat seller dinonaktifkan');
  ok(mikrotikDeletes > deletesBefore, 'voucher yatim dibersihkan saat transaksi akhir gagal');
  seed('UPDATE agents SET is_active=1 WHERE id=3');
  // Paket dinonaktifkan selagi MikroTik dibuat
  mikrotikHook = () => seed('UPDATE voucher_packages SET is_active=0 WHERE id=1');
  await assert.rejects(() => agentSvc.sellVoucherAsAgent(3, 'pkg:1'),
    /dinonaktifkan/, 'paket nonaktif di tengah ditolak transaksi akhir');
  n++; console.log('ok - is_active paket dicek ulang transaksi akhir');
  mikrotikHook = null;
  seed('UPDATE voucher_packages SET is_active=1 WHERE id=1');
  eq(db.prepare('SELECT balance FROM agents WHERE id=3').get().balance, 41000,
    'saldo tidak terpotong saat paket dinonaktifkan');
  const agentSrc = read('services/agentService.js');
  ok(agentSrc.includes('WHERE id = ? AND is_active = 1 AND balance = ?'),
    'update saldo agent bersyarat aktif+saldo persis');

  console.log(`\n${n} pemeriksaan audit16 uang lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
