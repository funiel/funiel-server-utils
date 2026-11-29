#!/usr/bin/env bash
# Runs ON the VPS, from the checkout in ~/funiel-server-utils: bring the server in line with git.
#
#   deploy.sh                    pull this repo, decrypt secrets, pull the public images (Caddy,
#                                MediaMTX, Minecraft), `docker compose up -d` everything
#   deploy.sh <service>...       same, but pull a new image for these services and restart only them.
#                                A registry token for ghcr.io is read from stdin (the app repos'
#                                workflows pipe in their GITHUB_TOKEN); without one, no pull.
#
# CI reaches this through an SSH key that can run nothing else (forced command in
# ~/.ssh/authorized_keys); the service names then arrive in SSH_ORIGINAL_COMMAND.
set -euo pipefail

export PATH="$HOME/.local/bin:$PATH"
SELF="$(readlink -f "$0")"
REPO="$(cd "$(dirname "$SELF")/.." && pwd)"

main() {
  if [ -n "${SSH_ORIGINAL_COMMAND:-}" ]; then
    if ! [[ $SSH_ORIGINAL_COMMAND =~ ^[a-z0-9-]+(\ [a-z0-9-]+)*$ ]]; then
      echo "deploy: expected service names, got: $SSH_ORIGINAL_COMMAND" >&2
      exit 2
    fi
    # shellcheck disable=SC2086  # validated above: split into service names
    set -- $SSH_ORIGINAL_COMMAND
  fi

  # One deploy at a time (the app repos and this one can all trigger it).
  if [ "${DEPLOY_LOCKED:-}" != 1 ]; then
    DEPLOY_LOCKED=1 exec flock "$REPO/.git/deploy.lock" "$SELF" "$@"
  fi

  # Update the checkout, then start over so the rest runs from the new version of this script.
  if [ "${DEPLOY_PULLED:-}" != 1 ]; then
    git -C "$REPO" pull --quiet --ff-only
    DEPLOY_PULLED=1 exec "$SELF" "$@"
  fi
  echo "==> $(git -C "$REPO" log -1 --format='%h %s')"

  cd "$REPO"

  # secrets/<name>.sops.env -> .secrets/<name>.env (git-ignored), read by compose's env_file.
  umask 077
  mkdir -p .secrets
  for f in secrets/*.sops.env; do
    name="$(basename "$f" .sops.env)"
    sops decrypt "$f" > ".secrets/$name.env.tmp"
    mv ".secrets/$name.env.tmp" ".secrets/$name.env"
  done

  # Wait for containers to come up healthy, so a broken deploy fails (and CI shows it).
  local up=(docker compose up -d --wait --wait-timeout 180)

  if [ $# -eq 0 ]; then
    # Public images float (caddy:2, mediamtx:1, minecraft latest): pull them so fixes arrive.
    # The app images are private and only pulled with the token their own workflows send.
    local public
    public="$(docker compose config --format json | python3 -c '
import json, sys
services = json.load(sys.stdin)["services"]
print(" ".join(n for n, s in services.items() if not s["image"].startswith("ghcr.io/")))')"
    # shellcheck disable=SC2086  # a list of service names
    docker compose pull --quiet $public
    "${up[@]}" --remove-orphans
    # Caddy only reads its config at start; a no-op if nothing changed.
    docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile
  else
    token=""
    if [ ! -t 0 ]; then read -r -t 10 token || true; fi
    if [ -n "$token" ]; then
      trap 'docker logout ghcr.io >/dev/null' EXIT
      printf '%s' "$token" | docker login ghcr.io -u deploy --password-stdin >/dev/null
      docker compose pull --quiet "$@"
    else
      echo "    (no registry token on stdin: not pulling, using the images already here)"
    fi
    "${up[@]}" "$@"
  fi

  docker image prune -f >/dev/null  # the images that just lost their tag
  docker compose ps --format 'table {{.Service}}\t{{.Status}}'
}

main "$@"
