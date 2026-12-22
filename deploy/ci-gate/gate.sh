#!/usr/bin/env bash
# The ONLY thing GitHub Actions' deploy key may run on this server. Set as the
# key's forced command in deploy's authorized_keys by install.sh:
#
#   restrict,command="/usr/local/lib/hatim_manufacture/ci-gate/gate.sh" ssh-ed25519 ... github-actions ss-manufacture deploy
#
# This VPS also runs Furnify and five other live sites. A key that could run
# any command as `deploy` (who is in the docker group) could stop or change
# all of them. This one can do exactly two things, and refuses the rest:
#
#   deploy-backend                  the fixed script deploy-backend.sh: our
#                                   folder, our compose project, nothing else
#   rsync --server ... . <DIST>/    the website upload, into our dist only
#                                   (write only: no --sender, no other path)
#
# Every call is logged to /srv/hatim_manufacture/logs/ci-gate.log.
set -euo pipefail

DIST=/srv/hatim_manufacture/ss-manufacture/dist
LOG=/srv/hatim_manufacture/logs/ci-gate.log
HERE=/usr/local/lib/hatim_manufacture/ci-gate
cmd="${SSH_ORIGINAL_COMMAND:-}"

log()    { printf '%s %s\n' "$(date -u '+%F %T')" "$1" >> "$LOG" 2>/dev/null || true; }
refuse() { log "REFUSED: ${cmd:0:300}"; echo "ci-gate: refused - this key may only run the manufacture deploy" >&2; exit 1; }

case "$cmd" in
  deploy-backend)
    log "deploy-backend"
    exec /bin/bash "$HERE/deploy-backend.sh"
    ;;
  "rsync --server "*)
    read -r -a a <<< "$cmd"
    n=${#a[@]}
    [ "$n" -ge 5 ] || refuse
    last="${a[$((n-1))]}"
    { [ "$last" = "$DIST/" ] || [ "$last" = "$DIST" ]; } || refuse
    [ "${a[$((n-2))]}" = "." ] || refuse
    # Everything between "--server" and ".": flag clusters and --delete only.
    for t in "${a[@]:2:$((n-4))}"; do
      case "$t" in
        --delete|--delete-after|--delete-delay) ;;
        -*) [[ "$t" =~ ^-[A-Za-z.]+$ ]] || refuse ;;
        *) refuse ;;
      esac
    done
    log "rsync into $DIST"
    exec /usr/bin/rsync "${a[@]:1}"
    ;;
  *)
    refuse
    ;;
esac
