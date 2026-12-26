const fs=require('fs'),assert=require('assert');
const read=p=>fs.readFileSync(p,'utf8');
// buka isolir due only
assert(read('services/customerService.js').includes('due_unpaid_count'));
assert(read('services/billingService.js').includes("period_month <= CAST(strftime('%m'"));
assert(!read('routes/adminPortal.js').includes('freshCustomer.unpaid_count === 0'));
// notif dobel soundbox dedupe key sama direct
assert(read('services/soundboxService.js').includes('dedupe_key'));
assert(read('services/adminNotifyService.js').includes('r.dedupe_key'));
assert(read('services/billingService.js').includes('dedupeKey: m34().invoicePaidDedupeKey'));
// WA gabungan + isolir retry
assert(read('app-customer.js').includes('juga melunasi'));
assert(read('services/customerService.js').includes('releaseBroadcastClaim(db, isolirClaim.key)'));
// kasir target, bulk atomic, omzet date, PDF, OTP shared
assert(read('views/admin/dashboard.ejs').includes("!_isCashierOnly && typeof billing !== 'undefined' && billing) { const _pct"));
assert(read('routes/adminPortal.js').includes('withDeferredPaidEffects(() => db.transaction'));
assert(read('routes/customerAPI.js').includes('Tanggal tidak sah untuk bulan tersebut'));
const pdf=read('services/pdfInvoiceService.js'); assert(pdf.includes('Masa layanan:')&&pdf.includes('Number(invoice.period_year)'));
assert(read('routes/customerPortal.js').includes('/login-otp/choose'));
assert(read('views/login_otp.ejs').includes('choices.forEach'));
console.log('anomali-bayar-ac ok');
