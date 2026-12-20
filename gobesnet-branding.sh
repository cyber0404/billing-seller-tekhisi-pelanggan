#!/usr/bin/env bash
# GobesNet branding + file permanen. Sumber hanya GitHub Imam
# (cyber0404/billing-seller-tekhisi-pelanggan), daftar file dibaca dari
# gobesnet-update.json, bukan daftar manual. Tidak ada update upstream.
#
# Urutan: kunci -> unduh manifest (cache-bust) -> unduh + verifikasi
# hash/ukuran/syntax semua file -> backup + pasang -> branding + patch
# permanen (dibackup + diverifikasi) -> chmod +x -> pasang script ini +
# manifest paling akhir -> pangkas backup lama (simpan 5).
#
# Folder aplikasi: bawaan folder script ini berada. Timpa dengan
# GOBESNET_BILLING_DIR=/path/ke/billing bila perlu. Folder salah = gagal
# dengan exit bukan nol, tidak diam-diam sukses.
set -u

_script="${BASH_SOURCE[0]:-$0}"
if command -v readlink >/dev/null 2>&1; then
  _resolved="$(readlink -f "$_script" 2>/dev/null || echo "$_script")"
  [ -n "$_resolved" ] && _script="$_resolved"
fi
SCRIPT_DIR="$(cd "$(dirname "$_script")" 2>/dev/null && pwd -P)"
TARGET_DIR="${GOBESNET_BILLING_DIR:-$SCRIPT_DIR}"

if [ -z "${TARGET_DIR:-}" ] || [ ! -d "$TARGET_DIR" ] || \
   [ ! -f "$TARGET_DIR/app-customer.js" ] || [ ! -f "$TARGET_DIR/package.json" ]; then
  echo "GobesNet branding GAGAL: folder aplikasi tidak valid: ${TARGET_DIR:-<kosong>}" >&2
  echo "Jalankan script dari folder aplikasi, atau set GOBESNET_BILLING_DIR ke folder yang berisi app-customer.js + package.json." >&2
  exit 2
fi
cd "$TARGET_DIR" || { echo "GobesNet branding GAGAL: tidak bisa masuk $TARGET_DIR" >&2; exit 2; }

for _cmd in curl python3; do
  if ! command -v "$_cmd" >/dev/null 2>&1; then
    echo "GobesNet branding GAGAL: perintah $_cmd tidak ditemukan" >&2
    exit 2
  fi
done
# Node bisa terpasang lewat NVM dan belum ada di PATH shell non-interaktif.
if ! command -v node >/dev/null 2>&1 && [ -d "${HOME:-}/.nvm/versions/node" ]; then
  _latest_node="$(ls -1d "${HOME:-}/.nvm/versions/node"/* 2>/dev/null | tail -n 1 || true)"
  [ -n "$_latest_node" ] && [ -d "$_latest_node/bin" ] && export PATH="$_latest_node/bin:$PATH"
fi
if ! command -v node >/dev/null 2>&1; then
  echo "GobesNet branding GAGAL: node tidak ditemukan (perlu untuk cek syntax JS)" >&2
  exit 2
fi

mkdir -p logs backups || { echo "GobesNet branding GAGAL: tidak bisa membuat logs/backups" >&2; exit 2; }
LOG="logs/gobesnet-branding.log"
STAMP="$(date +%Y%m%d-%H%M%S)-$$"
BACKUP_DIR="backups/gobesnet-permanent-$STAMP"
PATCH_BACKUP_DIR="backups/gobesnet-branding-$STAMP"
RAW_BASE="${GOBESNET_GITHUB_RAW_BASE:-https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main}"
RAW_BASE="${RAW_BASE%/}"
TMP_DIR="$(mktemp -d 2>/dev/null || echo "/tmp/gobesnet-branding-$$")"
mkdir -p "$TMP_DIR/files" || { echo "GobesNet branding GAGAL: folder sementara" >&2; exit 2; }

# Kunci yang sama dengan updater/helper: branding dan update tidak boleh
# berjalan bersamaan. Kunci basi (>15 menit, pemilik mati) dibersihkan.
LOCK_DIR="backups/.gobesnet-update.lockdir"
_lock_owned=0
_acquire_lock() {
  local attempt age now mtime
  for attempt in 1 2; do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '{"pid":%s,"owner":"branding","at":"%s"}\n' "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$LOCK_DIR/info.json"
      _lock_owned=1
      return 0
    fi
    now="$(date +%s)"
    mtime="$(stat -c %Y "$LOCK_DIR" 2>/dev/null || echo 0)"
    age=$((now - mtime))
    if [ "$age" -lt 900 ]; then
      echo "GobesNet branding GAGAL: update/branding lain sedang berjalan (kunci $LOCK_DIR), tunggu selesai" >&2
      return 1
    fi
    rm -rf "$LOCK_DIR"
  done
  echo "GobesNet branding GAGAL: tidak bisa mengambil kunci $LOCK_DIR" >&2
  return 1
}
_cleanup() {
  rm -rf "$TMP_DIR"
  if [ "$_lock_owned" -eq 1 ]; then rm -rf "$LOCK_DIR"; fi
}
trap _cleanup EXIT
_acquire_lock || exit 3

_failed=0
_changed=0
_log() { echo "$(date '+%F %T') $*" >> "$LOG" 2>/dev/null || true; }
_fail() { echo "GobesNet permanen GAGAL: $*" >&2; _log "GAGAL: $*"; _failed=$((_failed+1)); }
_cache_bust() { date +%s%N 2>/dev/null || date +%s; }

# 1) Unduh manifest (cache-bust agar tidak kena salinan CDN lama).
if ! curl -fsSL --retry 2 --connect-timeout 10 --max-time 60 \
     "$RAW_BASE/gobesnet-update.json?gobesnet=$(_cache_bust)" \
     -o "$TMP_DIR/gobesnet-update.json" || [ ! -s "$TMP_DIR/gobesnet-update.json" ]; then
  echo "GobesNet branding GAGAL: manifest tidak bisa diunduh dari $RAW_BASE" >&2
  exit 1
fi

# 2) Validasi manifest + buat daftar unduh (path ter-encode untuk URL).
#    package.json beda metadata/rentang versi boleh; dependensi runtime
#    baru yang belum ada di server = berhenti jelas, jangan pasang sebagian.
if ! python3 - "$TMP_DIR/gobesnet-update.json" "$TMP_DIR/files.tsv" <<'PY'
import hashlib, json, pathlib, re, sys
from urllib.parse import quote
manifest_path, out_path = sys.argv[1], sys.argv[2]
try:
    manifest = json.loads(pathlib.Path(manifest_path).read_text())
except Exception as e:
    print(f"manifest bukan JSON valid: {e}", file=sys.stderr); sys.exit(1)
files = manifest.get("files")
if not isinstance(files, list) or not files:
    print("manifest kosong", file=sys.stderr); sys.exit(1)
DENIED = ("settings.json","package.json","package-lock.json","database/","data/",
  "auth_info_baileys/","backups/","logs/","public/uploads/","public/downloads/",
  "node_modules/",".git/","android-app/","android-tv-noc/")
DENIED_EXT = re.compile(r"\.(apk|aab|db|sqlite3?|log|keystore|jks|pem|key|p12|pfx)$", re.I)
SAFE_DIRS = ("routes/","services/","views/","config/","middleware/","utils/",
  "locales/","scripts/","docs/","public/css/","public/js/","public/img/")
SAFE_EXT = re.compile(r"\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|png|jpe?g|webp|ico|html?)$", re.I)
SAFE_ROOT = {".env.example",".gitattributes",".gitignore","LICENSE","NOTICE","README.md",
  "app-customer.js","env-example.txt","gobesnet-branding.sh","gobesnet-update.json",
  "settings.example.json","update.sh","version.txt"}
def safe(p):
    if not p or len(p) > 240 or p.startswith("/") or "\\" in p: return False
    if any(ord(c) < 32 for c in p): return False
    parts = p.split("/")
    if any(part in ("", ".", "..") for part in parts): return False
    if DENIED_EXT.search(p): return False
    if p == ".env" or p.endswith("/.env"): return False
    if p.startswith(".env.") and p != ".env.example": return False
    if any(p == d or p.startswith(d) for d in DENIED): return False
    if p in SAFE_ROOT: return True
    if not SAFE_EXT.search(p): return False
    if any(p.startswith(d) for d in SAFE_DIRS): return True
    if len(parts) == 2 and parts[0] == "public": return True
    return len(parts) == 1
seen = set(); rows = []
for entry in files:
    p = str((entry or {}).get("path") or "")
    if not safe(p):
        print(f"file manifest tidak diizinkan: {p}", file=sys.stderr); sys.exit(1)
    if p in seen:
        print(f"file dobel di manifest: {p}", file=sys.stderr); sys.exit(1)
    seen.add(p)
    if p == "gobesnet-update.json":
        rows.append((p, "", "0")); continue
    sha = str(entry.get("sha256") or ""); size = entry.get("size")
    if not re.fullmatch(r"[a-f0-9]{64}", sha):
        print(f"sha256 tidak valid: {p}", file=sys.stderr); sys.exit(1)
    if not isinstance(size, int) or size <= 0 or size > 8 * 1024 * 1024:
        print(f"ukuran tidak valid: {p}", file=sys.stderr); sys.exit(1)
    rows.append((p, sha, str(size)))
pkg = manifest.get("packageJson")
compat = manifest.get("packageCompatibility") or {}
if pkg or compat:
    local = pathlib.Path("package.json")
    if local.is_symlink() or not local.exists():
        print("package.json server tidak ditemukan/symlink", file=sys.stderr); sys.exit(1)
    raw = local.read_bytes()
    data = raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    accepted = set(compat.get("acceptedPackageJsonSha256") or [])
    if pkg and pkg.get("sha256"):
        accepted.add(pkg["sha256"])
    if hashlib.sha256(data).hexdigest() not in accepted:
        # Beda dari semua baseline dikenal: bandingkan semantik daftar
        # dependensi runtime manifest dengan package.json server.
        try:
            local_pkg = json.loads(data.decode("utf-8"))
        except Exception as e:
            print(f"package.json server bukan JSON valid: {e}", file=sys.stderr); sys.exit(1)
        local_deps = set((local_pkg.get("dependencies") or {}).keys())
        required = set(compat.get("dependencyNames") or [])
        missing = sorted(required - local_deps)
        if missing:
            print("package.json di GitHub menambah dependensi baru (" +
                  ", ".join(missing) + ") yang belum ada di server. "
                  "Branding berhenti: salin package.json + package-lock.json baru, "
                  "npm install --omit=dev, pm2 restart billing-rtrw, lalu jalankan lagi.",
                  file=sys.stderr); sys.exit(1)
        if not required:
            print("package.json server beda dan manifest tanpa data kompatibilitas. "
                  "Branding berhenti demi keamanan.", file=sys.stderr); sys.exit(1)
# Script ini + manifest dipasang paling akhir.
order = {"gobesnet-branding.sh": 1, "gobesnet-update.json": 2}
rows.sort(key=lambda r: order.get(r[0], 0))
TEXT = re.compile(r"\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|html?)$", re.I)
def local_matches(p, sha):
    local = pathlib.Path(p)
    if local.is_symlink() or not local.is_file():
        return False
    data = local.read_bytes()
    if TEXT.search(p) or p in (".env.example", ".gitattributes", ".gitignore", "LICENSE", "NOTICE"):
        data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    return hashlib.sha256(data).hexdigest() == sha
with open(out_path, "w") as fh:
    for p, sha, size in rows:
        # File lokal yang sudah sama persis dengan manifest tidak perlu
        # diunduh lagi; yang berubah tetap diunduh + diverifikasi penuh.
        need = "1" if p == "gobesnet-update.json" or not local_matches(p, sha) else "0"
        fh.write("\t".join([p, sha, size, quote(p, safe="/"), need]) + "\n")
print(f"manifest versi {manifest.get('version','-')}, {len(rows)} file")
PY
then
  echo "GobesNet branding GAGAL: manifest tidak valid (lihat pesan di atas)" >&2
  exit 1
fi

# Cek symlink di komponen path tujuan.
_no_symlink() {
  python3 - "$1" <<'PY'
import os, sys
cur = "."
for part in sys.argv[1].split("/"):
    cur = os.path.join(cur, part)
    if os.path.islink(cur):
        sys.exit(1)
    if not os.path.lexists(cur):
        break
PY
}

# 3) Unduh + verifikasi SEMUA file dulu. File live belum disentuh.
while IFS="$(printf '\t')" read -r _f _sha _size _enc _need; do
  [ -n "$_f" ] || continue
  [ "$_need" = "0" ] && continue
  _tmp="$TMP_DIR/files/$_f"
  mkdir -p "$(dirname "$_tmp")" || { _fail "folder sementara $_f"; continue; }
  if [ "$_f" = "gobesnet-update.json" ]; then
    cp "$TMP_DIR/gobesnet-update.json" "$_tmp" || _fail "salin manifest"
    continue
  fi
  if ! curl -fsSL --retry 2 --connect-timeout 10 --max-time 60 \
       "$RAW_BASE/$_enc?gobesnet=$(_cache_bust)" -o "$_tmp" || [ ! -s "$_tmp" ]; then
    _fail "unduh $_f (file lama dipertahankan)"
    continue
  fi
  # Normalisasi CRLF file teks (termasuk .sh) lalu verifikasi hash+ukuran.
  if ! python3 - "$_tmp" "$_f" "$_sha" "$_size" <<'PY'
import hashlib, json, pathlib, re, sys
tmp, rel, sha, size = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
data = pathlib.Path(tmp).read_bytes()
if re.search(r"\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|html?)$", rel, re.I) \
   or rel in (".env.example", ".gitattributes", ".gitignore", "LICENSE", "NOTICE"):
    data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    pathlib.Path(tmp).write_bytes(data)
if len(data) != size or hashlib.sha256(data).hexdigest() != sha:
    print(f"hash/ukuran tidak cocok: {rel} unduhan {len(data)} byte, manifest {size} byte",
          file=sys.stderr); sys.exit(1)
if rel.endswith((".json", ".webmanifest")):
    try: json.loads(data.decode("utf-8"))
    except Exception as e:
        print(f"JSON rusak: {rel}: {e}", file=sys.stderr); sys.exit(1)
PY
  then
    _fail "verifikasi hash/ukuran $_f (file lama dipertahankan)"
    continue
  fi
  case "$_f" in
    *.js|*.mjs|*.cjs)
      node --check "$_tmp" >/dev/null 2>&1 || _fail "node --check $_f (file lama dipertahankan)" ;;
    *.sh)
      bash -n "$_tmp" >/dev/null 2>&1 || _fail "bash -n $_f (file lama dipertahankan)" ;;
    *.ejs)
      if [ -d node_modules/ejs ]; then
        NODE_PATH="$PWD/node_modules" node -e \
          'require("ejs").compile(require("fs").readFileSync(process.argv[1],"utf8"),{filename:process.argv[1]})' \
          "$_tmp" >/dev/null 2>&1 || _fail "template EJS rusak $_f (file lama dipertahankan)"
      fi ;;
  esac
done < "$TMP_DIR/files.tsv"

if [ "$_failed" -ne 0 ]; then
  echo "GobesNet branding berhenti: $_failed file gagal unduh/verifikasi, tidak ada file live yang diubah" >&2
  _log "berhenti sebelum pasang, gagal: $_failed"
  exit 1
fi

# Symlink tujuan dicek semua sebelum ada file yang dipasang.
while IFS="$(printf '\t')" read -r _f _sha _size _enc _need; do
  [ -n "$_f" ] || continue
  [ "$_need" = "0" ] && continue
  _no_symlink "$_f" || _fail "path symlink $_f"
done < "$TMP_DIR/files.tsv"
if [ "$_failed" -ne 0 ]; then
  echo "GobesNet branding berhenti: path symlink ditolak, tidak ada file live yang diubah" >&2
  exit 1
fi

# 4) Backup (terverifikasi) + pasang atomik. Manifest + script ini terakhir
#    (urutan daftar sudah begitu), sesudah patch di langkah 5 untuk manifest.
_install_one() {
  _f="$1"
  _tmp="$TMP_DIR/files/$_f"
  if ! _no_symlink "$_f"; then _fail "path symlink $_f"; return; fi
  if [ -f "$_f" ] && cmp -s "$_tmp" "$_f"; then
    case "$_f" in *.sh) chmod 755 "$_f" || _fail "chmod +x $_f" ;; esac
    return
  fi
  mkdir -p "$(dirname "$_f")" || { _fail "buat folder $_f"; return; }
  if [ -e "$_f" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$_f")" || { _fail "buat folder backup $_f"; return; }
    if ! cp -a "$_f" "$BACKUP_DIR/$_f" || ! cmp -s "$_f" "$BACKUP_DIR/$_f"; then
      _fail "backup $_f (file lama dipertahankan)"
      return
    fi
  fi
  _mode=644
  case "$_f" in *.sh) _mode=755 ;; esac
  if install -m "$_mode" "$_tmp" "$_f.tmp.$$" && mv "$_f.tmp.$$" "$_f"; then
    _changed=$((_changed+1))
    _log "permanen dipulihkan: $_f"
  else
    rm -f "$_f.tmp.$$"
    _fail "pasang $_f (file lama dipertahankan)"
  fi
}
while IFS="$(printf '\t')" read -r _f _sha _size _enc _need; do
  [ -n "$_f" ] || continue
  [ "$_f" = "gobesnet-update.json" ] && continue
  [ "$_f" = "gobesnet-branding.sh" ] && continue
  if [ "$_need" = "0" ]; then
    case "$_f" in *.sh) chmod 755 "$_f" || _fail "chmod +x $_f" ;; esac
    continue
  fi
  _install_one "$_f"
done < "$TMP_DIR/files.tsv"

# 5) Branding + patch permanen SESUDAH restore, agar tidak tertimpa.
#    Setiap perubahan dibackup dulu dan hasil akhir diverifikasi;
#    patch yang gagal membuat script exit bukan nol.
export GOBESNET_PATCH_BACKUP_DIR="$PATCH_BACKUP_DIR"
export GOBESNET_FILES_TSV="$TMP_DIR/files.tsv"
if ! python3 - <<'PY'
import os, pathlib, re, shutil, sys
backup_root = pathlib.Path(os.environ["GOBESNET_PATCH_BACKUP_DIR"])
errors = []
def backup(rel, before):
    dest = backup_root / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(before)
    if dest.read_bytes() != before:
        raise IOError(f"backup patch gagal terverifikasi: {rel}")
def patch(rel, fn, verify=None):
    p = pathlib.Path(rel)
    if not p.exists():
        return
    if p.is_symlink():
        errors.append(f"patch menolak symlink: {rel}"); return
    before = p.read_bytes()
    try:
        after = fn(before.decode("utf-8"))
    except Exception as e:
        errors.append(f"patch gagal {rel}: {e}"); return
    if verify is not None:
        problem = verify(after)
        if problem:
            errors.append(f"patch tidak terverifikasi {rel}: {problem}"); return
    if after.encode("utf-8") != before:
        try:
            backup(rel, before)
            tmp = p.with_name(p.name + ".tmp-patch")
            tmp.write_text(after)
            tmp.replace(p)
        except Exception as e:
            errors.append(f"tulis patch gagal {rel}: {e}")

# 5a. Nama upstream -> Gobes Net di file manifest (kecuali lisensi/script ini/tes).
REPLACEMENTS = [
    ("ALIJAYA DIGITAL NETWORK", "GOBES NET"),
    ("Alijaya Digital Network", "Gobes Net"),
    ("ALIJAYA WEBPORTAL", "GOBES NET WEBPORTAL"),
    ("ALIJAYA BILLING SYSTEM", "GobesNet Billing System"),
    ("Alijaya Billing System", "GobesNet Billing System"),
    ("Alijaya Voice AI", "GobesNet Voice AI"),
    ("Tim Teknisi ISP Alijaya", "Tim Teknisi ISP Gobes Net"),
    ("ISP Alijaya", "ISP Gobes Net"),
    ("portal/aplikasi Alijaya", "portal/aplikasi Gobes Net"),
    ("Alijaya Net", "Gobes Net"),
    ("ALIJAYA NET", "GOBES NET"),
    ("|| 'Alijaya'", "|| 'Gobes Net'"),
    ("'Alijaya_'", "'GobesNet_'"),
    ("https://github.com/alijayanet/billing-rtrw",
     "https://github.com/cyber0404/billing-seller-tekhisi-pelanggan"),
]
TEXT = re.compile(r"\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|html?)$", re.I)
SKIP = {"LICENSE", "NOTICE", "gobesnet-branding.sh", "gobesnet-update.json"}
rows = [line.split("\t")[0] for line in
        pathlib.Path(os.environ["GOBESNET_FILES_TSV"]).read_text().splitlines() if line]
for rel in rows:
    if rel in SKIP or rel.startswith("scripts/test-") or not TEXT.search(rel):
        continue
    def brand(s, rel=rel):
        for old, new in REPLACEMENTS:
            s = s.replace(old, new)
        return s
    def brand_ok(s, rel=rel):
        for old, _ in REPLACEMENTS:
            if old in s:
                return f"masih ada '{old}'"
        return None
    patch(rel, brand, brand_ok)

# 5b. Tahun +2/-3, jatuh tempo tgl 2.
def years(s):
    return re.sub(r"for\(let y=new Date\(\)\.getFullYear\(\)(?:\+1)?; y>=2023; y--\)",
                  "for(let y=new Date().getFullYear()+2; y>=new Date().getFullYear()-3; y--)", s)
def years_ok(s):
    if "y>=2023" in s:
        return "rentang tahun lama masih ada"
    return None
for rel in ("views/admin/billing.ejs", "views/admin/customers.ejs", "views/admin/reports.ejs"):
    patch(rel, years, years_ok)
patch("views/dashboard.ejs",
      lambda s: s.replace("Jatuh tempo tgl 20", "Jatuh tempo tgl 2"),
      lambda s: "jatuh tempo tgl 20 masih ada" if "Jatuh tempo tgl 20" in s else None)

# 5c. Isolir jam 12 sesuai tanggal isolir, broadcast tgl 28 sekali sebulan.
def cron(s):
    s = s.replace("scheduleJob('0 12 2 * *', () => runAutoIsolate('postpaid'))",
                  "scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'))")
    s = s.replace("today === customerIsolirDay", "today >= customerIsolirDay")
    s = s.replace("today === 2 && unpaidCount", "today === customerIsolirDay && unpaidCount")
    if "runAutoIsolate" not in s:
        s = s.replace("scheduleJob('0 2 * * *', async () => {",
                      "const runAutoIsolate = async (mode) => {", 1)
        s = s.replace("const isAutoIsolateEnabled = c.auto_isolate !== 0;",
                      "if (mode === 'prepaid' && c.package_billing_type !== 'prepaid') continue;\n"
                      "        if (mode === 'postpaid' && c.package_billing_type === 'prepaid') continue;\n"
                      "        const isAutoIsolateEnabled = c.auto_isolate !== 0;", 1)
        s = s.replace("scheduleJob('0 9 * * *', async () => {",
                      "scheduleJob('0 2 * * *', () => runAutoIsolate('prepaid'));\n"
                      "  scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'));\n"
                      "  scheduleJob('0 9 * * *', async () => {", 1)
    s = s.replace("    if (new Date().getDate() !== 28) return;\n", "")
    if "gobesnet_broadcast_" not in s:
        s = s.replace("scheduleJob('0 9 * * *', async () => {",
                      "scheduleJob('0 9 * * *', async () => {\n"
                      "    const _nowBc=getCurrentDateInTimezone(); if (_nowBc.getDate() < 28) return; "
                      "const _bcKey='gobesnet_broadcast_'+_nowBc.getFullYear()+'-'+String(_nowBc.getMonth()+1).padStart(2,'0'); "
                      "if (db.getAppSetting(_bcKey)) return;", 1)
    s = s.replace("shouldSend = (remind1 >= 1 && day === remind1);", "shouldSend = true;")
    s = re.sub(r"SELECT COUNT\(\*\) as cnt FROM invoices WHERE customer_id=\? AND status='unpaid'(?! AND \(period_year)",
               "SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid' "
               "AND (period_year<? OR (period_year=? AND period_month<=?))", s)
    s = s.replace(".get(c.id)?.cnt",
                  ".get(c.id, now.getFullYear(), now.getFullYear(), now.getMonth()+1)?.cnt")
    if "saveAppSetting(_bcKey" not in s:
        s = s.replace("logger.info(`[CRON] Pengingat tagihan otomatis selesai:",
                      "if (sent > 0) db.saveAppSetting(_bcKey, new Date().toISOString()); "
                      "logger.info(`[CRON] Pengingat tagihan otomatis selesai:", 1)
    return s
def cron_ok(s):
    if "runAutoIsolate" not in s:
        return "runAutoIsolate tidak ada"
    if "scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'))" not in s:
        return "jadwal isolir jam 12 harian tidak ada"
    if "gobesnet_broadcast_" not in s:
        return "pengaman broadcast tgl 28 tidak ada"
    return None
patch("services/cronService.js", cron, cron_ok)

# 5d. Stiker ONU putih bersih logo GN tengah (idempoten).
def sticker(s):
    if "GOBESNET-STICKER-CLEAN" in s or "</head>" not in s:
        return s
    s = re.sub(r'\s*\.sticker-card::after\{content:"";position:absolute;inset:0;'
               r'background:url\("/img/logo-gn\.png"\)[^}]*\}\.st-header,\.st-body,\.st-footer\{position:relative;z-index:1\}', "\n", s)
    s = s.replace("border: 1.5px solid #0b5fa5;", "border: 2px solid #0b5fa5;")
    s = s.replace("border: 0.5px dashed #cbd5e1 !important;",
                  "border: 2px solid #0b5fa5 !important;")
    block = """  <style>
    /* GOBESNET-STICKER-CLEAN: putih bersih, logo GN tengah, border biru penuh termasuk cetak */
    .sticker-card{border:2px solid #0b5fa5!important;background:#fff!important;position:relative!important;overflow:hidden!important}
    .sticker-card::after{content:"";position:absolute;inset:0;background:url("/img/logo-gn.png") center/46mm no-repeat;opacity:.34;pointer-events:none;z-index:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .st-header,.st-body,.st-footer{position:relative;z-index:2}
    .st-company{font-size:16px!important;color:#0b5fa5!important}
    .cust-info-box,.st-right{background:rgba(255,255,255,.72)!important}
    .tips-box{background:rgba(255,251,235,.72)!important}
    @media print{.sticker-card{border:2px solid #0b5fa5!important}}
  </style>
"""
    return s.replace("</head>", block + "</head>", 1)
patch("views/admin/onu_stickers.ejs", sticker,
      lambda s: None if "GOBESNET-STICKER-CLEAN" in s else "penanda stiker tidak ada")

# 5e. Morning Briefing ke WhatsApp admin saja (idempoten).
def briefing(s):
    if "sendAdminMessage" not in s:
        return s
    start = s.index("      const { sendAdminMessage }")
    end = s.index("      // Bunyikan Soundbox", start)
    new = """      const admins = getSetting('whatsapp_admin_numbers', []);
      const list = (Array.isArray(admins) ? admins : String(admins || '').split(/[,;\\s]+/)).filter(Boolean);
      const targets = list.length ? list : [getSetting('admin_phone') || getSetting('company_phone')].filter(Boolean);
      const { sendWhatsAppMessage } = require('./whatsappService');
      let sent = 0;
      for (const phone of targets) { try { await sendWhatsAppMessage(phone, msg); sent++; } catch (e) { logger.warn(`[MorningBriefing] Gagal WA: ${e.message}`); } }
      if (sent) logger.info(`[MorningBriefing] Berhasil mengirim briefing ke WhatsApp Admin (${sent}).`);
      else logger.warn('[MorningBriefing] Gagal mengirim briefing ke WhatsApp Admin.');

"""
    return (s[:start] + new + s[end:]).replace(
        "telah dikirim ke Telegram Anda", "telah dikirim ke WhatsApp Anda")
patch("services/morningBriefingService.js", briefing,
      lambda s: "sendAdminMessage masih ada" if "sendAdminMessage" in s else None)

# 5f. Manajemen OLT cepat: stale-while-revalidate (idempoten).
OLT_OLD = """  if (cached && (now - cached.timestamp < cacheDuration)) {
    logger.info(`[oltService] Returning cached stats for OLT ${id} (full: ${full})`);
    return cached.data;
  }
"""
OLT_NEW = """  if (cached && (now - cached.timestamp < cacheDuration)) return cached.data;
  if (cached && !pendingPromises.has(cacheKey)) {
    const bg = (async () => { try { const r = await getOltStatsInternal(id, full); if (r && !r.error) statsCache.set(cacheKey, { data: r, timestamp: Date.now() }); } catch (_) {} finally { pendingPromises.delete(cacheKey); } })();
    pendingPromises.set(cacheKey, bg);
    return cached.data;
  }
  if (cached) return cached.data;
"""
patch("services/oltService.js", lambda s: s.replace(OLT_OLD, OLT_NEW),
      lambda s: "cache OLT lama masih ada" if OLT_OLD in s else None)

# 5g. Ikon PWA logo Gobes Net.
def pwa(s):
    import json
    d = json.loads(s)
    d["name"] = "Portal Pelanggan Gobes Net"
    d["short_name"] = "Gobes Net"
    d["icons"] = [
        {"src": "/img/logo-gn.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
        {"src": "/img/pwa-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any maskable"},
        {"src": "/img/pwa-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any maskable"},
    ]
    return json.dumps(d, indent=2) + "\n"
patch("public/manifest.webmanifest", pwa,
      lambda s: None if "/img/logo-gn.png" in s and "/img/pwa-192.png" in s and "/img/pwa-512.png" in s
      else "ikon PWA Gobes Net tidak ada")

# 5h. Voice AI cepat + sapaan sesuai jam WIB (idempoten).
def voice(s):
    s = s.replace("const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];",
                  "const models = ['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.6-flash'];")
    s = s.replace("getSetting('gemini_model', 'gemini-2.5-flash')",
                  "getSetting('gemini_model', 'gemini-3.1-flash-lite')")
    s = s.replace("maxOutputTokens: 1024", "maxOutputTokens: 512")
    s = s.replace("timeout: 25000", "timeout: 12000")
    s = re.sub(r".*(?:Masjid|Mesjid)KU.*\n", "", s)
    s = re.sub(r".*masjidDocPath.*\n", "", s)
    s = s.replace('mengelola DUA aplikasi sekaligus:\n1. "GobesNet Billing Management System" (Botlokal)\n',
                  'mengelola aplikasi "GobesNet Billing Management System" (Botlokal).\n', 1)
    if "WAKTU SEKARANG:" not in s:
        s = s.replace("  const knowledge = loadKnowledgeBase();\n",
                      "  const knowledge = loadKnowledgeBase();\n"
                      "  const jamWib = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta', hour: 'numeric', hour12: false }));\n"
                      "  const sapaan = jamWib < 11 ? 'Selamat pagi' : jamWib < 15 ? 'Selamat siang' : jamWib < 19 ? 'Selamat sore' : 'Selamat malam';\n", 1)
        s = s.replace("Botlokal).\n",
                      "Botlokal).\n\nWAKTU SEKARANG: ${sapaan} (WIB). Sapaan wajib mengikuti waktu ini, jangan salah pagi/siang/sore/malam.\n", 1)
    return s
def voice_ok(s):
    if "WAKTU SEKARANG:" not in s:
        return "sapaan jam WIB tidak ada"
    return None
patch("services/telegramAiService.js", voice, voice_ok)
patch("views/admin/voice_assistant.ejs",
      lambda s: s.replace("  function sendVoiceQuestion(q) {\n    if (!isInCall) {\n      startCall();\n    }\n    handleUserSpoken(q);",
                          "  function sendVoiceQuestion(q) {\n    handleUserSpoken(q);"))

if errors:
    for e in errors:
        print("PATCH GAGAL:", e, file=sys.stderr)
    sys.exit(1)
print("patch permanen terverifikasi")
PY
then
  _fail "patch permanen (lihat pesan di atas)"
fi

# 6) Semua script .sh wajib bisa dieksekusi.
while IFS="$(printf '\t')" read -r _f _sha _size _enc _need; do
  case "$_f" in
    *.sh) [ -f "$_f" ] && { chmod 755 "$_f" || _fail "chmod +x $_f"; } ;;
  esac
done < "$TMP_DIR/files.tsv"

# 7) Script ini + manifest paling akhir (rename, bukan timpa di tempat,
#    jadi bash yang sedang jalan tetap membaca inode lama dengan aman).
if [ "$_failed" -eq 0 ]; then
  if grep -q "^gobesnet-branding\.sh$(printf '\t').*$(printf '\t')1$" "$TMP_DIR/files.tsv"; then
    _install_one "gobesnet-branding.sh"
  else
    chmod 755 "gobesnet-branding.sh" || _fail "chmod +x gobesnet-branding.sh"
  fi
  _install_one "gobesnet-update.json"
fi

# 8) Pangkas backup lama: simpan 5 terbaru per jenis, jangan hapus yang ini.
python3 - "$BACKUP_DIR" "$PATCH_BACKUP_DIR" <<'PY' || _fail "pangkas backup lama"
import pathlib, shutil, sys
keep = {pathlib.Path(p).resolve() for p in sys.argv[1:]}
for prefix in ("gobesnet-permanent-", "gobesnet-branding-"):
    dirs = sorted((d for d in pathlib.Path("backups").glob(prefix + "*") if d.is_dir()),
                  key=lambda d: d.stat().st_mtime, reverse=True)
    for d in dirs[5:]:
        if d.resolve() not in keep:
            shutil.rmtree(d, ignore_errors=True)
PY

echo "GobesNet branding selesai, file dipulihkan: $_changed, gagal: $_failed"
_log "selesai, dipulihkan: $_changed, gagal: $_failed, backup: $BACKUP_DIR"
[ "$_failed" -eq 0 ]
