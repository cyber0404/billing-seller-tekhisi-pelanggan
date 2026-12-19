#!/bin/bash
# GobesNet Billing - update manual dari GitHub (alternatif tombol Update di aplikasi)
# Mempertahankan backup data + rollback GobesNet, dengan pemuatan NVM dan
# deteksi nama proses PM2 dari update.sh upstream (billing-rtrw).
set -euo pipefail
cd "$(dirname "$0")"

# Muat NVM / Node / PM2 ke PATH jika belum ada (upstream: untuk Ubuntu/Armbian/Debian
# yang memasang Node lewat NVM sehingga pm2/node tidak ada di PATH shell non-interaktif).
if ! command -v pm2 >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-${HOME:-}/.nvm}"
  [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh" 2>/dev/null || true
  if [ -d "${HOME:-}/.nvm/versions/node" ]; then
    LATEST_NODE="$(ls -1d "${HOME:-}/.nvm/versions/node"/* 2>/dev/null | tail -n 1 || true)"
    if [ -n "$LATEST_NODE" ] && [ -d "$LATEST_NODE/bin" ]; then
      export PATH="$LATEST_NODE/bin:$PATH"
    fi
  fi
fi

BRANCH="${GITHUB_UPDATE_BRANCH:-main}"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="backups/update-manual-$STAMP"
PROTECTED_ITEMS=(settings.json .env database data auth_info_baileys public/uploads)
mkdir -p "$BACKUP"
for item in "${PROTECTED_ITEMS[@]}"; do
  if [ -e "$item" ]; then mkdir -p "$BACKUP/$(dirname "$item")"; cp -a "$item" "$BACKUP/$item"; fi
done
echo "Backup pra-update: $BACKUP"

# Pulihkan data yang dilindungi dari backup pra-update. Folder digabung isinya
# (bukan disalin ke dalam folder yang sudah ada) agar tidak tercipta database/database dsb.
restore_protected() {
  local item
  for item in "${PROTECTED_ITEMS[@]}"; do
    if [ -d "$BACKUP/$item" ]; then
      mkdir -p "./$item"
      cp -a "$BACKUP/$item/." "./$item/"
    elif [ -e "$BACKUP/$item" ]; then
      cp -a "$BACKUP/$item" "./$item"
    fi
  done
}

PREV="$(git rev-parse HEAD)"
rollback() {
  echo "Rollback ke $PREV"
  git reset --hard "$PREV" || true
  restore_protected
}

git fetch --prune origin "$BRANCH"
git reset --hard "origin/$BRANCH"
restore_protected
if git diff --name-only "$PREV" HEAD | grep -q '^package.json$'; then
  UV_THREADPOOL_SIZE=2 npm install --omit=dev --no-audit --no-fund --prefer-offline || { echo "npm install gagal, rollback"; rollback; exit 1; }
fi
node --check app-customer.js || { echo "Syntax check gagal, rollback"; rollback; exit 1; }

# Deteksi nama proses PM2 (upstream): default "billing", atau "app-customer" bila
# proses itu yang terdaftar. Di GobesNet nama bawaannya "gobesnet-billing" dan bisa
# diatur lewat PM2_APP_NAME / settings.json pm2_app_name, jadi urutannya:
# PM2_APP_NAME eksplisit > proses terdaftar (gobesnet-billing, app-customer, billing)
# > pm2_app_name di settings.json > gobesnet-billing.
if command -v pm2 >/dev/null 2>&1; then
  PM2_APP="${PM2_APP_NAME:-}"
  if [ -z "$PM2_APP" ]; then
    for candidate in gobesnet-billing app-customer billing; do
      if pm2 describe "$candidate" >/dev/null 2>&1; then
        PM2_APP="$candidate"
        break
      fi
    done
  fi
  if [ -z "$PM2_APP" ] && [ -f settings.json ] && command -v node >/dev/null 2>&1; then
    PM2_APP="$(node -e "try{const s=require('./settings.json');process.stdout.write(String(s.pm2_app_name||''))}catch(e){}" 2>/dev/null || true)"
  fi
  PM2_APP="${PM2_APP:-gobesnet-billing}"
  # Jangan "pm2 reload all": server yang sama bisa menjalankan layanan lain.
  pm2 reload "$PM2_APP" || pm2 restart "$PM2_APP" || echo "PM2 reload/restart '$PM2_APP' gagal, restart manual."
else
  echo "PM2 tidak ditemukan, restart manual."
fi
echo "Selesai. Cek http://127.0.0.1:3001/health"
