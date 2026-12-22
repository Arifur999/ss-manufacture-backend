#!/usr/bin/env bash
# Keeps our domain attached to the shared front door. Run every 2 minutes by
# mfg-vhost.timer (see install.sh), and safe to run by hand at any time.
#
# The front door is Furnify's nginx container. It serves several other sites,
# and Furnify's deploy recreates it (dropping anything not in Furnify's own
# compose file). So instead of editing Furnify's files - which its deploy
# rewrites - our block is COPIED into the running container and loaded with a
# graceful `nginx -s reload`: no container is ever recreated or restarted here,
# so no neighbour ever drops a connection because of us. When Furnify's deploy
# recreates the container, our block is gone until the next run (2 minutes)
# puts it back; only our own site is affected for that time.
#
# Rules, in the spirit of the neighbours' own scripts:
#   * the common case is one `docker exec cat` and a compare - nothing changes;
#   * never installs the HTTPS block before our certificate exists (nginx would
#     refuse to start with it, taking every site down);
#   * never acts while a neighbour is unhealthy;
#   * test-loads the result in a throwaway container first, then `nginx -t` in
#     the live one, and puts the old file back if that fails;
#   * records the neighbours' HTTP status before and compares after.
#
#   bash ensure-site.sh            verbose, for running by hand
#   bash ensure-site.sh --quiet    silent unless it changed something
set -euo pipefail

QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1

HERE="$(cd "$(dirname "$0")" && pwd)"
APP_ENV="${APP_ENV:-/srv/hatim_manufacture/ss-manufacture-backend/.env}"
NGINX_CTR="${NGINX_CTR:-hatim_backend-nginx-1}"
PROXY_NET="${PROXY_NET:-hatim_backend_default}"
STATE_DIR="${STATE_DIR:-/srv/hatim_manufacture/front-proxy}"

# Sites that must answer exactly as before through anything done here.
NEIGHBOURS=(https://furnify.softech.agency/ https://softech.agency/ https://smartly.softech.agency/ https://travance.softech.agency/)

ok()   { [ "$QUIET" = 1 ] || printf '  ok  %s\n' "$1"; }
info() { [ "$QUIET" = 1 ] || printf '  ..  %s\n' "$1"; }
loud() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1"; }
die()  { printf ' FAIL  %s\n' "$1" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root"

# One run at a time: the timer and a run by hand must never both copy and
# reload. A run that finds the lock taken just leaves it to the other.
exec 9>/run/mfg-vhost.lock
flock -n 9 || { info "another run is in progress"; exit 0; }

# SITE_DOMAIN from our .env - read, never sourced.
DOMAIN=$(sed -n 's/^SITE_DOMAIN=//p' "$APP_ENV" 2>/dev/null | tail -n 1 | tr -d "\"' \r")
[ -n "$DOMAIN" ] || die "SITE_DOMAIN is not set in $APP_ENV"
[[ "$DOMAIN" =~ ^[a-z0-9.-]+$ ]] || die "SITE_DOMAIN '$DOMAIN' is not a plain host name"

TARGET="/etc/nginx/conf.d/$DOMAIN.conf"
CERT="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"

docker inspect "$NGINX_CTR" >/dev/null 2>&1 || die "container $NGINX_CTR not found"
[ "$(docker inspect -f '{{.State.Running}}' "$NGINX_CTR")" = "true" ] || die "$NGINX_CTR is not running - not touching it"

http_code() { curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$1" 2>/dev/null || true; }
neighbour_codes() {
  local out="" url
  for url in "${NEIGHBOURS[@]}"; do out+="$url=$(http_code "$url") "; done
  printf '%s' "${out% }"
}
neighbours_healthy() {
  local url
  for url in "${NEIGHBOURS[@]}"; do
    case "$(http_code "$url")" in 2*|3*|4*) ;; *) return 1 ;; esac
  done
}

# Which block is wanted: HTTPS only once the certificate is really there.
if docker exec "$NGINX_CTR" test -f "$CERT" 2>/dev/null; then
  TEMPLATE="$HERE/site.conf.template"
else
  TEMPLATE="$HERE/acme.conf.template"
fi

mkdir -p "$STATE_DIR"
WANT="$STATE_DIR/$DOMAIN.conf"
sed "s/__DOMAIN__/$DOMAIN/g" "$TEMPLATE" > "$WANT.tmp"
mv -f "$WANT.tmp" "$WANT"

# Fast path: the live container already has exactly this.
if docker exec "$NGINX_CTR" cat "$TARGET" 2>/dev/null | cmp -s - "$WANT"; then
  ok "$DOMAIN is attached ($(basename "$TEMPLATE"))"
  exit 0
fi

loud "$DOMAIN needs $(basename "$TEMPLATE") in $NGINX_CTR - installing"
neighbours_healthy || die "a neighbour is unhealthy right now ($(neighbour_codes)) - not touching the front door"
BEFORE=$(neighbour_codes)

# 1. Test-load in a throwaway copy: same image, same mounts, same network.
IMAGE=$(docker inspect -f '{{.Config.Image}}' "$NGINX_CTR")
docker run --rm --volumes-from "$NGINX_CTR" --network "$PROXY_NET" \
  -v "$WANT:$TARGET:ro" --entrypoint nginx "$IMAGE" -t >/dev/null 2>&1 \
  || die "nginx rejected our block in a test container - the live front door was not touched"

# 2. Install, keeping what was there to put back.
PREV="$STATE_DIR/previous.conf"
rm -f "$PREV"
docker exec "$NGINX_CTR" cat "$TARGET" > "$PREV" 2>/dev/null || rm -f "$PREV"
docker cp "$WANT" "$NGINX_CTR:$TARGET"

# 3. Check the live config as a whole, and roll back if it is not clean.
if ! docker exec "$NGINX_CTR" nginx -t >/dev/null 2>&1; then
  if [ -s "$PREV" ]; then docker cp "$PREV" "$NGINX_CTR:$TARGET"; else docker exec "$NGINX_CTR" rm -f "$TARGET"; fi
  die "live nginx -t failed with our block - removed it again, nothing reloaded"
fi
docker exec "$NGINX_CTR" nginx -s reload

sleep 3
AFTER=$(neighbour_codes)
[ "$AFTER" = "$BEFORE" ] || loud "WARNING: a neighbour's answer changed ($BEFORE -> $AFTER) - check it"
loud "installed $(basename "$TEMPLATE") for $DOMAIN; neighbours: $AFTER"
