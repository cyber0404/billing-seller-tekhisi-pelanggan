#!/usr/bin/env bash
# GobesNet branding + file permanen. Update hanya lewat tombol Update GobesNet
# dari GitHub Imam; tidak ada update upstream.
set -u
cd "${GOBESNET_BILLING_DIR:-/root/billing-rtrw}" || exit 0
LOG="logs/gobesnet-branding.log"
count=0
while IFS= read -r -d '' f; do
if grep -Iq -E "ALIJAYA DIGITAL NETWORK|Alijaya Digital Network|ALIJAYA WEBPORTAL|ALIJAYA BILLING SYSTEM|Alijaya Billing System|Alijaya Voice AI|Tim Teknisi ISP Alijaya|ISP Alijaya|portal/aplikasi Alijaya|Alijaya Net|ALIJAYA NET|\|\| 'Alijaya'|'Alijaya_'|github.com/alijayanet/billing-rtrw" "$f"; then
sed -i 's/ALIJAYA DIGITAL NETWORK/GOBES NET/g' "$f"
sed -i 's/Alijaya Digital Network/Gobes Net/g' "$f"
sed -i 's/ALIJAYA WEBPORTAL/GOBES NET WEBPORTAL/g' "$f"
sed -i 's/ALIJAYA BILLING SYSTEM/GobesNet Billing System/g' "$f"
sed -i 's/Alijaya Billing System/GobesNet Billing System/g' "$f"
sed -i 's/Alijaya Voice AI/GobesNet Voice AI/g' "$f"
sed -i 's/Tim Teknisi ISP Alijaya/Tim Teknisi ISP Gobes Net/g' "$f"
sed -i 's/ISP Alijaya/ISP Gobes Net/g' "$f"
sed -i 's#portal/aplikasi Alijaya#portal/aplikasi Gobes Net#g' "$f"
sed -i 's/Alijaya Net/Gobes Net/g' "$f"
sed -i 's/ALIJAYA NET/GOBES NET/g' "$f"
sed -i "s/|| 'Alijaya'/|| 'Gobes Net'/g" "$f"
sed -i "s/'Alijaya_'/'GobesNet_'/g" "$f"
sed -i 's#https://github.com/alijayanet/billing-rtrw#https://github.com/cyber0404/billing-seller-tekhisi-pelanggan#g' "$f"
count=$((count+1))
[ -d logs ] && echo "$(date '+%F %T') diubah: $f" >> "$LOG"
fi
done < <(find views services routes utils -type f ! -name '*.bak*' -print0 2>/dev/null)
[ -d logs ] && echo "$(date '+%F %T') selesai, file diubah: $count" >> "$LOG"
echo "GobesNet branding selesai, file diubah: $count"
# Setting permanen: tahun +2/-3, jatuh tempo tgl 2, isolir jam 12 sesuai TANGGAL ISOLIR, broadcast tgl 28
python3 - <<'PY'
import re,pathlib
def patch(path,fn):
 p=pathlib.Path(path)
 if p.exists():
  s=p.read_text(); t=fn(s)
  if t!=s: p.write_text(t)
def years(s):
 s=re.sub(r"for\(let y=new Date\(\)\.getFullYear\(\)(?:\+1)?; y>=2023; y--\)","for(let y=new Date().getFullYear()+2; y>=new Date().getFullYear()-3; y--)",s)
 return s
for f in ["views/admin/billing.ejs","views/admin/customers.ejs","views/admin/reports.ejs"]: patch(f,years)
patch("views/dashboard.ejs",lambda s:s.replace("Jatuh tempo tgl 20","Jatuh tempo tgl 2"))
def cron(s):
 s=s.replace("scheduleJob('0 12 2 * *', () => runAutoIsolate('postpaid'))","scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'))")
 s=s.replace("today === customerIsolirDay","today >= customerIsolirDay")
 s=s.replace("today === 2 && unpaidCount","today === customerIsolirDay && unpaidCount")
 if "runAutoIsolate" not in s:
  s=s.replace("scheduleJob('0 2 * * *', async () => {","const runAutoIsolate = async (mode) => {",1)
  s=s.replace("const isAutoIsolateEnabled = c.auto_isolate !== 0;","if (mode === 'prepaid' && c.package_billing_type !== 'prepaid') continue;\n        if (mode === 'postpaid' && c.package_billing_type === 'prepaid') continue;\n        const isAutoIsolateEnabled = c.auto_isolate !== 0;",1)
  s=s.replace("scheduleJob('0 9 * * *', async () => {","scheduleJob('0 2 * * *', () => runAutoIsolate('prepaid'));\n  scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'));\n  scheduleJob('0 9 * * *', async () => {",1)
 s=s.replace("    if (new Date().getDate() !== 28) return;\n","")
 if "gobesnet_broadcast_" not in s:
  s=s.replace("scheduleJob('0 9 * * *', async () => {","scheduleJob('0 9 * * *', async () => {\n    const _nowBc=getCurrentDateInTimezone(); if (_nowBc.getDate() < 28) return; const _bcKey='gobesnet_broadcast_'+_nowBc.getFullYear()+'-'+String(_nowBc.getMonth()+1).padStart(2,'0'); if (db.getAppSetting(_bcKey)) return;",1)
 s=s.replace("shouldSend = (remind1 >= 1 && day === remind1);","shouldSend = true;")
 import re as _re
 s=_re.sub(r"SELECT COUNT\(\*\) as cnt FROM invoices WHERE customer_id=\? AND status='unpaid'(?! AND \(period_year)","SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid' AND (period_year<? OR (period_year=? AND period_month<=?))",s)
 s=s.replace(".get(c.id)?.cnt",".get(c.id, now.getFullYear(), now.getFullYear(), now.getMonth()+1)?.cnt")
 if "saveAppSetting(_bcKey" not in s:
  s=s.replace("logger.info(`[CRON] Pengingat tagihan otomatis selesai:","if (sent > 0) db.saveAppSetting(_bcKey, new Date().toISOString()); logger.info(`[CRON] Pengingat tagihan otomatis selesai:",1)
 return s
patch("services/cronService.js",cron)
PY
# Stiker ONU permanen: putih bersih logo GN tengah (idempoten, penanda GOBESNET-STICKER-CLEAN)
python3 - <<'PY'
import pathlib,re
p=pathlib.Path("views/admin/onu_stickers.ejs")
if p.exists():
 s=p.read_text()
 if "GOBESNET-STICKER-CLEAN" not in s and "</head>" in s:
  s=re.sub(r'\s*\.sticker-card::after\{content:"";position:absolute;inset:0;background:url\("/img/logo-gn\.png"\)[^}]*\}\.st-header,\.st-body,\.st-footer\{position:relative;z-index:1\}','\n',s)
  s=s.replace("border: 1.5px solid #0b5fa5;","border: 2px solid #0b5fa5;")
  s=s.replace("border: 0.5px dashed #cbd5e1 !important;","border: 2px solid #0b5fa5 !important;")
  block='''  <style>
    /* GOBESNET-STICKER-CLEAN: putih bersih, logo GN tengah, border biru penuh termasuk cetak */
    .sticker-card{border:2px solid #0b5fa5!important;background:#fff!important;position:relative!important;overflow:hidden!important}
    .sticker-card::after{content:"";position:absolute;inset:0;background:url("/img/logo-gn.png") center/46mm no-repeat;opacity:.34;pointer-events:none;z-index:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .st-header,.st-body,.st-footer{position:relative;z-index:2}
    .st-company{font-size:16px!important;color:#0b5fa5!important}
    .cust-info-box,.st-right{background:rgba(255,255,255,.72)!important}
    .tips-box{background:rgba(255,251,235,.72)!important}
    @media print{.sticker-card{border:2px solid #0b5fa5!important}}
  </style>
'''
  p.write_text(s.replace("</head>",block+"</head>",1))
PY
# Morning Briefing ke WhatsApp admin saja (idempoten)
python3 - <<'PY'
import pathlib
p=pathlib.Path("services/morningBriefingService.js")
if p.exists():
 s=p.read_text()
 if "sendAdminMessage" in s:
  start=s.index("      const { sendAdminMessage }")
  end=s.index("      // Bunyikan Soundbox",start)
  new="""      const admins = getSetting('whatsapp_admin_numbers', []);
      const list = (Array.isArray(admins) ? admins : String(admins || '').split(/[,;\\s]+/)).filter(Boolean);
      const targets = list.length ? list : [getSetting('admin_phone') || getSetting('company_phone')].filter(Boolean);
      const { sendWhatsAppMessage } = require('./whatsappService');
      let sent = 0;
      for (const phone of targets) { try { await sendWhatsAppMessage(phone, msg); sent++; } catch (e) { logger.warn(`[MorningBriefing] Gagal WA: ${e.message}`); } }
      if (sent) logger.info(`[MorningBriefing] Berhasil mengirim briefing ke WhatsApp Admin (${sent}).`);
      else logger.warn('[MorningBriefing] Gagal mengirim briefing ke WhatsApp Admin.');

"""
  p.write_text((s[:start]+new+s[end:]).replace("telah dikirim ke Telegram Anda","telah dikirim ke WhatsApp Anda"))
PY
# Manajemen OLT cepat: stale-while-revalidate (idempoten)
python3 - <<'PY'
import pathlib
p=pathlib.Path("services/oltService.js")
if p.exists():
 s=p.read_text()
 old="""  if (cached && (now - cached.timestamp < cacheDuration)) {
    logger.info(`[oltService] Returning cached stats for OLT ${id} (full: ${full})`);
    return cached.data;
  }
"""
 if old in s:
  new="""  if (cached && (now - cached.timestamp < cacheDuration)) return cached.data;
  if (cached && !pendingPromises.has(cacheKey)) {
    const bg = (async () => { try { const r = await getOltStatsInternal(id, full); if (r && !r.error) statsCache.set(cacheKey, { data: r, timestamp: Date.now() }); } catch (_) {} finally { pendingPromises.delete(cacheKey); } })();
    pendingPromises.set(cacheKey, bg);
    return cached.data;
  }
  if (cached) return cached.data;
"""
  p.write_text(s.replace(old,new))
PY
# Ikon PWA permanen logo Gobes Net (bukan huruf A)
python3 - <<'PY'
import pathlib,json
p=pathlib.Path("public/manifest.webmanifest")
if p.exists():
 d=json.loads(p.read_text()); d["name"]="Portal Pelanggan Gobes Net"; d["short_name"]="Gobes Net"
 d["icons"]=[{"src":"/img/pwa-192.png","sizes":"192x192","type":"image/png","purpose":"any maskable"},{"src":"/img/pwa-512.png","sizes":"512x512","type":"image/png","purpose":"any maskable"}]
 p.write_text(json.dumps(d,indent=2)+"\n")
PY
# Voice AI cepat + sapaan sesuai jam WIB permanen (idempoten)
python3 - <<'PY'
import pathlib
p=pathlib.Path("services/telegramAiService.js")
if p.exists():
 s=p.read_text()
 s=s.replace("const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];","const models = ['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.6-flash'];")
 s=s.replace("getSetting('gemini_model', 'gemini-2.5-flash')","getSetting('gemini_model', 'gemini-3.1-flash-lite')")
 s=s.replace("maxOutputTokens: 1024","maxOutputTokens: 512")
 s=s.replace("timeout: 25000","timeout: 12000")
 import re as _re
 s=_re.sub(r'.*(?:Masjid|Mesjid)KU.*\n','',s)
 s=_re.sub(r'.*masjidDocPath.*\n','',s)
 s=s.replace('mengelola DUA aplikasi sekaligus:\n1. "GobesNet Billing Management System" (Botlokal)\n','mengelola aplikasi "GobesNet Billing Management System" (Botlokal).\n',1)
 if "WAKTU SEKARANG:" not in s:
  s=s.replace("  const knowledge = loadKnowledgeBase();\n","  const knowledge = loadKnowledgeBase();\n  const jamWib = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta', hour: 'numeric', hour12: false }));\n  const sapaan = jamWib < 11 ? 'Selamat pagi' : jamWib < 15 ? 'Selamat siang' : jamWib < 19 ? 'Selamat sore' : 'Selamat malam';\n",1)
  s=s.replace('Botlokal).\n','Botlokal).\n\nWAKTU SEKARANG: ${sapaan} (WIB). Sapaan wajib mengikuti waktu ini, jangan salah pagi/siang/sore/malam.\n',1)
 p.write_text(s)
p=pathlib.Path("views/admin/voice_assistant.ejs")
if p.exists():
 s=p.read_text()
 s=s.replace("  function sendVoiceQuestion(q) {\n    if (!isInCall) {\n      startCall();\n    }\n    handleUserSpoken(q);","  function sendVoiceQuestion(q) {\n    handleUserSpoken(q);")
 p.write_text(s)
PY

# Update Billing v142-v144 + login pelanggan P0/P1 permanen: pulihkan file
# Teknisi Lengkap + absen wajib/WA + monitoring Admin/Teknisi dari GitHub Imam.
# Hanya file kode di daftar ini yang disentuh. Data, settings.json, .env, database,
# dan sesi WhatsApp (auth_info_baileys) TIDAK pernah ditimpa bagian ini.
# Idempoten: file yang sudah sama persis dengan GitHub dilewati tanpa backup
# dan tanpa tulis ulang, jadi menjalankan script berkali-kali aman.
GOBESNET_RAW_BASE="${GOBESNET_GITHUB_RAW_BASE:-https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main}"
GOBESNET_PERMANENT_FILES=(
  "app-customer.js"
  "routes/adminPortal.js"
  "routes/customerAPI.js"
  "routes/customerPortal.js"
  "config/database.js"
  "services/gobesnetUpdateService.js"
  "services/gobesnetUpdateHelper.js"
  "services/techMonitoringService.js"
  "services/adminNotifyService.js"
  "services/techWaNotifyService.js"
  "services/backupService.js"
  "services/cronService.js"
  "services/morningBriefingService.js"
  "services/oltService.js"
  "services/telegramAiService.js"
  "services/telegramBot.js"
  "services/customerService.js"
  "services/whatsappBot.mjs"
  "views/admin/update.ejs"
  "views/admin/customers.ejs"
  "views/admin/voice_assistant.ejs"
  "views/dashboard.ejs"
  "views/register.ejs"
  "views/login.ejs"
  "views/login_otp.ejs"
  "views/privacy.ejs"
  "views/contact.ejs"
  "views/public_check_billing.ejs"
  "views/public_voucher.ejs"
  "gobesnet-branding.sh"
  "update.sh"
  "services/sidebarMenuService.js"
  "locales/id.json"
  "locales/en.json"
  "public/css/admin.css"
  "public/js/gobes-ui.js"
  "views/admin/partials/sidebar.ejs"
  "views/admin/dashboard.ejs"
  "views/admin/billing.ejs"
  "services/billingService.js"
  "public/manifest.webmanifest"
  "public/app-version.json"
  "middleware/errorHandler.js"
  "views/admin/olts.ejs"
  "views/admin/map.ejs"
  "public/sw.js"
  "gobesnet-update.json"
)
# Node bisa terpasang lewat NVM dan belum ada di PATH shell non-interaktif.
if ! command -v node >/dev/null 2>&1 && [ -d "${HOME:-}/.nvm/versions/node" ]; then
  _latest_node="$(ls -1d "${HOME:-}/.nvm/versions/node"/* 2>/dev/null | tail -n 1 || true)"
  [ -n "$_latest_node" ] && [ -d "$_latest_node/bin" ] && export PATH="$_latest_node/bin:$PATH"
fi
_permanent_changed=0
_permanent_failed=0
_permanent_stamp="$(date +%Y%m%d-%H%M%S)"
_permanent_tmp="$(mktemp -d 2>/dev/null || echo "/tmp/gobesnet-permanent-$$")"
mkdir -p "$_permanent_tmp"
for _f in "${GOBESNET_PERMANENT_FILES[@]}"; do
  _tmp="$_permanent_tmp/$(basename "$_f")"
  # Unduh ke file sementara dulu; file live tidak disentuh sebelum lolos cek.
  if ! curl -fsSL --retry 2 --connect-timeout 10 --max-time 60 "$GOBESNET_RAW_BASE/$_f" -o "$_tmp" || [ ! -s "$_tmp" ]; then
    echo "GobesNet permanen GAGAL unduh: $_f (file lama dipertahankan)"
    [ -d logs ] && echo "$(date '+%F %T') permanen gagal unduh: $_f" >> "$LOG"
    _permanent_failed=$((_permanent_failed+1))
    continue
  fi
  if case "$_f" in *.js|*.mjs) true;; *) false;; esac && command -v node >/dev/null 2>&1 && ! node --check "$_tmp" >/dev/null 2>&1; then
    echo "GobesNet permanen GAGAL node --check: $_f (file lama dipertahankan)"
    [ -d logs ] && echo "$(date '+%F %T') permanen gagal node --check: $_f" >> "$LOG"
    _permanent_failed=$((_permanent_failed+1))
    continue
  fi
  # Sudah sama persis: lewati (idempoten, tanpa backup, tanpa tulis ulang).
  if [ -f "$_f" ] && cmp -s "$_tmp" "$_f"; then
    continue
  fi
  mkdir -p "$(dirname "$_f")"
  if [ -f "$_f" ]; then
    mkdir -p "backups/gobesnet-permanent-$_permanent_stamp/$(dirname "$_f")"
    cp -a "$_f" "backups/gobesnet-permanent-$_permanent_stamp/$_f"
  fi
  if install -m 0644 "$_tmp" "$_f.tmp.$$" && mv "$_f.tmp.$$" "$_f"; then
    _permanent_changed=$((_permanent_changed+1))
    [ -d logs ] && echo "$(date '+%F %T') permanen dipulihkan: $_f" >> "$LOG"
  else
    rm -f "$_f.tmp.$$"
    echo "GobesNet permanen GAGAL pasang: $_f (file lama dipertahankan)"
    _permanent_failed=$((_permanent_failed+1))
  fi
done
rm -rf "$_permanent_tmp"
echo "GobesNet permanen selesai, file dipulihkan: $_permanent_changed, gagal: $_permanent_failed"
[ -d logs ] && echo "$(date '+%F %T') permanen v142-v144 + login P0/P1 selesai, dipulihkan: $_permanent_changed, gagal: $_permanent_failed" >> "$LOG"
# Gagal memulihkan harus terlihat jelas oleh pemanggil, bukan diam.
[ "$_permanent_failed" -eq 0 ]
