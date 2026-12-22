#!/usr/bin/env bash
# Installs the deploy key's gate. Run as root on the server:
#
#   bash deploy/ci-gate/install.sh                 refresh the installed scripts
#   bash deploy/ci-gate/install.sh KEY.pub         ...and (re)authorise that key
#
# The key is added to deploy's authorized_keys with `restrict` (no shell, no
# tunnels, no forwarding) and command=gate.sh. Only the line(s) carrying this
# key's comment are replaced; every other key is left exactly as it was, and
# the file is backed up first.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST=/usr/local/lib/hatim_manufacture/ci-gate
MARK="github-actions ss-manufacture deploy"

install -d -m 0755 "$DEST"
install -m 0755 "$SRC/gate.sh" "$SRC/deploy-backend.sh" "$DEST/"
echo "  ok  installed $DEST"

[ -n "${1:-}" ] || exit 0
KEY=$(tr -d '\r' < "$1")
[[ "$KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+\ $MARK$ ]] || { echo "not an ed25519 public key with the comment '$MARK'" >&2; exit 1; }

H=$(getent passwd deploy | cut -d: -f6)
AK="$H/.ssh/authorized_keys"
install -d -m 0700 -o deploy -g deploy "$H/.ssh"
touch "$AK"
cp -p "$AK" "$AK.bak-mfg-$(date +%Y%m%d-%H%M%S)"
before=$(grep -c . "$AK" || true)
tmp=$(mktemp)
grep -vF "$MARK" "$AK" > "$tmp" || true
printf 'restrict,command="%s/gate.sh" %s\n' "$DEST" "$KEY" >> "$tmp"
cat "$tmp" > "$AK"
rm -f "$tmp"
chown deploy:deploy "$AK"; chmod 600 "$AK"
echo "  ok  authorised the key for deploy, locked to gate.sh (lines: $before -> $(grep -c . "$AK"))"
