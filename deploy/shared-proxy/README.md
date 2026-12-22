# Running on the shared server

Furnify Manufacture runs on the same VPS as Furnify and several other sites
(softech.agency, smartly, travance, naxified, nine2x). Those sites have **one**
public front door: Furnify's nginx container, `hatim_backend-nginx-1`, which
holds ports 80/443 and every certificate (volume `hatim_backend_certbot_certs`).

What that means for this project:

- `docker-compose.yml` publishes no port. Only `mfg-web` (our own nginx, which
  serves the website and passes `/api` to the backend) joins the front door's
  network, `hatim_backend_default`, under the name `mfg-web`. The backend and
  database stay on our own network; there, `backend` would be Furnify's API.
- The front door gets one file for our domain, `/etc/nginx/conf.d/<SITE_DOMAIN>.conf`,
  from `site.conf.template` (or `acme.conf.template` until the certificate
  exists). It is **copied into the running container and loaded with a
  graceful reload**: no Furnify file is edited and no container is restarted
  or recreated, so the neighbours never notice.
- Furnify's deploy recreates its nginx container, which drops that copy.
  `mfg-vhost.timer` runs `ensure-site.sh` every 2 minutes and puts it back. It
  never touches the front door while a neighbour is unhealthy, tests the result
  in a throwaway container first, and rolls back if the live `nginx -t` fails.
- The certificate is in the front door's volume. Furnify's weekly
  `certbot renew` renews it along with the others; our own weekly cron
  (`scripts/install-backup-cron.sh`) renews just ours as a backup.

## First setup (root, once)

1. DNS: an A record for `SITE_DOMAIN` pointing at the server.
2. `/srv/hatim_manufacture/ss-manufacture-backend/.env` with `SITE_DOMAIN=...`
   (see `.env.example`), the stack up: `docker compose up -d --build`.
3. `bash deploy/shared-proxy/install.sh` - installs the keeper and the
   HTTP-only block.
4. `bash /usr/local/lib/hatim_manufacture/shared-proxy/issue-cert.sh` - checks
   the DNS and the challenge path, gets the certificate, switches to HTTPS.

After changing any file in this folder, run `install.sh` again: root runs the
installed copy in `/usr/local/lib/hatim_manufacture/shared-proxy`, not the git
checkout.

## Checking it

    systemctl list-timers mfg-vhost.timer
    journalctl -u mfg-vhost.service -n 20      # silent unless it changed something
    bash /usr/local/lib/hatim_manufacture/shared-proxy/ensure-site.sh   # verbose

## The deploy key (deploy/ci-gate/)

GitHub Actions logs in as `deploy`, who is in the docker group - unrestricted,
that key could stop every site on the box. So it is authorised with
`restrict,command="/usr/local/lib/hatim_manufacture/ci-gate/gate.sh"`, and the
gate allows exactly two things: `deploy-backend` (the fixed script
`deploy-backend.sh`: our folder, our compose project) and the website upload
into `/srv/hatim_manufacture/ss-manufacture/dist` (write only). Everything else
is refused and logged in `/srv/hatim_manufacture/logs/ci-gate.log`.

    bash deploy/ci-gate/install.sh            # as root: refresh the installed scripts
    bash deploy/ci-gate/install.sh KEY.pub    # ...and (re)authorise the key
