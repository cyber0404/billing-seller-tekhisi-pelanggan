'use strict';
/* Portal isolir captive: halaman tema, probe redirect, skrip MikroTik aman. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const ejs = require('ejs');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('OK', name); };

const page = read('views/isolated.ejs');
ok('tema Gelap/Redup/Terang satu kunci login', page.includes("gobesnet_portal_theme") && page.includes("dark:'Gelap'") && page.includes("dim:'Redup'") && page.includes("light:'Terang'"));
ok('tanpa CDN agar terbuka saat terisolir', !/https?:\/\/cdn|bootstrap-icons|googleapis/.test(page));
ok('navy premium emas', page.includes('#071426') && page.includes('--gold:#f5b84c'));
ok('total + bayar QRIS + cek status', page.includes('Total tagihan belum lunas') && page.includes('Bayar Sekarang via QRIS') && page.includes('Saya Sudah Bayar, Cek Status'));
ok('created by cyber 004', page.includes('Created by Cyber 004'));
const base = { company: 'Gobes Net', settings: {}, adminPhone: '082316968658', searchQuery: '', clientIp: '', activeGateway: 'qris_static' };
const html = ejs.render(page, { ...base, customer: { id: 1, name: 'Uji', phone: '081234567890', pppoe_username: 'uji', package_name: '10 Mbps' }, hasUnpaidInvoices: true, invoices: [{ id: 9, amount: 150000, period_month: 12, period_year: 2026, publicToken: 'tok' }] }, { filename: path.join(root, 'views/isolated.ejs') });
ok('render tagihan + total', html.includes('Rp 150.000') && html.includes('TERISOLIR') && html.includes('wa.me/6282316968658'));
const htmlSearch = ejs.render(page, { ...base, customer: null, hasUnpaidInvoices: false, invoices: [] }, { filename: path.join(root, 'views/isolated.ejs') });
ok('render cari tagihan', htmlSearch.includes('for="isolatedQuery"'));

const app = read('app-customer.js');
for (const probe of ['/generate_204', '/hotspot-detect.html', '/ncsi.txt', '/connecttest.txt']) ok('probe ' + probe, app.includes(probe));
ok('probe redirect isolated no-store', app.includes("res.redirect(302, '/isolated')") && app.includes("Cache-Control', 'no-store'"));
ok('host portal/LAN tidak diganggu', app.includes('privateHost') && app.includes('portalHost'));

const mt = read('services/mikrotikService.js');
ok('skrip backup dulu', mt.includes('/system backup save name=gobesnet-sebelum-portal-isolir'));
ok('skrip captive HTTP saja', mt.includes('BILLING_ISOLIR_HTTP_CAPTIVE') && mt.includes('HTTPS sengaja TIDAK di-dstnat'));
ok('skrip tanpa dstnat 443', !mt.includes('BILLING_ISOLIR_HTTPS') || mt.includes("oldHttps"));
ok('walled garden portal+gateway', mt.includes('BILLING_ISOLIR_ALLOW_PORTAL') && mt.includes('LIST_ISOLIR_GATEWAY'));
ok('blokir sisa + rollback', mt.includes('BILLING_ISOLIR_BLOCK_REST') && mt.includes('ROLLBACK'));
ok('hook tidak hapus on-up lama', mt.includes('gobesUp') && mt.includes('tanpa menghapus on-up/on-down lama'));
ok('setup API gateway allow', mt.includes('BILLING_API_ISOLIR_GATEWAYS'));

ok('dstnat hanya IP privat, hostname publik tidak di-resolve', mt.includes('resolveIsolirPortalTarget') && mt.includes("DEFAULT_ISOLIR_PORTAL_IP = '192.168.4.53'") && !mt.includes('billingIp = await resolveIpv4(hostname)') && !mt.includes('host = await resolveIpv4(host)'));
const mtSvc = require('../services/mikrotikService');
const resolveTarget = mtSvc._internals.resolveIsolirPortalTarget;
ok('preset LAN Billing 192.168.4.53:3001', JSON.stringify(resolveTarget({}, 'www.gobes.my.id')) === JSON.stringify({ ip: '192.168.4.53', port: 3001, source: 'preset', rejected: 'www.gobes.my.id' }));
ok('IP publik Cloudflare ditolak ke preset', resolveTarget({ isolir_portal_ip: '172.67.198.144' }, 'www.gobes.my.id').ip === '192.168.4.53');
ok('IP privat setting diterima', resolveTarget({ isolir_portal_ip: '10.10.10.5', isolir_portal_port: 3001 }, 'www.gobes.my.id').ip === '10.10.10.5');
ok('172.16 privat diterima, 172.67 publik ditolak', mtSvc._internals.isPrivateIpv4('172.16.0.5') && !mtSvc._internals.isPrivateIpv4('172.67.198.144'));
ok('port invalid kembali 3001', resolveTarget({ isolir_portal_ip: '192.168.4.53', isolir_portal_port: 99999 }, '').port === 3001);

const routersPage = read('views/admin/routers.ejs');
ok('modal header Script Isolir jelas', routersPage.includes('Script Isolir — Setup Firewall'));
ok('modal teks portal LAN preset + HTTPS tidak dstnat', routersPage.includes('preset 192.168.4.53:3001') && routersPage.includes('HTTPS tidak di-dstnat') && !routersPage.includes('httpsNatPort'));
ok('modal meta portal LAN HTTP dstnat', routersPage.includes("'Portal LAN: '") && routersPage.includes('HTTP 80 dstnat → portal LAN'));
ok('deep link Ctrl+K buka modal skrip', routersPage.includes("get('script-isolir') === '1'") && routersPage.includes("switchIsolirTab('script')"));
ok('kepala skrip HTTP dstnat portal LAN + HTTPS tidak', mt.includes('# HTTP 80 dstnat -> ${billingIp}:${portalPort} (portal LAN)') && mt.includes('# HTTPS TIDAK di-dstnat'));
ok('API meta httpsDstnat false tanpa httpsNatPort', mt.includes('httpsDstnat: false') && mt.includes('portalLan:') && !mt.includes('httpsNatPort'));
const ui = read('public/js/gobes-ui.js');
ok('Ctrl+K cari isolir ketemu Script Isolir/Router', ui.includes("label:'Script Isolir — Router MikroTik'") && ui.includes("href:'/admin/routers?script-isolir=1'") && ui.includes("(x.keywords||'')"));

const docs = read('docs/PORTAL-ISOLIR-MIKROTIK.md');
ok('panduan paste rollback konfirmasi', docs.includes('Rollback') && docs.includes('tanpa\n   konfirmasi pemilik') || docs.includes('konfirmasi pemilik'));
const svc = require('../services/gobesnetUpdateService');
ok('tes + panduan file permanen', svc.PERMANENT_FILES.includes('scripts/test-portal-isolir-captive.js') && svc.PERMANENT_FILES.includes('docs/PORTAL-ISOLIR-MIKROTIK.md'));
console.log(`\n${n} pemeriksaan lulus`);
