'use strict';
/**
 * Regresi: screenshot RX/redaman + speed test WAJIB sesudah
 * pemasangan/perbaikan sebelum tiket teknisi bisa selesai.
 * Semua pintu penyelesaian harus menolak tanpa keduanya:
 * APK (completeTicketCore + sync), API lama, portal web teknisi,
 * admin API/web (service guard), dan WhatsApp selesaiket.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

const api = read('routes/customerAPI.js');
ok(api.includes("phase = 'rx') AS rx_photo_count"), 'hitung screenshot RX di daftar tiket');
ok(api.includes("phase = 'speedtest') AS speedtest_photo_count"), 'hitung screenshot speed test di daftar tiket');
ok(api.includes('function validateScreenshotMeta'), 'validator screenshot ada (cap waktu + GPS)');
ok(api.includes("['before', 'after', 'other', 'rx', 'speedtest']"), 'phase rx/speedtest diterima insertTicketPhoto');
ok(api.includes('Screenshot RX/redaman wajib ada sesudah pemasangan/perbaikan'), 'completeTicketCore menolak tanpa screenshot RX');
ok(api.includes('Screenshot speed test wajib ada sesudah pemasangan/perbaikan'), 'completeTicketCore menolak tanpa screenshot speed test');
ok(api.includes("insertTicketPhoto(actor, row, 'rx', rxInput"), 'screenshot RX disimpan saat penyelesaian');
ok(api.includes("insertTicketPhoto(actor, row, 'speedtest', speedInput"), 'screenshot speed test disimpan saat penyelesaian');
ok(api.includes('rx: fileFor(p.rxScreenshotField'), 'offline sync meneruskan berkas RX');
ok(api.includes('speedtest: fileFor(p.speedtestScreenshotField'), 'offline sync meneruskan berkas speed test');
ok(api.includes("{ name: 'rxScreenshot', maxCount: 1 }"), 'endpoint complete menerima multipart rxScreenshot');
ok(api.includes("{ name: 'speedtestScreenshot', maxCount: 1 }"), 'endpoint complete menerima multipart speedtestScreenshot');
ok(api.includes('function ticketEvidenceMissing'), 'helper bukti RX/speedtest ada');
ok((api.match(/ticketEvidenceMissing\(/g) || []).length >= 3, 'jalur lama + admin API ikut memeriksa bukti');

for (const f of ['services/ticketService.js', 'services/techService.js']) {
  const s = read(f);
  ok(s.includes("phase IN ('rx','speedtest')"), `${f} guard memeriksa screenshot RX/speedtest`);
  ok(s.includes('screenshot RX/redaman') && s.includes('screenshot speed test'), `${f} pesan penolakan menyebut keduanya`);
}

const wa = read('services/whatsappBot.mjs');
ok(wa.includes("phase IN ('rx','speedtest')"), 'WhatsApp selesaiket memeriksa screenshot RX/speedtest');
ok(wa.includes('wajib mengirim ${missingEvidence.join'), 'WhatsApp menolak selesai tanpa screenshot');

const web = read('routes/techPortal.js');
ok(web.includes("name: 'rx_screenshot'") && web.includes("name: 'speedtest_screenshot'"), 'portal web menerima dua screenshot');
ok(web.includes("insertEvidence('rx', rxScreenshotFile)"), 'portal web menyimpan screenshot RX');
ok(web.includes("insertEvidence('speedtest', speedtestScreenshotFile)"), 'portal web menyimpan screenshot speed test');
ok(web.includes('Penyelesaian wajib menyertakan'), 'portal web menolak tanpa keduanya');

const view = read('views/tech/dashboard.ejs');
ok(view.includes('name="rx_screenshot"'), 'form web ada input screenshot RX');
ok(view.includes('name="speedtest_screenshot"'), 'form web ada input screenshot speed test');

const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(apk.includes('ActivityResultContracts.GetContent()'), 'APK memilih screenshot dari galeri');
ok(apk.includes('screenshotRow("RX / Redaman"'), 'APK ada baris screenshot RX');
ok(apk.includes('screenshotRow("Speed Test"'), 'APK ada baris screenshot speed test');
ok(apk.includes('missing.add("screenshot RX/redaman")'), 'APK tombol selesai terkunci tanpa RX');
ok(apk.includes('missing.add("screenshot speed test")'), 'APK tombol selesai terkunci tanpa speed test');
ok(apk.includes('"rxScreenshot" to TechPhotoUtil.toJpegBytes(rxShot)'), 'APK mengirim berkas RX');
ok(apk.includes('"speedtestScreenshot" to TechPhotoUtil.toJpegBytes(speedShot)'), 'APK mengirim berkas speed test');
ok(apk.includes('.put("rxScreenshotMeta", screenshotMeta('), 'APK mengirim meta RX (waktu+GPS)');
ok(apk.includes('.put("speedtestScreenshotMeta", screenshotMeta('), 'APK mengirim meta speed test (waktu+GPS)');
ok(apk.includes('SCREENSHOT RX') && apk.includes('SCREENSHOT SPEED TEST'), 'APK membakar cap ke screenshot');

console.log(`\n${n} pemeriksaan lulus.`);
