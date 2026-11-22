#!/usr/bin/env bash
# Pull everything that is NOT in git off the VPS into backups/<timestamp>/ on this machine:
#   - Minecraft worlds, configs and plugins (~/docker/minecraft*), Broadcast Box stream profiles (~/docker/broadcast-box)
#   - secret env files (~/docker/*.env, ~/docker/.env)
#   - all Docker volumes except Coolify's own DB/Redis (app data, guessr.sqlite, ...)
#   - Coolify: Postgres dump + /data/coolify (APP_KEY, SSH keys, proxy config, certs)
#
# Usage: vps/scripts/backup.sh [user@host]
set -euo pipefail

HOST="${1:-${VPS_HOST:-funiel@138.2.155.229}}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT/volumes"
chmod 700 "$ROOT/backups" "$OUT"

remote() { ssh -o BatchMode=yes "$HOST" "$@"; }

echo "==> Backing up $HOST into $OUT"

echo "--> Minecraft (flushing world to disk)"
# The server may be auto-paused (process frozen); then the world is already saved and rcon would hang.
remote 'timeout 20 docker exec mc rcon-cli save-off >/dev/null 2>&1 && timeout 60 docker exec mc rcon-cli save-all flush >/dev/null 2>&1' \
  || echo "    (rcon unavailable, server probably paused; copying as-is)"
trap 'remote "timeout 20 docker exec mc rcon-cli save-on >/dev/null 2>&1" || true' EXIT
# Some world files are 0600 opc, so read them as root through a throwaway container.
remote 'docker run --rm -v ~/docker:/d:ro alpine tar -C /d -czf - \
  --exclude="*/libraries" --exclude="*/versions" --exclude="*/cache" --exclude="*/.cache" \
  --exclude="*/logs" --exclude="*/paper-*.jar" --exclude="*/spark/tmp" \
  minecraft minecraft-speedrun broadcast-box' > "$OUT/docker-data.tgz"
remote 'timeout 20 docker exec mc rcon-cli save-on >/dev/null 2>&1' || true
trap - EXIT

echo "--> Env files"
remote 'cd ~/docker && tar -czf - $(ls -A | grep -E "(^|\.)env$")' > "$OUT/env.tgz"

echo "--> Docker volumes"
for vol in $(remote 'docker volume ls -q' | grep -vE '^(coolify-db|coolify-redis)$'); do
  echo "    $vol"
  # Live SQLite DBs (guessr.sqlite) get a consistent .backup snapshot instead of a raw file copy.
  remote "docker run --rm -v $vol:/v alpine sh -c '
    cp -a /v /snap
    for db in \$(find /v -name \"*.sqlite\" -o -name \"*.db\"); do
      command -v sqlite3 >/dev/null || apk add -q sqlite >&2
      rel=\${db#/v/}; rm -f /snap/\$rel /snap/\$rel-wal /snap/\$rel-shm
      sqlite3 \$db \".backup /snap/\$rel\"
    done
    tar -C /snap -czf - .'" > "$OUT/volumes/$vol.tgz"
done

echo "--> Coolify"
remote 'docker exec coolify-db pg_dump --format=custom --no-acl --no-owner -U coolify -d coolify' > "$OUT/coolify-db.dump"
remote 'docker run --rm -v /data/coolify:/c:ro alpine tar -C /c -czf - --exclude=./sentinel --exclude=./backups .' > "$OUT/coolify-data.tgz"

chmod -R go-rwx "$OUT"
du -sh "$OUT"/* "$OUT"/volumes/* | sed 's|'"$OUT"'/||'
echo "==> Done: $OUT"
