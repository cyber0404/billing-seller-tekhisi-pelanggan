'use strict';
/* Audit putaran 11 kelompok WEBVIEW/PETA.
 * Fixture: utils/appMapCookie.js dijalankan nyata; kebijakan Kotlin
 * diuji lewat tabel keputusan dengan daftar skema diekstrak dari
 * sumber Kotlin (JUnit WebViewPolicyTest adalah versi JVM-nya,
 * dijalankan saat build berikutnya — putaran ini tanpa build). */
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; console.log('ok -', m); };
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const kt = f => read('android-app/app/src/main/java/net/gobes/billing/' + f);

// ── Fixture cookie peta ─────────────────────────────────────────────
const cookie = require(path.join(root, 'utils/appMapCookie.js'));
const httpsReq = { secure: true, headers: { host: 'www.gobes.my.id' } };
// Peer+Host wajib (putaran 12/14): forwarded hanya dari proxy
// privat, LAN hanya peer privat + Host LAN, Host kosong bukan LAN.
const tunnelReq = { secure: false, socket: { remoteAddress: '127.0.0.1' },
  headers: { host: 'www.gobes.my.id', 'x-forwarded-proto': 'https' } };
const lanReq = { secure: false, socket: { remoteAddress: '192.168.4.10' },
  headers: { host: '192.168.4.53:3001' } };
let h = cookie.appMapCookieHeader('tok.en', httpsReq);
ok(/; Secure/.test(h) && /HttpOnly/.test(h) && /SameSite=Strict/.test(h) &&
   /Path=\/api\/customer\/app\/map/.test(h) && /Max-Age=3600/.test(h),
   'cookie peta HTTPS: Secure+HttpOnly+Strict+path sempit+1jam');
h = cookie.appMapCookieHeader('tok.en', tunnelReq);
ok(/; Secure/.test(h), 'cookie peta lewat tunnel/proxy HTTPS ikut Secure');
h = cookie.appMapCookieHeader('tok.en', lanReq);
ok(!/; Secure/.test(h) && /HttpOnly/.test(h),
   'cookie peta LAN HTTP tanpa Secure (tidak akan terkirim bila dipaksa)');
h = cookie.appMapCookieHeader('tok.en', lanReq, { forceSecure: 'true' });
ok(!/; Secure/.test(h),
   'cookie_secure=true di LAN HTTP: pengecualian LAN jujur tanpa Secure');
h = cookie.appMapCookieHeader('tok.en',
  { secure: false, socket: { remoteAddress: '8.8.8.8' },
    headers: { host: 'www.gobes.my.id' } }, { forceSecure: 'true' });
ok(/; Secure/.test(h), 'cookie_secure=true host publik memaksa Secure');
ok(cookie.isLanHost({ socket: { remoteAddress: '192.168.4.10' },
  headers: {} }) === false, 'Host kosong bukan LAN');
h = cookie.appMapCookieHeader('a b;c', httpsReq);
ok(h.startsWith('gobes_app_map=a%20b%3Bc;'), 'nilai cookie di-encode');
const clear = cookie.auxCookieClearOptions(httpsReq, cookie.APP_MAP_COOKIE_PATH);
ok(clear.secure === true && clear.httpOnly === true && clear.sameSite === 'strict',
   'clearCookie peta atributnya cocok');

// ── Server: token query lama + cookie terbatas ─────────────────────
const api = read('routes/customerAPI.js');
ok(api.includes("if (req.query.token)") &&
   api.includes('Token di URL peta tidak diterima'),
   'token query peta lama ditolak 400');
ok(!/queryToken/.test(api), 'tidak ada tukar token query jadi cookie lagi');
ok(api.includes("generateScopedApiToken({") && api.includes("'app_map'"),
   'cookie peta berisi token terbatas scope app_map');
ok(api.includes("payload.scope !== 'app_map'"),
   'cookie lama berisi token penuh ditolak');
ok(api.includes('payload.scope && payload.scope !== allowScope'),
   'token terbatas ditolak API staf lain');
ok(api.includes('appMapCookie.appMapCookieHeader(scoped, req'),
   'Set-Cookie peta lewat util Secure/Strict');
ok(!api.includes("cookieToken(req, 'gobes_app_print')"),
   'cookie cetak lama tidak diterima lagi');
ok(read('utils/roleSession.js').includes('auxCookieClearOptions(req, aux.path,') &&
   read('utils/roleSession.js').includes('forceSecure: cookieSecureForced()'),
   'logout membersihkan cookie bantu dengan atribut cocok');

// ── Bridge iframe eksternal ────────────────────────────────────────
const main = kt('ui/main/MainActivity.kt');
const map = kt('ui/map/NetworkMapFragment.kt');
const tv = kt('ui/tech/TechTvActivity.kt');
const allKt = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.kt')) allKt.push(p);
  }
})(path.join(root, 'android-app/app/src/main/java'));
ok(allKt.every(p => !/\.addJavascriptInterface\(/.test(fs.readFileSync(p, 'utf8'))),
   'tidak ada addJavascriptInterface di WebView mana pun (bridge iframe mati)');
ok(main.includes('removeJavascriptInterface("AndroidPrinter")') &&
   map.includes('removeJavascriptInterface("AndroidPrinter")'),
   'bridge lama dicabut defensif di WebView utama + peta');
const views = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else views.push(p);
  }
})(path.join(root, 'views'));
ok(views.every(p => !fs.readFileSync(p, 'utf8').includes('AndroidPrinter')),
   'tidak ada halaman server yang memanggil AndroidPrinter (cetak native tetap)');
ok(!read('android-app/app/build.gradle.kts').includes('androidx.webkit'),
   'androidx.webkit tidak ditambah (tidak ada di cache lokal)');

// ── Tabel keputusan kebijakan (skema diekstrak dari Kotlin) ───────
const policy = kt('util/WebViewPolicy.kt');
const schemeBlock = policy.match(/val externalSchemes[^=]*= setOf\(([^)]*)\)/)[1];
const externalSchemes = new Set([...schemeBlock.matchAll(/"([^"]+)"/g)].map(m => m[1]));
ok(externalSchemes.has('whatsapp') && externalSchemes.has('intent') &&
   !externalSchemes.has('javascript') && !externalSchemes.has('file'),
   'daftar skema luar Kotlin terbaca fixture');
const BASE = 'https://www.gobes.my.id';
function sameOrigin(url, base) {
  try {
    const u = new URL(url), b = new URL(base);
    return (u.protocol === 'http:' || u.protocol === 'https:') &&
      !u.username && !u.password && u.origin === b.origin;
  } catch { return false; }
}
function classify(url, isMain, gesture) {
  let u; try { u = new URL(url); } catch { return 'BLOCK'; }
  const scheme = u.protocol.replace(':', '');
  if (scheme === 'about') {
    return (u.pathname === 'blank' || (!isMain && u.pathname === 'srcdoc'))
      ? 'ALLOW' : 'BLOCK';
  }
  if (scheme === 'http' || scheme === 'https') {
    if (u.username || u.password || !u.hostname) return 'BLOCK';
    if (sameOrigin(url, BASE)) return 'ALLOW';
    return isMain ? 'OPEN_EXTERNAL' : 'BLOCK';
  }
  if (externalSchemes.has(scheme)) {
    return isMain && gesture ? 'OPEN_EXTERNAL' : 'BLOCK';
  }
  return 'BLOCK';
}
const table = [
  [`${BASE}/admin`, true, false, 'ALLOW'],
  [`${BASE}/pratinjau`, false, false, 'ALLOW'],
  ['about:srcdoc', false, false, 'ALLOW'],
  ['https://wa.me/628123', true, true, 'OPEN_EXTERNAL'],
  ['https://gateway.example/pay', true, false, 'OPEN_EXTERNAL'],
  ['https://evil.example/frame', false, true, 'BLOCK'],
  ['https://www.gobes.my.id@evil.example/', true, true, 'BLOCK'],
  ['https://www.gobes.my.id.evil.example/', false, false, 'BLOCK'],
  ['tel:+628123', true, true, 'OPEN_EXTERNAL'],
  ['tel:+628123', true, false, 'BLOCK'],
  ['tel:+628123', false, true, 'BLOCK'],
  ['whatsapp://send?phone=628123', false, true, 'BLOCK'],
  ['intent://scan#Intent;scheme=zxing;end', false, true, 'BLOCK'],
  ['javascript:alert(1)', true, true, 'BLOCK'],
  ['file:///etc/passwd', true, true, 'BLOCK'],
  ['data:text/html,hi', false, false, 'BLOCK'],
  ['blob:https://www.gobes.my.id/123', true, true, 'BLOCK'],
];
for (const [url, isMain, gesture, want] of table) {
  ok(classify(url, isMain, gesture) === want,
     `classify ${url} main=${isMain} gesture=${gesture} -> ${want}`);
}
ok(policy.includes('fun shouldBlockIntercept') &&
   policy.includes('"sec-fetch-dest"') && policy.includes('isSubframeDocument'),
   'intercept dokumen subframe (iframe src awal) ada, subresource lewat');
ok(policy.includes('fun downloadAllowed') && policy.includes('fun fileChooserAllowed'),
   'kebijakan unduhan + pemilih berkas ber-origin ada');

// ── Pemasangan MainActivity ────────────────────────────────────────
ok(main.includes('WebViewPolicy.classify(') &&
   main.includes('shouldInterceptRequest') &&
   main.includes('openExternalOnce(uri)'),
   'Main: navigasi + redirect luar dibuka di luar WebView');
ok(main.includes('WebViewPolicy.fileChooserAllowed(currentWebUrl, serverBase())'),
   'Main: pemilih berkas hanya halaman origin server');
const downloads = kt('util/WebViewDownloads.kt');
ok(downloads.includes('WebViewPolicy.downloadAllowed(raw, serverBase, currentPageUrl)'),
   'unduhan hanya origin server dari halaman origin server');
ok(downloads.includes('conn.setRequestProperty("Cookie", it)'),
   'unduhan origin server membawa cookie sesi (ekspor login jalan)');
ok(!/setDownloadListener[\s\S]{0,2000}ACTION_VIEW/.test(main),
   'Main: unduhan gagal tidak bypass ke browser luar');
ok(main.includes('parsed.`package`') && main.includes('browser_fallback_url'),
   'Main: intent:// dibersihkan (tanpa component/extras mentah)');
ok(main.includes('setAcceptThirdPartyCookies(webView, false)') &&
   main.includes('setSupportMultipleWindows(false)'),
   'Main: cookie pihak ketiga + jendela ganda mati');

// ── Pemasangan peta ────────────────────────────────────────────────
ok(map.includes('WebViewPolicy.classify(') && map.includes('shouldInterceptRequest'),
   'Peta: navigasi eksternal keluar, subframe diblokir + intercept');
ok(map.includes('WebViewPolicy.fileChooserAllowed(currentMapUrl, getBaseUrl())'),
   'Peta: pemilih berkas hanya halaman peta origin server');
ok(map.includes('WebViewDownloads.handle('),
   'Peta: unduhan lewat kebijakan origin WebViewDownloads');
ok(map.includes('setAcceptThirdPartyCookies(wv, false)'),
   'Peta: cookie pihak ketiga mati');
ok(map.includes('mapOf("Authorization" to "Bearer " + loadToken)') &&
   !map.includes('?token=') && !map.includes('&token='),
   'Peta APK: token header, bukan query');
ok(map.includes('uri.scheme.equals("intent", true)'),
   'Peta: intent:// tidak diteruskan mentah');

// ── Sapu kelas sama: TV NOC ────────────────────────────────────────
ok(tv.includes('WebViewPolicy.classify(') &&
   tv.includes('setAcceptThirdPartyCookies(wv, false)') &&
   !tv.includes('url.startsWith(base)'),
   'TV NOC: origin persis, cookie pihak ketiga mati');

console.log('SEMUA LULUS:', n, 'pemeriksaan audit putaran 11 webview/peta');
