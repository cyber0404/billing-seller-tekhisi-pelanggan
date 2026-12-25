'use strict';
/** Integrasi sisa audit putaran 14: konfirmasi 409 voucher Android+API,
 * cookie peta, agent-summary, CriticalAlert, lokasi, soundbox,
 * secret gateway, innerHTML, optString, paid/lunas. Lokal saja,
 * tanpa build/upload/live. */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };

// 1. API weak-core batch + single admin non-kasir, kasir strongCore
{
  const api = read('routes/customerAPI.js');
  ok(api.includes("code: 'WEAK_VOUCHER_CODE_CONFIRM_REQUIRED'") &&
     api.includes("confirmField: 'confirmWeakVoucherCode'"),
    'API 409 inti lemah kontrak confirmWeakVoucherCode');
  ok((api.match(/weakVoucherConfirmRequiredResponse\(res, codeOpts,/g) || []).length >= 2,
    'API weak-core ditegakkan single + batch');
  ok(api.includes('weakVoucherConfirmed(req.body,') &&
     api.includes("weakVoucherFlag(req.body) ? 'weak:'"),
    'API weak-core flag + fingerprint idempotency weak-ok');
  ok(/strongCore/.test(api), 'kasir tetap strongCore, tidak konfirmasi sendiri');
  ok(api.includes('releaseProvenNoEffect'),
    '409 sebelum efek melepas klaim idempotency (kirim ulang kunci sama)');
}

// 2. Android dialog 409 single + batch
{
  const f = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
  ok(f.includes('showVoucherConfirmDialog') &&
     (f.match(/WEAK_VOUCHER_CODE_CONFIRM_REQUIRED/g) || []).length >= 2 &&
     (f.match(/VOUCHER_ROUTER_CONFIRM_REQUIRED/g) || []).length >= 2,
    'Android dialog 409 lemah + router di single dan batch');
  ok(f.includes('put("confirmWeakVoucherCode", true)') &&
     f.includes('put("confirmPppoeRouter", true)') &&
     f.includes('"confirmPppoeRouterForRouterId"'),
    'Android kirim ulang flag + confirmPppoeRouterForRouterId');
  ok(f.includes('onCancel = { onResult(SubmitOutcome.REJECTED) }') &&
     f.includes('Batal tidak membuat'),
    'Android batal tidak membuat voucher, isian dibuka lagi');
  ok((f.match(/idempotencyKey,\n\s+priceOverrideReason = priceOverrideReason,\n\s+confirmWeakVoucherCode =/g) || []).length >= 4,
    'Android kirim ulang kunci idempotency yang sama');
  ok(f.includes('RoleGuard.isCashier()') &&
     f.includes('Voucher tidak dibuat; pilih'),
    'kasir tidak ditawari konfirmasi router PPPoE');
  ok(f.includes('!confirmWeakVoucherCode') &&
     f.includes('confirmPppoeRouterForRouterId <= 0'),
    'tidak ada loop dialog konfirmasi yang sama');
}

// 3. Web kontrak router terikat routerId
{
  const adm = read('routes/adminPortal.js');
  ok(adm.includes('confirmPppoeRouterForRouterId') &&
     adm.includes('confirmFor === requested'),
    'web server boolean saja tidak cukup, wajib forRouterId sama');
  for (const v of ['views/admin/vouchers.ejs', 'views/admin/vouchers_packages.ejs']) {
    ok(read(v).includes('confirmPppoeRouterForRouterId'),
      v + ' kirim confirmPppoeRouterForRouterId');
  }
}

// 4. Cookie peta: Host kosong, IPv6, clear atribut sama
{
  const c = require('../utils/appMapCookie');
  const lanPeer = { socket: { remoteAddress: '192.168.4.10' }, headers: {} };
  ok(c.isLanHost(lanPeer) === false, 'Host kosong bukan LAN');
  ok(c.isLanHost({ socket: { remoteAddress: '192.168.4.10' },
    headers: { host: '192.168.4.53:3001' } }) === true, 'peer+Host LAN tetap LAN');
  for (const ip of ['fe80::1', 'fe90::1', 'febf:ffff::1', 'fc00::1',
    'fd00::1', 'fdff::1', '::1', '0:0:0:0:0:0:0:1',
    '::ffff:192.168.1.2', '::ffff:c0a8:0102', 'fe80::1%eth0', '[fd00::1]']) {
    ok(c.isPrivateIp(ip) === true, 'IPv6 privat ' + ip);
  }
  for (const ip of ['fec0::1', 'fd::1', 'fe00::1', '2001:db8::1']) {
    ok(c.isPrivateIp(ip) === false, 'IPv6 bukan privat ' + ip);
  }
  const role = read('utils/roleSession.js');
  ok(role.includes('sessionCookieClearOptions(req)') &&
     role.includes('forceSecure: cookieSecureForced()') &&
     !role.includes("clearCookie(SESSION_COOKIE, { path: '/' })"),
    'clear cookie sesi+bantu atribut sama termasuk forceSecure');
}

// 5. agent-summary lastTransactionId terikat saldo
{
  const api = read('routes/customerAPI.js');
  ok(api.includes('lastTransactionId') &&
     api.includes('latestTransactionId') &&
     api.includes('transactionIdsSinceCursor'),
    'agent-summary sertakan cursor saldo audit15');
  ok(api.includes('Number(latest.balance_after) === balance'),
    'lastTransactionId terikat balance_after saldo sekarang');
}

// 6. MainActivity open_route/critical_type
{
  const m = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
  ok(m.includes('getStringExtra("open_route")') &&
     m.includes('getStringExtra("critical_type")'),
    'MainActivity tangani extra CriticalAlert');
  ok(m.includes('criticalType.contains("security")') &&
     m.includes('criticalType.contains("backup")') &&
     m.includes('criticalType.contains("whatsapp")') &&
     m.includes('"notifications" -> AdminHomeFragment()'),
    'critical_type dipetakan route yang sama CriticalAlert');
}

// 7. Lokasi pointAgeMs + heartbeat fixture fungsional
{
  const svc = require('../services/techLocationService')._withDb({});
  const now = 1700000000000;
  const base = { lat: -7.7, lng: 108.6 };
  const derived = svc._normalize({ ...base, pointAgeMs: 60000 }, now);
  ok(derived.recorded_at_ms === now - 60000 && derived.point_age_ms === 60000,
    'pointAgeMs menurunkan recordedAtMs');
  const hb = svc._normalize({ ...base, recordedAtMs: now - 300000,
    pointAgeMs: 300000, heartbeat: true }, now);
  ok(hb.heartbeat === 1, 'heartbeat titik 5 menit diterima');
  assert.throws(() => svc._normalize({ ...base,
    recordedAtMs: now - 11 * 60000, heartbeat: true }, now), /10 menit/);
  n++; console.log('ok - heartbeat titik >10 menit ditolak');
  assert.throws(() => svc._normalize({ ...base,
    recordedAtMs: now, pointAgeMs: 3600000 }, now), /tidak cocok/);
  n++; console.log('ok - pointAgeMs tidak cocok recordedAtMs ditolak');
  assert.throws(() => svc._normalize({ ...base, heartbeat: 'ya' }, now),
    /heartbeat/);
  n++; console.log('ok - heartbeat nilai asing ditolak');
  const geo = read('services/techGeofenceService.js');
  ok(!geo.includes('Math.max(receivedMs, recordedMs)'),
    'geofence kesegaran dari recorded, heartbeat lama tidak menyamar');
}

// 8. Soundbox latestId server + baseline client
{
  const svc = read('services/soundboxService.js');
  ok(svc.includes('getLatestEventId') && svc.includes('COALESCE(MAX(id), 0)'),
    'soundbox server latestId eksplisit per peran');
  ok(read('routes/adminPortal.js').includes('res.json({ success: true, events, latestId })'),
    'poll soundbox kirim latestId');
  const kt = read('android-app/app/src/main/java/net/gobes/billing/service/SoundboxPoller.kt');
  ok(kt.includes('strictCount(data, "latestId")') &&
     kt.includes('afterId > latestId') &&
     kt.includes('session.saveSoundboxLastSeenId(latestId, scopeSnapshot)'),
    'Android cursor > latest baseline ulang diam');
  const web = read('public/js/soundbox.js');
  ok(web.includes('data.latestId') && web.includes('lastSeenId > latestId') &&
     web.includes('lastSeenId = latestId'),
    'web soundbox baseline latestId termasuk event kosong');
}

// 9. Secret gateway trim konsisten
{
  // Tanpa node_modules di paket: stub axios saja, logika verify
  // yang diuji tidak memakai jaringan.
  const Module = require('module');
  const origLoad = Module._load;
  Module._load = function (req, ...rest) {
    if (req === 'axios') return { post: async () => { throw new Error('stub'); },
      get: async () => { throw new Error('stub'); } };
    if (req.endsWith('config/settingsManager')) return { getSettingsWithCache: () => ({}) };
    if (req.endsWith('config/logger')) return { logger: { info() {}, warn() {}, error() {} } };
    return origLoad.call(this, req, ...rest);
  };
  let pay;
  try { pay = require('../services/paymentService'); }
  finally { Module._load = origLoad; }
  ok(pay._gatewaySecret('  kunci  ') === 'kunci', 'gatewaySecret trim');
  const body = '{"reference":"x"}';
  const sig = crypto.createHmac('sha256', 'kunci-bersih').update(body).digest('hex');
  ok(pay.verifyTripayWebhook(body, sig, '  kunci-bersih  ') === true,
    'verify Tripay kunci ber-spasi cocok signature kunci bersih');
  const mid = { order_id: 'o1', status_code: '200', gross_amount: '10000' };
  mid.signature_key = crypto.createHash('sha512')
    .update('o120010000kunci-bersih').digest('hex');
  ok(pay.verifyMidtransWebhook(mid, ' kunci-bersih ') === true,
    'verify Midtrans kunci ber-spasi cocok');
  const duit = { merchantCode: ' MC ', amount: '10000', merchantOrderId: 'inv1' };
  duit.signature = crypto.createHash('md5')
    .update('MC10000inv1kunci-bersih').digest('hex');
  ok(pay.verifyDuitkuWebhook(duit, ' kunci-bersih ') === true,
    'verify Duitku kode+kunci ber-spasi cocok');
  const src = read('services/paymentService.js');
  ok(!/settings\.(tripay_api_key|tripay_private_key|tripay_merchant_code|midtrans_server_key|xendit_api_key|duitku_merchant_code|duitku_api_key)(?!\))/.test(
    src.replace(/gatewaySecret\(settings\.[a-z_]+\)/g, '')),
    'buat transaksi tidak membaca secret mentah tanpa gatewaySecret');
}

// 10. innerHTML dinamis yang diperbaiki
{
  const checks = [
    ['views/admin/backup.ejs', 'input.value = fileName', 'value="${fileName}"'],
    ['views/admin/customers.ejs', 'esc(expStr)', '${expStr}'],
    ['views/admin/onu_provision.ejs', 'escHtml(onu.name)', '${onu.name}'],
    ['views/admin/onu_provision.ejs', 'encArg(JSON.stringify(onu))',
      "encodeURIComponent(JSON.stringify(onu))"],
    ['views/admin/tickets.ejs', 'function photoCard', 'href="${photo}"'],
    ['views/admin/voice_assistant.ejs', 'escHtml(ev.title', '${ev.title'],
    ['views/admin/vouchers_orders.ejs', 'escHtml(r.voucher_code)',
      '${r.voucher_code}'],
    ['views/admin/vouchers_packages.ejs',
      'esc(profile.validity_label || meta.validity)',
      'Durasi ${profile.validity_label'],
    ['views/admin/whatsapp_live_chat.ejs', 'escapeHtml(gobesErrorText(e))',
      '${e.message}'],
    ['views/admin/whatsapp_templates.ejs', 'escHtml(v.name)', '${v.name}'],
    ['views/admin/payroll.ejs', "getElementById('es_emp_name').textContent = slip.employee_name",
      '+ slip.employee_name'],
    ['views/admin/whatsapp.ejs', 'escHtml(gobesErrorText(err))', "innerHTML = '❌ <b>Error:</b> ' + err.message"],
  ];
  for (const [file, good, bad] of checks) {
    const s = read(file);
    ok(s.includes(good) && !s.includes(bad),
      file + ' innerHTML dinamis ter-escape (' + good + ')');
  }
}

// 11. optString tampil Android -> JsonRows.clean
{
  const files = [
    'service/SoundboxPoller.kt', 'service/TechMonitorPoller.kt',
    'service/AdminNotifyPoller.kt', 'service/TechLocationService.kt',
    'service/PaymentNotificationListenerService.kt',
    'ui/admin/CashierAttendanceFragment.kt',
    'ui/collector/CollectorAttendanceFragment.kt',
    'ui/profile/ProfileFragment.kt', 'ui/splash/SplashActivity.kt',
    'ui/server/ServerConfigActivity.kt',
  ];
  for (const rel of files) {
    const s = read('android-app/app/src/main/java/net/gobes/billing/' + rel);
    ok(s.includes('JsonRows.clean('), rel + ' memakai JsonRows.clean');
    ok(!/\.optString\("[a-z_]+",/.test(s),
      rel + ' tidak ada optString field server tersisa');
  }
}

// 12. paid/lunas definisi tersisa
{
  ok(read('views/collector/dashboard.ejs')
    .includes("['paid','lunas'].includes(String(inv.invoice_status||'').trim()"),
    'collector paid/lunas trim');
  const agent = read('views/agent/dashboard.ejs');
  ok(agent.includes("invStatusNorm === 'unpaid'") &&
     agent.includes('STATUS BELUM TERBACA'),
    'agent status asing bukan belum bayar');
  ok(read('views/collector/print_thermal.ejs')
    .includes("String(invoice.status || '').trim()"),
    'print thermal paid/lunas trim');
  ok(read('views/isolated.ejs')
    .includes("['paid','lunas'].includes(String(data.status||'').trim()"),
    'isolated polling terima lunas');
  ok(read('routes/collectorPortal.js')
    .includes("LOWER(TRIM(COALESCE(i.status,''))) IN ('paid','lunas')"),
    'collector SQL paid/lunas trim');
}

// 13. Kurung Kotlin yang diubah seimbang (tanpa build)
{
  const files = [
    'ui/admin/AdminVouchersFragment.kt', 'ui/main/MainActivity.kt',
    'service/SoundboxPoller.kt', 'service/AdminNotifyPoller.kt',
    'service/TechMonitorPoller.kt', 'service/TechLocationService.kt',
  ];
  for (const rel of files) {
    const s = read('android-app/app/src/main/java/net/gobes/billing/' + rel);
    ok(s.split('{').length === s.split('}').length,
      rel + ' kurung kurawal seimbang');
  }
}

console.log('TOTAL ' + n + ' pemeriksaan lulus');
