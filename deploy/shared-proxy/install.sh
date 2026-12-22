#!/usr/bin/env bash
# Installs the front-door keeper for our domain. Run as root on the server,
# once, and again whenever a file in this folder changes:
#
#   sudo bash /srv/hatim_manufacture/ss-manufacture-backend/deploy/shared-proxy/install.sh
#
# Copies this folder to /usr/local/lib/hatim_manufacture/shared-proxy (root
# runs that copy, not the git checkout the deploy user can change), installs
# mfg-vhost.timer (ensure-site.sh every 2 minutes, like the neighbours' own
# *-vhost timers) and runs it once.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST=/usr/local/lib/hatim_manufacture/shared-proxy

mkdir -p "$DEST"
install -m 0644 "$SRC/acme.conf.template" "$SRC/site.conf.template" "$DEST/"
install -m 0755 "$SRC/ensure-site.sh" "$SRC/issue-cert.sh" "$DEST/"

cat > /etc/systemd/system/mfg-vhost.service <<UNIT
[Unit]
Description=Keep furnify manufacture attached to the shared front door
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/bin/bash $DEST/ensure-site.sh --quiet
UNIT

cat > /etc/systemd/system/mfg-vhost.timer <<UNIT
[Unit]
Description=Check furnify manufacture's front-door block every 2 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now mfg-vhost.timer >/dev/null
echo "  ok  installed $DEST and mfg-vhost.timer"
bash "$DEST/ensure-site.sh"
