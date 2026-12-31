const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const QRCode = require('qrcode');
const { getSetting, getSettings, formatDateLocal, getNowLocal } = require('../config/settingsManager');
const agentSvc = require('../services/agentService');
const billingSvc = require('../services/billingService');
const customerSvc = require('../services/customerService');
const paymentSvc = require('../services/paymentService');
const whatsappService = require('../services/whatsappService');
const qrisUtil = require('../utils/qrisUtil');
const db = require('../config/database');
const securityWatchdog = require('../services/securityWatchdogService');
const { formatVoucherValidity } = require('../utils/mikhmonParser');
const { pickPrintPhone } = require('../utils/voucherSourceSummary');
const { colorForVoucherProfile } = require('../utils/mikhmonPrintTemplate');
const mikrotikService = require('../services/mikrotikService');
const { resolveHotspotHost, qrPayload } = require('../utils/hotspotLoginQr');
const moneyPolicy = require('../utils/moneyRolePolicy');
const uniqueCodeService = require('../services/uniqueCodeService');
const { logoutRoles, preservedRoleData, stampSessionCredential,
  revokeStaleSessionRoles } = require('../utils/roleSession');

function isEnabledFlag(val) {
  // Audit44 #2: satu definisi boolean legacy (ya/aktif/on/1).
  return require('../utils/backupSchedule').parseBooleanSetting(val, false);
}

function isGatewayConfigured(settings, gateway) {
  const g = String(gateway || '').toLowerCase();
  if (!settings) return false;
  if (g === 'tripay') {
    return (
      isEnabledFlag(settings.tripay_enabled) &&
      String(settings.tripay_api_key || '').trim() &&
      String(settings.tripay_private_key || '').trim() &&
      String(settings.tripay_merchant_code || '').trim()
    );
  }
  if (g === 'midtrans') {
    return isEnabledFlag(settings.midtrans_enabled) && String(settings.midtrans_server_key || '').trim();
  }
  if (g === 'xendit') {
    // Sama paymentService: callback token kosong = jangan
    // tawarkan/buat link Xendit (callback lunas ditolak).
    return isEnabledFlag(settings.xendit_enabled) &&
      String(settings.xendit_api_key || '').trim() &&
      String(settings.xendit_callback_token || '').trim();
  }
  if (g === 'qris_static') {
    return (
      require('../utils/backupSchedule').parseBooleanSetting(settings.qris_static_enabled, true) &&
      Boolean(String(settings.qris_static_payload || settings.qris_string || settings.qris_payload || settings.qris_static_qr_url || '').trim())
    );
  }
  if (g === 'duitku') {
    return (
      isEnabledFlag(settings.duitku_enabled) &&
      String(settings.duitku_merchant_code || '').trim() &&
      String(settings.duitku_api_key || '').trim()
    );
  }
  return false;
}

function resolveConfiguredGateway(settings) {
  const def = String(settings?.default_gateway || 'tripay').toLowerCase();
  const order = ['qris_static', 'tripay', 'midtrans', 'xendit', 'duitku'];
  if (isGatewayConfigured(settings, def)) return def;
  for (const g of order) {
    if (isGatewayConfigured(settings, g)) return g;
  }
  return null;
}

function tripayMethodCandidatesForAmount(tripayChannels, amount) {
  const amt = Number(amount || 0) || 0;
  const list = Array.isArray(tripayChannels) ? tripayChannels : [];

  const pickNum = (obj, keys) => {
    for (const k of keys) {
      const v = obj?.[k];
      if (v === undefined || v === null || v === '') continue;
      const n = Number(String(v).replace(/[^\d.]/g, ''));
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  };

  const candidates = [];
  for (const ch of list) {
    const code = String(ch?.code || '').toUpperCase();
    if (!code) continue;
    const minAmt = pickNum(ch, ['min_amount', 'minAmount', 'minimum_amount', 'minimumAmount', 'min', 'minimum']);
    const maxAmt = pickNum(ch, ['max_amount', 'maxAmount', 'maximum_amount', 'maximumAmount', 'max', 'maximum']);
    if (minAmt != null && amt < minAmt) continue;
    if (maxAmt != null && amt > maxAmt) continue;
    candidates.push(code);
  }
  return Array.from(new Set(candidates));
}


// ── Topup seller web: jalur gateway vs manual tegas (audit17) ──
// Method manual (transfer bank/QRIS manual) TIDAK pernah masuk
// transaksi gateway: dulu method manual saat gateway online
// membuat transaksi gateway sebesar amount, tetapi callback
// mengkredit total_amount = amount + kode unik yang tidak
// dibayar. Sekarang:
// - gateway online (tripay/midtrans/xendit/duitku): method wajib
//   saluran aktif gateway itu, kode unik 0, nominal transaksi
//   gateway = total_amount = kredit callback (sama persis).
// - manual (tanpa gateway / QRIS statis): method manual/QRIS,
//   total = amount + kode unik dari allocator bersama (ikut
//   registry invoice/voucher/topup pelanggan/donasi/seller),
//   payment_gateway='manual', verifikasi manual admin eksplisit
//   di payload/status; tidak ada kredit callback otomatis dan
//   tidak ditambah kandidat payment-notif seller.
const AGENT_TOPUP_MANUAL_METHODS = ['MANUAL_BANK', 'QRIS_MANUAL'];
const AGENT_TOPUP_GATEWAY_METHODS = {
  midtrans: ['SNAP', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
  xendit: ['XENDIT', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
  duitku: ['DUITKU', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
};
function agentTopupLane(gateway, method, tripayCandidates) {
  const m = String(method || '').trim().toUpperCase();
  const g = String(gateway || '').trim().toLowerCase();
  if (!g || g === 'qris_static') {
    if (m === 'QRIS' || AGENT_TOPUP_MANUAL_METHODS.includes(m)) {
      return { ok: true, lane: 'manual', method: m, gateway: 'manual' };
    }
    return { ok: false, message: 'Metode pembayaran tidak aktif. Pilih QRIS atau Transfer Bank manual.' };
  }
  if (AGENT_TOPUP_MANUAL_METHODS.includes(m)) {
    return { ok: false, message: 'Transfer manual tidak tersedia saat pembayaran online aktif. Pilih metode pembayaran online yang tampil.' };
  }
  if (g === 'tripay') {
    const allowed = (Array.isArray(tripayCandidates) ? tripayCandidates : [])
      .map((c) => String(c || '').toUpperCase()).filter(Boolean);
    if (!allowed.length) {
      return { ok: false, message: 'Saluran pembayaran online belum terbaca. Coba lagi sebentar; top-up belum dibuat.' };
    }
    if (!allowed.includes(m)) {
      return { ok: false, message: 'Metode pembayaran tidak aktif untuk nominal ini. Muat ulang lalu pilih metode yang tampil.' };
    }
    return { ok: true, lane: 'gateway', method: m, gateway: g };
  }
  const allowed = AGENT_TOPUP_GATEWAY_METHODS[g];
  if (!allowed) return { ok: false, message: 'Pembayaran online belum terkonfigurasi. Hubungi Admin.' };
  if (!allowed.includes(m)) {
    return { ok: false, message: 'Metode pembayaran tidak aktif. Muat ulang lalu pilih metode yang tampil.' };
  }
  return { ok: true, lane: 'gateway', method: m, gateway: g };
}

function requireAgentSession(req, res, next) {
  revokeStaleSessionRoles(req.session, ['agent']);
  if (req.session && req.session.isAgent && req.session.agentId) return next();
  return res.redirect('/agent/login');
}

function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

function popReceipt(req) {
  const r = req.session._agentReceipt;
  delete req.session._agentReceipt;
  return r || null;
}


// ── Anti klik-dobel seller web ──────────────────────────────────────
// Token idempotency per render dashboard: klik dobel / submit ulang
// form yang sama tidak memotong saldo dua kali. Transaksi baru yang
// disengaja memakai token baru dari render berikutnya.
// Persisten tabel DB (sama jalur API): restart server / lewat
// 15 menit tidak membuat submit ulang memotong saldo dua kali.
const sellerIdemStore = moneyPolicy.createDbIdempotencyStore(db);
function sellerIdemClaim(agentId, action, rawKey, fingerprint) {
  const key = String(rawKey || '').trim().slice(0, 128);
  // Kunci wajib: dashboard resmi menyertakan formToken per render.
  if (key.length < 8) {
    return { duplicate: true, missingKey: true,
      wait: Promise.resolve({}),
      beginEffect() {}, forceRelease() {}, releaseProven() {}, finish() {} };
  }
  const scoped = `web-seller:${agentId}:${action}:${key}`;
  const fp = String(fingerprint || action);
  const claim = sellerIdemStore.claim(scoped, fp);
  if (claim.state === 'new') {
    return {
      duplicate: false,
      beginEffect() { sellerIdemStore.beginEffect(scoped); },
      forceRelease() { /* lama: no-op, pakai releaseProven */ },
      releaseProven(proof) { sellerIdemStore.releaseProvenNoEffect(scoped, proof); },
      finish(receipt, msg, effectDone = false) {
        // Sesudah efek sukses token TIDAK pernah dilepas walau
        // struk/WA/pesan sesudahnya gagal. Sebelum efek, penolakan
        // pasti boleh dilepas agar form yang sama bisa diperbaiki.
        if (effectDone) {
          sellerIdemStore.complete(scoped,
            { receipt: receipt || null, msg: msg || null });
        } else if (!msg || msg.type === 'error') {
          // beginEffect sudah menandai uncertain bila service
          // sempat dipanggil; release biasa menjadi no-op di sana.
          sellerIdemStore.release(scoped);
        } else {
          sellerIdemStore.complete(scoped,
            { receipt: receipt || null, msg: msg || null });
        }
      }
    };
  }
  // done/conflict/pending: duplikat. Pending ditunggu sebentar
  // (poll tabel) agar struk pemenang bisa ditampilkan; conflict
  // (form berubah, kunci sama) tidak menjalankan aksi kedua.
  const wait = (async () => {
    if (claim.state === 'done') return claim.result || {};
    if (claim.state === 'conflict') return {};
    for (let i = 0; i < 50; i++) {
      await new Promise(r => setTimeout(r, 200));
      const again = sellerIdemStore.claim(scoped, fp);
      if (again.state === 'done') return again.result || {};
      if (again.state === 'new') {
        // Pemenang gagal & melepas token: jangan jalankan aksi di
        // sini (form duplikat), lepas lagi agar retry sah bisa.
        sellerIdemStore.release(scoped);
        return {};
      }
    }
    return {};
  })();
  return { duplicate: true, wait, beginEffect() {}, forceRelease() {}, releaseProven() {}, finish() {} };
}

/**
 * WA pembeli/pelanggan dari seller web: kategori payment sama
 * seperti jalur APK seller (lolos jam tenang, tetap satu pintu
 * waGuard). Status struk jujur dari hasil kirim sebenarnya.
 */
async function sendSellerBuyerWa({ phone, msg, eventType, imageOpts = null }) {
  const enabled = require('../utils/backupSchedule')
    .parseBooleanSetting(getSetting('whatsapp_enabled', false), false);
  if (!enabled || !phone) {
    return { waSent: false, waStatus: 'not_sent',
      waStatusLabel: 'Tidak terkirim (WA nonaktif / nomor kosong)' };
  }
  let heldReason = '';
  try {
    // Satu pintu + kontrak satu bentuk yang sama dengan jalur WA lain.
    const waSvc = require('../services/whatsappService');
    const res = await require('../utils/voucherWaImage').sendVoucherWa(
      waSvc.sendWhatsAppMessage, phone, msg, {
      category: 'payment', eventType, recipientRole: 'customer',
      customerContext: /voucher/.test(String(eventType || ''))
        ? 'voucher' : 'payment_success',
      onHeld: (reason) => { heldReason = String(reason || ''); }
    }, imageOpts);
    if (res && res.sent === true) {
      return { waSent: true, waStatus: 'sent',
        waStatusLabel: res.textOnly
          ? 'Terkirim (gambar gagal, hanya teks)' : 'Terkirim' };
    }
    return { waSent: false, waStatus: 'failed', waStatusLabel: 'Gagal terkirim' };
  } catch (e) {
    const reason = String((e && e.heldReason) || heldReason || '');
    if (/jam tenang/i.test(reason)) {
      return { waSent: false, waStatus: 'queued_quiet',
        waStatusLabel: 'Antre jam tenang (dikirim pagi)' };
    }
    if (reason) {
      return { waSent: false, waStatus: 'queued',
        waStatusLabel: 'Antre (ditahan penjaga anti-spam)' };
    }
    return { waSent: false, waStatus: 'failed',
      waStatusLabel: 'Gagal terkirim (WA belum terhubung)' };
  }
}
function company() {
  return getSetting('company_header', 'GobesNet');
}

router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.settings = getSettings();
  res.locals.formatDateLocal = formatDateLocal;
  res.locals.getNowLocal = getNowLocal;
  next();
});

let loginRateLimiter = (req, res, next) => next();
try {
  const rlMod = require('../middleware/rateLimiter');
  if (rlMod && typeof rlMod.loginRateLimiter === 'function') {
    loginRateLimiter = rlMod.loginRateLimiter;
  }
} catch (e) {}

router.get('/login', (req, res) => {
  revokeStaleSessionRoles(req.session, ['agent']);
  if (req.session && req.session.isAgent) return res.redirect('/agent');
  res.render('agent/login', { title: 'Login Agent', company: company(), error: null });
});

router.post('/login', loginRateLimiter, express.urlencoded({ extended: true }), async (req, res) => {
  const ip = req.ip || req.connection?.remoteAddress || '127.0.0.1';
  if (securityWatchdog.isIpBlocked(ip)) {
    return res.render('agent/login', { 
      title: 'Login Agent', 
      company: company(), 
      error: 'Akses login diblokir sementara karena terdeteksi percobaan login berulang kali. Silakan hubungi administrator.' 
    });
  }

  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const agent = agentSvc.authenticate(username, password);
  if (agent) {
    await securityWatchdog.recordAppLoginAttempt({ type: 'agent', username, ip, success: true });
    const preserved = preservedRoleData(req.session, ['agent']);
    await new Promise((resolve) => {
      if (req.session && typeof req.session.regenerate === 'function') {
        req.session.regenerate(() => resolve());
      } else resolve();
    });
    Object.assign(req.session, preserved);
    req.session.isAgent = true;
    req.session.agentId = agent.id;
    req.session.agentName = agent.name;
    stampSessionCredential(req.session, 'agent', agent.id);
    return res.redirect('/agent');
  }

  await securityWatchdog.recordAppLoginAttempt({ 
    type: 'agent', 
    username, 
    ip, 
    success: false, 
    userAgent: req.get('user-agent') 
  });
  return res.render('agent/login', { title: 'Login Agent', company: company(), error: 'Username atau password salah!' });
});

// POST saja + CSRF Origin/Referer global (audit putaran 24).
router.post('/logout', (req, res) => {
  logoutRoles(req, res, ['agent'], '/agent/login');
});

router.get('/', requireAgentSession, async (req, res, next) => {
  try {
    const settings = getSettings();
    const agentId = req.session.agentId;
    const agent = agentSvc.getAgentById(agentId);
    if (!agent) {
      // Akun seller hilang: cabut kunci seller saja, peran lain tetap.
      return logoutRoles(req, res, ['agent'], '/agent/login');
    }
    const q = String(req.query.q || '').trim();

    const invoices = q ? billingSvc.getInvoicesByAny(q) : [];
    // Seller hanya field minimum: tanpa alamat/IP/MAC/WA/tag/router.
    const visibleInvoices = (Array.isArray(invoices) ? invoices : [])
      .map(r => moneyPolicy.sellerSearchSafe(r));

    const prices = agentSvc
      .getAgentPrices(agentId)
      .filter(p => p && require('../utils/moneyStatus').isMoneyBooleanTrue(p.is_active)) /* Audit45 #2 */
      .sort((a, b) => {
        const as = Number(a.sell_price || 0);
        const bs = Number(b.sell_price || 0);
        if (as !== bs) return as - bs;
        const ab = Number(a.buy_price || 0);
        const bb = Number(b.buy_price || 0);
        if (ab !== bb) return ab - bb;
        const ap = String(a.profile_name || '');
        const bp = String(b.profile_name || '');
        return ap.localeCompare(bp);
      });
    const txQ = String(req.query.tx_q || '').trim().slice(0, 64);
    const txPageSize = 20;
    const txTotal = agentSvc.countAgentTransactions
      ? agentSvc.countAgentTransactions({ agentId, q: txQ }) : 0;
    const txTotalPages = Math.max(1, Math.ceil(txTotal / txPageSize));
    const txPage = Math.min(txTotalPages,
      Math.max(1, Math.floor(Number(req.query.tx_page) || 1)));
    const txs = (agentSvc.listAgentTransactions({ agentId,
        limit: txPageSize, offset: (txPage - 1) * txPageSize, q: txQ }) || [])
      .map(t => ({ ...t, ...moneyPolicy.sellerTxDelta(t),
        ...moneyPolicy.sellerTxStatus(t) }));

    // Fetch payment channels
    let paymentChannels = [];
    try {
      const gateway = resolveConfiguredGateway(settings);
      if (!gateway) {
        paymentChannels = [];
      } else if (gateway === 'tripay') {
        paymentChannels = await Promise.race([
          paymentSvc.getTripayChannels(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Tripay timeout')), 2500))
        ]).catch(() => []);
      } else if (gateway === 'midtrans') {
        paymentChannels = [
          { code: 'SNAP', name: 'Semua Metode (Snap)', group: 'E-Wallet', active: true },
          { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', active: true },
          { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
          { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
          { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
          { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
          { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
        ];
      } else if (gateway === 'xendit') {
        paymentChannels = [
          { code: 'XENDIT', name: 'Semua Metode', group: 'E-Wallet', active: true },
          { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', active: true },
          { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
          { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
          { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
          { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
          { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
        ];
      } else if (gateway === 'duitku') {
        paymentChannels = [
          { code: 'DUITKU', name: 'Semua Metode', group: 'E-Wallet', active: true },
          { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', active: true },
          { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
          { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
          { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
          { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
          { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
        ];
      }
      if (paymentChannels.length === 0) {
        paymentChannels = [
          { code: 'QRIS', name: 'QRIS Dinamis', group: 'Instant QRIS', active: true },
          { code: 'MANUAL_BANK', name: 'Transfer Bank (Kode Unik Otomatis)', group: 'Transfer Bank', active: true }
        ];
      }
    } catch(e) {
      paymentChannels = [];
    }

    let activeTopup = null;
    const topupId = require('../utils/moneyStatus').strictPositiveId44(req.query.topup_id) ?? 0; // Audit46 #7
    if (topupId > 0) {
      const treq = db.prepare('SELECT * FROM agent_topup_requests WHERE id = ? AND agent_id = ?').get(topupId, agent.id);
      if (treq && String(treq.status || '').trim().toLowerCase() === 'pending') {
        try {
          treq.payloadObj = treq.payment_payload ? JSON.parse(treq.payment_payload) : {};
        } catch (_) {
          treq.payloadObj = {};
        }
        activeTopup = treq;
      }
    }

    res.render('agent/dashboard', {
      title: 'Dashboard Agent',
      company: company(),
      agent,
      q,
      invoices: visibleInvoices,
      prices,
      txs, txQ, txPage, txTotalPages, txTotal,
      paymentChannels,
      activeTopup,
      settings,
      formToken: crypto.randomUUID(),
      msg: flashMsg(req),
      receipt: popReceipt(req)
    });
  } catch (err) {
    next(err);
  }
});

router.post('/topup/create', requireAgentSession, express.urlencoded({ extended: true }), async (req, res) => {
  // Audit35 integrasi: topup seller ditolak selama maintenance
  // restore, sebelum baris pending/gateway dibuat.
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembuatan topup seller');
  } catch (maintErr) {
    req.session._msg = { type: 'error', text: maintErr.message };
    return res.redirect('/agent');
  }
  const settings = getSettings();
  const agentId = req.session.agentId;
  const agent = agentSvc.getAgentById(agentId);
  if (!agent) return res.redirect('/agent/login');

  const amount = moneyPolicy.parsePositiveIntMoney(req.body.amount);
  let method = String(req.body.method || 'QRIS').trim().toUpperCase();
  if (amount === null || amount < 10000) {
    req.session._msg = { type: 'error', text: 'Nominal top-up wajib angka bulat, minimal Rp 10.000' };
    return res.redirect('/agent');
  }
  if (amount > 25000000) {
    req.session._msg = { type: 'error', text: 'Maksimal top-up Rp 25.000.000 per transaksi. Hubungi Admin untuk nominal lebih besar.' };
    return res.redirect('/agent');
  }

  // Validasi method aktif SEBELUM baris pending dibuat (audit17).
  const gateway = resolveConfiguredGateway(settings);
  let tripayChannels = null;
  let tripayCandidates = null;
  if (gateway === 'tripay' && !AGENT_TOPUP_MANUAL_METHODS.includes(method)) {
    try {
      tripayChannels = await paymentSvc.getTripayChannels();
      tripayCandidates = tripayMethodCandidatesForAmount(tripayChannels, amount);
    } catch (_) {
      tripayChannels = null;
      tripayCandidates = null;
    }
  }
  const laneInfo = agentTopupLane(gateway, method, tripayCandidates);
  if (!laneInfo.ok) {
    req.session._msg = { type: 'error', text: laneInfo.message };
    return res.redirect('/agent');
  }
  method = laneInfo.method;
  const manualLane = laneInfo.lane === 'manual';

  // Pending lama kedaluwarsa jujur + batas pending aktif +
  // submit dobel nominal+method sama memakai pending yang sama
  // (form topup web belum membawa kunci per dialog). Pending
  // nominal sama tetapi method/jalur beda tidak dipakai diam-diam.
  {
    // Audit32: expiry zona tegas; error DB tidak ditelan;
    // topup nominal+method sama boleh dua (kode unik beda).
    const pendRows = db.prepare(`SELECT id, payment_expires_at, created_at
      FROM agent_topup_requests WHERE agent_id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`).all(agentId);
    for (const pr of pendRows) {
      let expMs = null;
      if (pr.payment_expires_at) {
        const rawExp = String(pr.payment_expires_at);
        expMs = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(rawExp) ? rawExp : rawExp.replace(' ', 'T') + '+07:00').getTime();
      }
      const createdMs = new Date(String(pr.created_at || '').replace(' ', 'T') + '+07:00').getTime();
      if ((expMs && expMs <= Date.now()) || (!expMs && createdMs && Date.now() - createdMs > 7 * 86400000)) {
        db.prepare(`UPDATE agent_topup_requests SET status='expired', updated_at=(NOW_LOCAL())
          WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`).run(pr.id);
      }
    }
    const pendingCount = Number(db.prepare(`SELECT COUNT(*) AS c
      FROM agent_topup_requests WHERE agent_id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`)
      .get(agentId)?.c || 0);
    if (pendingCount >= 3) {
      req.session._msg = { type: 'error', text: 'Sudah ada 3 top-up menunggu pembayaran. Selesaikan/batalkan dulu sebelum membuat baru.' };
      return res.redirect('/agent');
    }
  }

  let topupReqId = null;
  let topupCompleted = false;
  try {
    // Alokasi + insert reservasi dalam satu blok sinkron (tanpa
    // await di antaranya): total pending langsung terlihat
    // allocator entitas lain, tidak ada jendela tabrakan.
    // Gateway: kode unik 0, total = amount.
    // Manual: kode unik allocator bersama, total = amount + kode.
    let uniqueCode = 0;
    let totalAmount = amount;
    if (manualLane) {
      const alloc = uniqueCodeService.allocateUniqueCode(amount, { randomize: true });
      uniqueCode = alloc.uniqueCode;
      totalAmount = alloc.amountUnique;
    }
    const reservation = {
      unique_code: uniqueCode,
      total_amount: totalAmount,
      credit_amount: totalAmount,
      method,
      manual_verification: manualLane,
      verification: manualLane ? 'manual_admin' : 'gateway_callback',
    };
    try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db); } catch (_) {}
    let topupExpiresAt = paymentSvc.resolvePaymentExpiresAt(manualLane ? 'manual' : gateway, null);
    let ins;
    try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db); } catch (_) {}
    try {
      ins = db.prepare(`INSERT INTO agent_topup_requests
        (agent_id, amount, status, payment_gateway, payment_order_id, payment_payload, qris_unique_code, qris_amount_unique, qris_assigned_at, payment_expires_at)
        VALUES (?, ?, 'pending', ?, '', ?, ?, ?, (NOW_LOCAL()), ?)`)
        .run(agentId, amount, manualLane ? 'manual' : gateway, JSON.stringify(reservation),
          uniqueCode || null, manualLane ? totalAmount : null, topupExpiresAt);
    } catch (e) {
      if (!/no such column|has no column/i.test(String(e.message || e))) throw e;
      ins = db.prepare(`INSERT INTO agent_topup_requests
        (agent_id, amount, status, payment_gateway, payment_order_id, payment_payload)
        VALUES (?, ?, 'pending', ?, '', ?)`)
        .run(agentId, amount, manualLane ? 'manual' : gateway, JSON.stringify(reservation));
    }
    const reqId = Number(ins.lastInsertRowid);
    topupReqId = reqId;
    db.prepare('UPDATE agent_topup_requests SET payment_order_id=? WHERE id=?')
      .run(`AGTOP${reqId}`, reqId);

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const appUrl = settings.app_url || `${protocol}://${req.get('host')}`;
    // Nominal transaksi gateway = total = kredit callback.
    const invoiceLike = { id: `AGTOP${reqId}`, amount: totalAmount, item_name: `Top-Up Deposit Agent ${agent.name}`, sku: `AGTOP-${reqId}` };
    const buyer = { name: agent.name, phone: agent.phone || '', email: '' };
    const returnPath = `/agent?topup_id=${reqId}&info=topup_pending`;

    let result = { success: true, link: `${appUrl}/agent?topup_id=${reqId}`, order_id: `AGTOP${reqId}`, reference: `AGTOP${reqId}` };
    if (!manualLane && gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(invoiceLike, buyer, method === 'SNAP' ? 'snap' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name });
    } else if (!manualLane && gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(invoiceLike, buyer, method === 'XENDIT' ? 'xendit' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', description: invoiceLike.item_name });
    } else if (!manualLane && gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(invoiceLike, buyer, method === 'DUITKU' ? 'duitku' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name });
    } else if (!manualLane && gateway === 'tripay') {
      try {
        result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name, sku: invoiceLike.sku, callbackPath: '/customer/payment/callback' });
      } catch (e) {
        const msg = String(e?.message || e || '');
        const canRetry =
          (msg.includes('Payment channel is not enabled') || msg.includes('Minimum payment amount')) &&
          Array.isArray(tripayChannels) &&
          tripayChannels.length > 0;
        if (!canRetry) throw e;

        const pool = (tripayCandidates && tripayCandidates.length > 0)
          ? tripayCandidates
          : tripayMethodCandidatesForAmount(tripayChannels, amount);
        const fallback = (pool || []).filter(code => code && code !== method)[0];
        if (!fallback) throw e;

        method = fallback;
        result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name, sku: invoiceLike.sku, callbackPath: '/customer/payment/callback' });
      }
    }

    if (!manualLane && result && result.success === false) {
      throw paymentSvc.gatewayNoTransactionError(
        result.message || 'Gagal membuat transaksi');
    }
    if (!manualLane && !(result && result.link)) {
      throw new Error('Gateway menerima permintaan tetapi link pembayaran tidak terbaca; status transaksi belum pasti.');
    }

    let qrImageBase64 = '';
    let qrString = manualLane ? '' : (result?.qr_string || result?.payload?.qr_string || '');
    let qrAmountEmbedded = Boolean(qrString);
    const staticPayload = isGatewayConfigured(settings, 'qris_static')
      ? String(settings.qris_static_payload || settings.qris_string || settings.qris_payload || '').trim() : '';
    // QRIS statis hanya jalur manual: jalur gateway tidak dicampur
    // QR manual bernominal sama tanpa kode unik/callback.
    if (manualLane && !qrString && staticPayload) {
      try {
        qrString = qrisUtil.convertStaticQrisToDynamic(staticPayload, totalAmount);
        qrAmountEmbedded = true;
      } catch (_) {
        qrString = staticPayload;
        qrAmountEmbedded = false;
      }
    }
    const qrInfo = moneyPolicy.qrTopupLabel({
      qrString, paymentLink: result?.link || '', amountEmbedded: qrAmountEmbedded, total: totalAmount
    });
    const manualWarning = manualLane
      ? 'Bayar persis total termasuk kode unik: saldo masuk OTOMATIS bila notifikasi e-wallet cocok persis; bila tidak terbaca/tidak cocok, menunggu verifikasi manual admin.'
      : null;

    if (qrString) {
      try {
        qrImageBase64 = await QRCode.toDataURL(qrString, { width: 500, margin: 2 });
      } catch (_) {}
    } else if (result?.link && !manualLane) {
      try {
        qrImageBase64 = await QRCode.toDataURL(result.link, { width: 500, margin: 2 });
      } catch (_) {}
    }

    const payloadObj = {
      ...(manualLane ? {} : (result.payload || {})),
      unique_code: uniqueCode,
      total_amount: totalAmount,
      credit_amount: totalAmount,
      method,
      manual_verification: manualLane,
      verification: manualLane ? 'manual_admin' : 'gateway_callback',
      qr_string: qrString,
      qr_image: qrImageBase64,
      qr_kind: qrInfo.kind, qr_label: qrInfo.label,
      qr_warning: manualWarning
        ? (qrInfo.warning ? qrInfo.warning + ' ' + manualWarning : manualWarning)
        : qrInfo.warning,
      va_number: manualLane ? '' : (result.va_number || result.payload?.pay_code || ''),
      bank_name: settings.bank_name || 'BCA',
      bank_account: settings.bank_account_number || '',
      bank_holder: settings.bank_account_holder || ''
    };

    if (!manualLane) topupExpiresAt = paymentSvc.resolvePaymentExpiresAt(gateway, result);
    db.prepare(`UPDATE agent_topup_requests SET payment_gateway=?, payment_order_id=?, payment_link=?, payment_reference=?, payment_payload=?, payment_expires_at=?, updated_at=(NOW_LOCAL()) WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`)
      .run(manualLane ? 'manual' : gateway, result.order_id || `AGTOP${reqId}`,
        manualLane ? '' : (result.link || ''), result.reference || '',
        JSON.stringify(payloadObj), topupExpiresAt, reqId);
    if (!manualLane) {
      try { require('../services/moneyAudit32Service').recordPaymentLink(db, {
        entityType: 'agent_topup', entityId: reqId, orderId: result.order_id,
        gateway, method, link: result.link, expiresAt: topupExpiresAt }); } catch (_) {}
    }
    topupCompleted = true;

    return res.redirect(`/agent?topup_id=${reqId}`);
  } catch (e) {
    // Pending yatim (audit25): gagal terbukti tanpa transaksi
    // gateway (atau jalur manual lokal, belum ada cara bayar
    // yang tampil) meng-expire pending agar tidak mengunci
    // nominal sama/batas 3 pending dan retry bisa. Gagal belum
    // pasti (timeout/5xx/link hilang) pending dipertahankan
    // karena callback mungkin datang.
    const provenNoTransaction = !topupCompleted && topupReqId &&
      (manualLane || paymentSvc.isGatewayNoTransactionError(e));
    let expired = false;
    if (provenNoTransaction) {
      try {
        expired = db.prepare(`UPDATE agent_topup_requests
          SET status = 'expired', updated_at = (NOW_LOCAL())
          WHERE id = ? AND agent_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`)
          .run(topupReqId, agentId).changes === 1;
      } catch (_) { expired = false; }
    }
    req.session._msg = { type: 'error',
      text: 'Gagal: ' + e.message + (expired
        ? ' Silakan coba lagi.'
        : topupReqId && !topupCompleted
          ? ' Status belum pasti; periksa top-up pending dan jangan buat top-up baru dulu.'
          : '') };
    return res.redirect('/agent');
  }
});

// Cek Status Topup Saldo Agent (AJAX / Polling)
router.get('/topup/status/:id', requireAgentSession, (req, res) => {
  try {
    const reqId = require('../utils/moneyStatus').strictPositiveId44(req.params.id); // Audit45 integrasi ID ketat
    if (reqId === null) return res.status(404).json({ success: false, message: 'Request tidak ditemukan' });
    const treq = db.prepare('SELECT * FROM agent_topup_requests WHERE id = ? AND agent_id = ?').get(reqId, req.session.agentId);
    if (!treq) return res.status(404).json({ success: false, message: 'Request tidak ditemukan' });

    let pObj = {};
    try {
      pObj = treq.payment_payload ? JSON.parse(treq.payment_payload) : {};
    } catch (_) {}
    const uniqueCode = Number(pObj.unique_code || 0);
    const totalAmount = Number(pObj.total_amount || (Number(treq.amount || 0) + uniqueCode));
    const manualVerification = pObj.manual_verification === true ||
      ['manual', 'qris_static'].includes(String(treq.payment_gateway || '').toLowerCase());

    const freshAgent = agentSvc.getAgentById(req.session.agentId);
    res.json({
      success: true,
      status: require('../utils/moneyStatus').canonicalPaidStatus46(treq.status || 'pending'), // Audit46 #4
      amount: Number(treq.amount || 0),
      uniqueCode: uniqueCode,
      totalAmount: totalAmount,
      method: pObj.method || null,
      paymentGateway: treq.payment_gateway || null,
      manualVerification,
      verification: manualVerification ? 'manual_admin' : 'gateway_callback',
      verificationLabel: manualVerification
        ? 'Saldo masuk otomatis bila notifikasi e-wallet cocok persis nominal unik; bila belum terbaca, menunggu verifikasi manual admin.'
        : 'Saldo masuk otomatis sesudah pembayaran online terkonfirmasi.',
      currentBalance: freshAgent?.balance === null || freshAgent?.balance === undefined ? null : Number(freshAgent.balance)
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/pay-invoice', requireAgentSession, express.urlencoded({ extended: true }), async (req, res) => {
  const claim = sellerIdemClaim(req.session.agentId, 'pay-invoice', req.body.idempotency_key,
    'invoice:' + String(req.body.invoice_id || '') + ':' + String(req.body.note || '').trim());
  if (claim.duplicate) {
    const done = await claim.wait;
    if (done && done.receipt) req.session._agentReceipt = done.receipt;
    req.session._msg = claim.missingKey
      ? { type: 'error', text: 'Form kedaluwarsa (kunci anti-dobel tidak ada). Muat ulang dashboard lalu coba lagi.' }
      : { type: 'warning', text: 'Klik dobel ditahan: pembayaran ini sudah diproses, saldo tidak dipotong lagi.' };
    return res.redirect('/agent');
  }
  let idemEffectDone = false;
  try {
    const invoiceId = require('../utils/moneyStatus').strictPositiveId44(req.body.invoice_id) ?? 0; // Audit46 #7
    if (!invoiceId) throw new Error('Invoice ID tidak valid');
    const note = String(req.body.note || '').trim();
    claim.beginEffect();
    const result = await agentSvc.payInvoiceAsAgent(req.session.agentId, invoiceId, note, { type: 'agent', id: req.session.agentId, name: req.session.agentName || 'Seller' });
    idemEffectDone = true;

    const customer = customerSvc.getCustomerById(result.invoice.customer_id);

    let waResult = { waSent: false, waStatus: 'not_sent',
      waStatusLabel: 'Tidak terkirim (nomor pelanggan kosong)' };
    if (customer && customer.phone) {
      try {
        {
          const allSettings = getSettings();
          const appUrl = (allSettings.public_base_url || '').replace(/\/$/, '');
          const portalUrl = appUrl ? `${appUrl}/customer` : '';
          const template = db.getAppSetting('whatsapp_payment_success_message', '');

          const msg = whatsappService.formatPaymentSuccessMessage({
            customerName: customer.name,
            invoiceId: result.invoice.id,
            customerUsername: customer.pppoe_username || customer.id || '-',
            packageName: customer.package_name || '-',
            periodMonth: result.invoice.period_month,
            periodYear: result.invoice.period_year,
            amount: result.invoice.amount,
            paymentMethod: `Agen ${result.agent.name}`,
            paidAt: new Date(),
            companyName: allSettings.company_header || 'GOBESNET',
            companyPhone: allSettings.company_phone || '',
            portalUrl,
            customTemplate: template
          });

          waResult = await sendSellerBuyerWa({
            phone: customer.phone, msg, eventType: 'seller_pppoe_payment' });
        }
      } catch (e) {
        waResult = { waSent: false, waStatus: 'failed', waStatusLabel: 'Gagal terkirim' };
      }
    }

    req.session._agentReceipt = {
      type: 'invoice',
      tx_id: Number(result.tx?.id || 0),
      created_at: new Date().toISOString(),
      invoice_id: result.invoice.id,
      customer_name: customer?.name || '',
      customer_phone: customer?.phone || '',
      period: `${moneyPolicy.periodLabel(result.invoice.period_month, result.invoice.period_year)}`,
      amount: Number(result.invoice.amount || 0),
      cost: Number(result.tx.cost || 0),
      fee: Number(result.tx.fee || 0),
      waSent: waResult.waSent,
      waStatus: waResult.waStatus,
      waStatusLabel: waResult.waStatusLabel
    };

    req.session._msg = { type: 'success', text: 'Pembayaran berhasil diproses.' };
  } catch (e) {
    if (!idemEffectDone && e.definiteNoEffect === true) claim.releaseProven('payInvoiceAsAgent transaksi atomik rollback: ' + e.message);
    req.session._msg = idemEffectDone
      ? { type: 'warning', text: 'Pembayaran sudah diproses dan saldo sudah terpotong. Jangan ulangi; periksa riwayat transaksi. Detail tampilan: ' + e.message }
      : { type: 'error', text: 'Gagal: ' + e.message };
  }
  claim.finish(req.session._agentReceipt, req.session._msg, idemEffectDone);
  res.redirect('/agent');
});

router.post('/sell-voucher', requireAgentSession, express.urlencoded({ extended: true }), async (req, res) => {
  const claim = sellerIdemClaim(req.session.agentId, 'sell-voucher', req.body.idempotency_key,
    'price:' + String(req.body.price_key || req.body.price_id || '') + ':' + String(req.body.buyer_phone || '').trim());
  if (claim.duplicate) {
    const done = await claim.wait;
    if (done && done.receipt) req.session._agentReceipt = done.receipt;
    req.session._msg = claim.missingKey
      ? { type: 'error', text: 'Form kedaluwarsa (kunci anti-dobel tidak ada). Muat ulang dashboard lalu coba lagi.' }
      : { type: 'warning', text: 'Klik dobel ditahan: voucher ini sudah dibuat, saldo tidak dipotong lagi.' };
    return res.redirect('/agent');
  }
  let idemEffectDone = false;
  try {
    const priceId = String(req.body.price_key || req.body.price_id || '').trim();
    if (!priceId) throw new Error('Harga voucher tidak valid. Muat ulang daftar harga.');
    const buyerCheck = moneyPolicy.validateBuyerPhoneId(req.body.buyer_phone || '');
    if (!buyerCheck.ok) throw new Error(buyerCheck.error);
    const buyerPhone = buyerCheck.phone;
    claim.beginEffect();
    const result = await agentSvc.sellVoucherAsAgent(req.session.agentId, priceId,
      { buyer_phone: buyerPhone });
    idemEffectDone = true;

    let waResult = { waSent: false, waStatus: 'not_sent',
      waStatusLabel: 'Tidak terkirim (nomor pembeli kosong)' };
    if (buyerPhone) {
      try {
        {
          const msg = require('../services/moneyAudit33Service').renderVoucherBuyerMessage({
            renderFn: whatsappService.renderCustomerTemplateMessage,
            paket: result.receipt.profile || '-',
            masaAktif: result.receipt.validity ? require('../utils/voucherWaImage').humanValidityLabel(result.receipt.validity) : '',
            kode: result.receipt.code, password: result.receipt.password,
            harga: `Rp ${Number(result.receipt.sell_price || 0).toLocaleString('id-ID')}` });
          waResult = await sendSellerBuyerWa({
            phone: buyerPhone, msg, eventType: 'seller_voucher_buyer',
            imageOpts: { profile: result.receipt.profile,
              validity: result.receipt.validity ? require('../utils/voucherWaImage').humanValidityLabel(result.receipt.validity) : '',
              code: result.receipt.code, password: result.receipt.password,
              price: `Rp ${Number(result.receipt.sell_price || 0).toLocaleString('id-ID')}`,
              priceNumber: Number(result.receipt.sell_price || 0) } });
        }
      } catch (e) {
        waResult = { waSent: false, waStatus: 'failed', waStatusLabel: 'Gagal terkirim' };
      }
    }

    req.session._agentReceipt = {
      type: 'voucher',
      tx_id: Number(result.tx?.id || 0),
      created_at: new Date().toISOString(),
      profile: result.receipt.profile,
      validity: result.receipt.validity,
      validity_label: require('../utils/voucherWaImage').humanValidityLabel(result.receipt.validity),
      code: result.receipt.code,
      password: result.receipt.password,
      sell_price: Number(result.receipt.sell_price || 0),
      buy_price: Number(result.price.buy_price || 0),
      metadata_conflict_label:
        result.receipt.metadata_conflict_label || null,
      waSent: waResult.waSent,
      waStatus: waResult.waStatus,
      waStatusLabel: waResult.waStatusLabel,
      buyer_phone: buyerPhone
    };

    req.session._msg = { type: 'success',
      text: 'Voucher berhasil dibuat.' +
        (result.receipt.metadata_conflict_label
          ? ' ' + result.receipt.metadata_conflict_label : '') };
  } catch (e) {
    if (!idemEffectDone && e.definiteNoEffect === true) claim.releaseProven('sellVoucherAsAgent penolakan sebelum efek: ' + e.message);
    req.session._msg = idemEffectDone
      ? { type: 'warning', text: 'Voucher sudah dibuat dan saldo sudah terpotong. Jangan buat lagi; periksa riwayat transaksi. Detail tampilan: ' + e.message }
      : { type: 'error', text: 'Gagal: ' + e.message };
  }
  claim.finish(req.session._agentReceipt, req.session._msg, idemEffectDone);
  res.redirect('/agent');
});

// Digiflazz/Pulsa dihapus dari Seller (Imam 2026-12-21).
router.all(['/pulsa', '/pulsa/*', '/api/pulsa/*'], requireAgentSession, (req, res) => res.status(404).send('Layanan Pulsa/PPOB sudah dihapus.'));

router.post('/receipt/clear', requireAgentSession, (req, res) => {
  try {
    delete req.session._agentReceipt;
  } catch {}
  res.redirect('/agent');
});

router.get('/print/tx/:id', requireAgentSession, async (req, res) => {
  try {
    const txId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    if (!txId) return res.status(400).send('ID transaksi tidak valid');

    const tx = agentSvc.getAgentTransactionById(req.session.agentId, txId);
    if (!tx) return res.status(404).send('Transaksi tidak ditemukan');

    if (tx.type === 'voucher_sale') {
      const settings = {
        company_address: getSetting('company_address', ''),
        company_phone: getSetting('company_phone', ''),
        company_whatsapp: getSetting('company_whatsapp', ''),
        whatsapp_admin_numbers: getSetting('whatsapp_admin_numbers', [])
      };
      // QR struk seller: scan langsung login hotspot + kode voucher.
      let qrLogin = '';
      try {
        const hotspot = await resolveHotspotHost({ settings: getSettings(), routerId: tx.router_id, mikrotikService });
        if (tx.voucher_code) qrLogin = await QRCode.toDataURL(qrPayload(hotspot.host, tx.voucher_code, tx.voucher_password), { width: 220, margin: 1 });
      } catch (_) {}
      return res.render('agent/print_thermal_voucher', {
        company: company(),
        settings,
        printPhone: pickPrintPhone(settings),
        printColor: colorForVoucherProfile({ profile_name: tx.profile_name, price: tx.amount_sell }),
        qrLogin,
        validityLabel: tx.validity_label || '',
        ssid: 'gobes.net.wifi.id',
        tx
      });
    }

    if (tx.type === 'invoice_payment') {
      const invoice = billingSvc.getInvoiceById(tx.invoice_id);
      const customer = customerSvc.getCustomerById(tx.customer_id);
      const settings = {
        company_address: getSetting('company_address', ''),
        company_phone: getSetting('company_phone', ''),
        whatsapp_admin_numbers: getSetting('whatsapp_admin_numbers', [])
      };
      return res.render('agent/print_thermal_invoice', {
        company: company(),
        settings,
        tx,
        invoice,
        customer
      });
    }

    return res.status(400).send('Jenis transaksi belum didukung untuk dicetak');
  } catch (e) {
    return res.status(500).send('Gagal mencetak: ' + e.message);
  }
});

// Gambar voucher WA seller (diteruskan sendiri): hanya transaksi
// voucher milik seller yang login, sama seperti cetak struk.
router.get('/voucher-wa-image/:id', requireAgentSession, async (req, res) => {
  try {
    const txId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0;
    if (!txId) return res.status(400).send('ID transaksi tidak valid');
    const tx = agentSvc.getAgentTransactionById(req.session.agentId, txId);
    if (!tx || tx.type !== 'voucher_sale' || !tx.voucher_code) {
      return res.status(404).send('Transaksi voucher tidak ditemukan');
    }
    const buf = await require('../utils/voucherWaImage').renderVoucherWaImage({
      profile: tx.profile_name || '',
      validity: tx.validity_label || '',
      code: tx.voucher_code, password: tx.voucher_password || tx.voucher_code,
      price: `Rp ${Number(tx.amount_sell || 0).toLocaleString('id-ID')}`,
      priceNumber: Number(tx.amount_sell || 0) });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Disposition', 'attachment; filename="voucher-gobesnet.png"');
    return res.send(buf);
  } catch (e) {
    return res.status(500).send('Gagal membuat gambar voucher: ' + e.message);
  }
});

router._internals = { sellerIdemClaim, sendSellerBuyerWa, agentTopupLane };
module.exports = router;
