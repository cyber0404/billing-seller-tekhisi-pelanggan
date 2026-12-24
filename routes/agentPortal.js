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
const mikrotikService = require('../services/mikrotikService');
const { resolveHotspotHost, qrPayload } = require('../utils/hotspotLoginQr');
const { logoutRoles } = require('../utils/roleSession');

function isEnabledFlag(val) {
  if (val === true || val === 1) return true;
  const s = String(val || '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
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
    return isEnabledFlag(settings.xendit_enabled) && String(settings.xendit_api_key || '').trim();
  }
  if (g === 'qris_static') {
    return (
      isEnabledFlag(settings.qris_static_enabled) &&
      Boolean(String(settings.qris_static_payload || settings.qris_static_qr_url || '').trim())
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

function requireAgentSession(req, res, next) {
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
const sellerIdempotency = new Map(); // agent:action:key -> entry
function sellerIdemClaim(agentId, action, rawKey) {
  const key = String(rawKey || '').trim().slice(0, 128);
  if (!key) return { duplicate: false, finish() {} };
  const now = Date.now();
  for (const [k, v] of sellerIdempotency) {
    if (now - v.ts > 15 * 60 * 1000) sellerIdempotency.delete(k);
  }
  const scoped = `${agentId}:${action}:${key}`;
  const existing = sellerIdempotency.get(scoped);
  if (existing) return { duplicate: true, wait: existing.wait, finish() {} };
  let resolveWait;
  const entry = { ts: now, wait: new Promise(r => { resolveWait = r; }) };
  sellerIdempotency.set(scoped, entry);
  return {
    duplicate: false,
    finish(receipt, msg) {
      resolveWait({ receipt: receipt || null, msg: msg || null });
      // Gagal = saldo tidak terpotong: token dilepas agar percobaan
      // ulang form yang sama boleh jalan. Sukses ditahan 15 menit.
      if (!msg || msg.type === 'error') sellerIdempotency.delete(scoped);
    }
  };
}

/**
 * WA pembeli/pelanggan dari seller web: kategori payment sama
 * seperti jalur APK seller (lolos jam tenang, tetap satu pintu
 * waGuard). Status struk jujur dari hasil kirim sebenarnya.
 */
async function sendSellerBuyerWa({ phone, msg, eventType }) {
  if (!getSetting('whatsapp_enabled', false) || !phone) {
    return { waSent: false, waStatus: 'not_sent',
      waStatusLabel: 'Tidak terkirim (WA nonaktif / nomor kosong)' };
  }
  let heldReason = '';
  try {
    const { sendWA } = await import('../services/whatsappBot.mjs');
    const ok = await sendWA(phone, msg, {
      category: 'payment', eventType, recipientRole: 'customer',
      onHeld: (reason) => { heldReason = String(reason || ''); }
    });
    if (ok) return { waSent: true, waStatus: 'sent', waStatusLabel: 'Terkirim' };
    if (/jam tenang/i.test(heldReason)) {
      return { waSent: false, waStatus: 'queued_quiet',
        waStatusLabel: 'Antre jam tenang (dikirim pagi)' };
    }
    if (heldReason) {
      return { waSent: false, waStatus: 'queued',
        waStatusLabel: 'Antre (ditahan penjaga anti-spam)' };
    }
    return { waSent: false, waStatus: 'failed', waStatusLabel: 'Gagal terkirim' };
  } catch (_) {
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
    req.session.isAgent = true;
    req.session.agentId = agent.id;
    req.session.agentName = agent.name;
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

router.get('/logout', (req, res) => {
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
    const visibleInvoices = Array.isArray(invoices) ? invoices : [];

    const prices = agentSvc
      .getAgentPrices(agentId)
      .filter(p => p && p.is_active)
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
    const txs = agentSvc.listAgentTransactions({ agentId, limit: 40 });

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
    const topupId = Number(req.query.topup_id || 0);
    if (topupId > 0) {
      const treq = db.prepare('SELECT * FROM agent_topup_requests WHERE id = ? AND agent_id = ?').get(topupId, agent.id);
      if (treq && treq.status === 'pending') {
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
      txs,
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
  const settings = getSettings();
  const agentId = req.session.agentId;
  const agent = agentSvc.getAgentById(agentId);
  if (!agent) return res.redirect('/agent/login');

  const amount = parseInt(req.body.amount || '0');
  let method = String(req.body.method || 'QRIS').toUpperCase();
  if (!amount || amount < 10000) {
    req.session._msg = { type: 'error', text: 'Minimal top-up Rp 10.000' };
    return res.redirect('/agent');
  }

  try {
    const uniqueCode = (((agent.id * 31 + Date.now()) % 899) + 100);
    const gateway = resolveConfiguredGateway(settings);
    const totalAmount = amount + (method === 'MANUAL_BANK' || method === 'QRIS_MANUAL' || !gateway ? uniqueCode : 0);

    const ins = db.prepare(`INSERT INTO agent_topup_requests (agent_id, amount, status) VALUES (?, ?, 'pending')`).run(agentId, amount);
    const reqId = Number(ins.lastInsertRowid);

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const appUrl = settings.app_url || `${protocol}://${req.get('host')}`;
    let tripayChannels = null;
    let tripayCandidates = null;
    if (gateway === 'tripay') {
      try {
        tripayChannels = await paymentSvc.getTripayChannels();
        const allowedList = (tripayChannels || []).map(c => String(c?.code || '').toUpperCase()).filter(Boolean);
        tripayCandidates = tripayMethodCandidatesForAmount(tripayChannels, amount);
        if (!tripayCandidates || tripayCandidates.length === 0) tripayCandidates = allowedList;
        const allowed = new Set(tripayCandidates);
        if (!allowed.has(method)) method = tripayCandidates[0] || 'QRIS';
      } catch {
        method = 'QRIS';
      }
    }

    const invoiceLike = { id: `AGTOP${reqId}`, amount, item_name: `Top-Up Deposit Agent ${agent.name}`, sku: `AGTOP-${reqId}` };
    const buyer = { name: agent.name, phone: agent.phone || '', email: '' };
    const returnPath = `/agent?topup_id=${reqId}&info=topup_pending`;

    let result = { success: true, link: `${appUrl}/agent?topup_id=${reqId}`, order_id: `AGTOP${reqId}`, reference: `AGTOP${reqId}` };
    if (gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(invoiceLike, buyer, method === 'SNAP' ? 'snap' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name });
    } else if (gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(invoiceLike, buyer, method === 'XENDIT' ? 'xendit' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', description: invoiceLike.item_name });
    } else if (gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(invoiceLike, buyer, method === 'DUITKU' ? 'duitku' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name });
    } else if (gateway === 'tripay') {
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

    let qrImageBase64 = '';
    let qrString = result?.qr_string || result?.payload?.qr_string || '';
    const staticPayload = String(settings.qris_static_payload || settings.qris_payload || '').trim();
    if (!qrString && staticPayload) {
      try {
        qrString = qrisUtil.convertStaticQrisToDynamic(staticPayload, totalAmount);
      } catch (_) {
        qrString = staticPayload;
      }
    }

    if (qrString) {
      try {
        qrImageBase64 = await QRCode.toDataURL(qrString, { width: 500, margin: 2 });
      } catch (_) {}
    } else if (result?.link) {
      try {
        qrImageBase64 = await QRCode.toDataURL(result.link, { width: 500, margin: 2 });
      } catch (_) {}
    }

    const payloadObj = {
      ...(result.payload || {}),
      unique_code: uniqueCode,
      total_amount: totalAmount,
      method,
      qr_string: qrString,
      qr_image: qrImageBase64,
      va_number: result.va_number || result.payload?.pay_code || '',
      bank_name: settings.bank_name || 'BCA',
      bank_account: settings.bank_account_number || '',
      bank_holder: settings.bank_account_holder || ''
    };

    db.prepare(`UPDATE agent_topup_requests SET payment_gateway=?, payment_order_id=?, payment_link=?, payment_reference=?, payment_payload=?, updated_at=(NOW_LOCAL()) WHERE id=?`)
      .run(gateway || 'manual', result.order_id || `AGTOP${reqId}`, result.link || '', result.reference || '', JSON.stringify(payloadObj), reqId);

    return res.redirect(`/agent?topup_id=${reqId}`);
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
    return res.redirect('/agent');
  }
});

// Cek Status Topup Saldo Agent (AJAX / Polling)
router.get('/topup/status/:id', requireAgentSession, (req, res) => {
  try {
    const reqId = Number(req.params.id || 0);
    const treq = db.prepare('SELECT * FROM agent_topup_requests WHERE id = ? AND agent_id = ?').get(reqId, req.session.agentId);
    if (!treq) return res.status(404).json({ success: false, message: 'Request tidak ditemukan' });

    let pObj = {};
    try {
      pObj = treq.payment_payload ? JSON.parse(treq.payment_payload) : {};
    } catch (_) {}
    const uniqueCode = Number(pObj.unique_code || 0);
    const totalAmount = Number(pObj.total_amount || (Number(treq.amount || 0) + uniqueCode));

    const freshAgent = agentSvc.getAgentById(req.session.agentId);
    res.json({
      success: true,
      status: treq.status || 'pending',
      amount: Number(treq.amount || 0),
      uniqueCode: uniqueCode,
      totalAmount: totalAmount,
      currentBalance: Number(freshAgent?.balance || 0)
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/pay-invoice', requireAgentSession, express.urlencoded({ extended: true }), async (req, res) => {
  const claim = sellerIdemClaim(req.session.agentId, 'pay-invoice', req.body.idempotency_key);
  if (claim.duplicate) {
    const done = await claim.wait;
    if (done && done.receipt) req.session._agentReceipt = done.receipt;
    req.session._msg = { type: 'warning', text: 'Klik dobel ditahan: pembayaran ini sudah diproses, saldo tidak dipotong lagi.' };
    return res.redirect('/agent');
  }
  try {
    const invoiceId = Number(req.body.invoice_id || 0);
    if (!invoiceId) throw new Error('Invoice ID tidak valid');
    const note = String(req.body.note || '').trim();
    const result = await agentSvc.payInvoiceAsAgent(req.session.agentId, invoiceId, note);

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
      period: `${result.invoice.period_month}/${result.invoice.period_year}`,
      amount: Number(result.invoice.amount || 0),
      cost: Number(result.tx.cost || 0),
      fee: Number(result.tx.fee || 0),
      waSent: waResult.waSent,
      waStatus: waResult.waStatus,
      waStatusLabel: waResult.waStatusLabel
    };

    req.session._msg = { type: 'success', text: 'Pembayaran berhasil diproses.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  claim.finish(req.session._agentReceipt, req.session._msg);
  res.redirect('/agent');
});

router.post('/sell-voucher', requireAgentSession, express.urlencoded({ extended: true }), async (req, res) => {
  const claim = sellerIdemClaim(req.session.agentId, 'sell-voucher', req.body.idempotency_key);
  if (claim.duplicate) {
    const done = await claim.wait;
    if (done && done.receipt) req.session._agentReceipt = done.receipt;
    req.session._msg = { type: 'warning', text: 'Klik dobel ditahan: voucher ini sudah dibuat, saldo tidak dipotong lagi.' };
    return res.redirect('/agent');
  }
  try {
    const priceId = Number(req.body.price_id || 0);
    if (!priceId) throw new Error('Harga voucher tidak valid');
    const buyerPhone = String(req.body.buyer_phone || '').trim();
    const result = await agentSvc.sellVoucherAsAgent(req.session.agentId, priceId, {});

    let waResult = { waSent: false, waStatus: 'not_sent',
      waStatusLabel: 'Tidak terkirim (nomor pembeli kosong)' };
    if (buyerPhone) {
      try {
        {
          const msg =
            `🎫 *VOUCHER HOTSPOT*\n\n` +
            `📦 *Paket:* ${result.receipt.profile}\n` +
            `${result.receipt.validity ? `⏱️ *Masa Aktif:* ${formatVoucherValidity(result.receipt.validity)}\n` : ''}` +
            `👤 *User:* ${result.receipt.code}\n` +
            `🔑 *Pass:* ${result.receipt.password}\n` +
            `💰 *Harga:* Rp ${Number(result.receipt.sell_price || 0).toLocaleString('id-ID')}\n\n` +
            `Simpan voucher ini.`;
          waResult = await sendSellerBuyerWa({
            phone: buyerPhone, msg, eventType: 'seller_voucher_buyer' });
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
      validity_label: formatVoucherValidity(result.receipt.validity),
      code: result.receipt.code,
      password: result.receipt.password,
      sell_price: Number(result.receipt.sell_price || 0),
      buy_price: Number(result.price.buy_price || 0),
      waSent: waResult.waSent,
      waStatus: waResult.waStatus,
      waStatusLabel: waResult.waStatusLabel,
      buyer_phone: buyerPhone
    };

    req.session._msg = { type: 'success', text: 'Voucher berhasil dibuat.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  claim.finish(req.session._agentReceipt, req.session._msg);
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
    const txId = Number(req.params.id || 0);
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
        qrLogin,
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

router._internals = { sellerIdemClaim, sendSellerBuyerWa };
module.exports = router;
