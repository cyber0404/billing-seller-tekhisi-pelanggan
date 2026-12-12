#!/bin/bash
# GobesNet Billing - update manual dari GitHub (alternatif tombol Update di aplikasi)
set -euo pipefail
cd "$(dirname "$0")"
BRANCH="${GITHUB_UPDATE_BRANCH:-main}"
PM2_APP="${PM2_APP_NAME:-gobesnet-billing}"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="backups/update-manual-$STAMP"
mkdir -p "$BACKUP"
for item in settings.json .env database data auth_info_baileys; do
  [ -e "$item" ] && cp -a "$item" "$BACKUP/" || true
done
echo "Backup pra-update: $BACKUP"
PREV="$(git rev-parse HEAD)"
git fetch --prune origin "$BRANCH"
git reset --hard "origin/$BRANCH"
# Pulihkan data yang dilindungi
for item in settings.json .env database data auth_info_baileys; do
  [ -e "$BACKUP/$item" ] && cp -a "$BACKUP/$item" "./$item" || true
done
if git diff --name-only "$PREV" HEAD | grep -q '^package.json$'; then
  npm install --omit=dev --no-audit --no-fund || { echo "npm install gagal, rollback"; git reset --hard "$PREV"; exit 1; }
fi
node --check app-customer.js || { echo "Syntax check gagal, rollback"; git reset --hard "$PREV"; exit 1; }
if command -v pm2 >/dev/null 2>&1; then pm2 reload "$PM2_APP" || pm2 restart "$PM2_APP"; else echo "PM2 tidak ditemukan, restart manual."; fi
echo "Selesai. Cek http://127.0.0.1:3001/health"
