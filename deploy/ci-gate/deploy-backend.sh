#!/usr/bin/env bash
# The backend deploy, run on the server by GitHub Actions through gate.sh
# (`ssh deploy@host deploy-backend`). Root installs this copy into
# /usr/local/lib/hatim_manufacture/ci-gate, so the deploy key cannot change
# what it runs. Re-run install.sh after editing.
#
# Touches only /srv/hatim_manufacture and the hatim_manufacture compose
# project. The server is shared with live sites: never anything else here.
set -euo pipefail

cd /srv/hatim_manufacture/ss-manufacture-backend
git fetch --all --quiet
git reset --hard origin/main
docker compose up -d --build
# nginx.conf is bind-mounted as a single file, which Docker binds by inode.
# git reset replaces the file, so the running container keeps the old one:
# test the new one in a throwaway container, then recreate ours (only ours).
docker compose run --rm --no-deps mfg-web nginx -t
docker compose up -d --force-recreate --no-deps mfg-web
# Only images this stack built: the other projects on the box own theirs.
docker image prune -f --filter "label=com.docker.compose.project=hatim_manufacture"
bash scripts/install-backup-cron.sh >/dev/null 2>&1 || true
if crontab -l 2>/dev/null | grep -q "hatim_manufacture-managed-by:backup-cron"; then
  echo "backup + cert-renewal cron: installed"
else
  echo "WARNING: backup cron is NOT installed - run scripts/install-backup-cron.sh on the server"
fi
