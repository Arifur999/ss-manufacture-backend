#!/usr/bin/env bash
# One-off: gets the Let's Encrypt certificate for SITE_DOMAIN, then switches the
# front door to the HTTPS block. Run as root, after install.sh, once the
# domain's DNS points at this server. Safe to re-run.
#
# The certificate goes into the front door's own certificate volume (the
# certbot service in ../../docker-compose.yml mounts it), because that is the
# container that serves it. Renewal: Furnify's weekly `certbot renew` already
# renews every certificate in that volume, and scripts/install-backup-cron.sh
# adds our own weekly renew of just this one, in case that ever changes.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="${APP_DIR:-/srv/hatim_manufacture/ss-manufacture-backend}"
APP_ENV="$APP_DIR/.env"
NGINX_CTR="${NGINX_CTR:-hatim_backend-nginx-1}"
WWW_VOLUME="${WWW_VOLUME:-hatim_backend_certbot_www}"
# A name already known to be served by this machine.
THIS_SERVER_NAME="${THIS_SERVER_NAME:-furnify.softech.agency}"

die() { printf ' FAIL  %s\n' "$1" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "run as root"

env_get() { sed -n "s/^$1=//p" "$APP_ENV" 2>/dev/null | tail -n 1 | tr -d "\"' \r"; }
DOMAIN=$(env_get SITE_DOMAIN)
[ -n "$DOMAIN" ] || die "SITE_DOMAIN is not set in $APP_ENV"

if docker exec "$NGINX_CTR" test -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" 2>/dev/null; then
  echo "  ok  a certificate for $DOMAIN already exists"
  exec bash "$HERE/ensure-site.sh"
fi

# 1. DNS must already point here, or Let's Encrypt fails (and its failures
#    count against a rate limit).
v4() { { getent ahostsv4 "$1" || true; } | awk '{print $1}' | sort -u | tr '\n' ' ' | sed 's/ $//'; }
HERE_IP=$(v4 "$THIS_SERVER_NAME")
DOMAIN_IP=$(v4 "$DOMAIN")
[ -n "$DOMAIN_IP" ] || die "$DOMAIN does not resolve yet - add the DNS A record ($HERE_IP) and wait"
[ "$DOMAIN_IP" = "$HERE_IP" ] || die "$DOMAIN resolves to '$DOMAIN_IP', not this server ($HERE_IP)"
echo "  ok  $DOMAIN -> $DOMAIN_IP (this server)"

# 2. The HTTP-only block that answers the check.
bash "$HERE/ensure-site.sh"

# 3. Prove the check path works before asking Let's Encrypt.
probe="mfg-probe-$RANDOM$RANDOM"
docker run --rm -v "$WWW_VOLUME:/w" alpine:3 sh -c "mkdir -p /w/.well-known/acme-challenge && echo $probe > /w/.well-known/acme-challenge/$probe"
got=$(curl -s --max-time 15 "http://$DOMAIN/.well-known/acme-challenge/$probe" || true)
docker run --rm -v "$WWW_VOLUME:/w" alpine:3 rm -f "/w/.well-known/acme-challenge/$probe"
[ "$got" = "$probe" ] || die "http://$DOMAIN/.well-known/acme-challenge/ does not reach the front door's webroot (got '$got')"
echo "  ok  the challenge path answers"

# 4. The certificate. An ACME account already in the volume is reused;
#    LE_EMAIL in .env is only used if there is none.
EMAIL=$(env_get LE_EMAIL)
if [ -n "$EMAIL" ]; then EMAIL_ARGS=(--email "$EMAIL"); else EMAIL_ARGS=(--register-unsafely-without-email); fi
( cd "$APP_DIR" && docker compose --profile certbot run --rm certbot certonly \
    --webroot -w /var/www/certbot -d "$DOMAIN" \
    --non-interactive --agree-tos --keep-until-expiring "${EMAIL_ARGS[@]}" )

# 5. Switch the front door to HTTPS.
bash "$HERE/ensure-site.sh"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$DOMAIN/" || true)
echo "  ok  https://$DOMAIN/ -> $code"
