#!/usr/bin/env bash
# Rebuild the whole server on a fresh Ubuntu 24.04 box from a backups/<timestamp>/ dir.
# The remote user needs passwordless sudo (the default `ubuntu` user on Oracle images has it).
#
# Usage: vps/scripts/restore.sh <user@new-host> <backups/TIMESTAMP>
set -euo pipefail

HOST="${1:?usage: restore.sh <user@host> <backup-dir>}"
BACKUP="${2:?usage: restore.sh <user@host> <backup-dir>}"
COOLIFY_VERSION="${COOLIFY_VERSION:-4.7.6}"
VPS="$(cd "$(dirname "$0")/.." && pwd)"
STAGE=/tmp/vps-restore

remote() { ssh -o BatchMode=yes "$HOST" "$@"; }

[ -f "$BACKUP/coolify-db.dump" ] || { echo "Not a backup dir: $BACKUP" >&2; exit 1; }

echo "==> 1/6 Uploading backup to $HOST:$STAGE"
remote "rm -rf $STAGE && mkdir -p $STAGE && chmod 700 $STAGE"
scp -q -r "$BACKUP"/* "$HOST:$STAGE/"
scp -q "$VPS/docker/compose.yaml" "$HOST:$STAGE/compose.yaml"
scp -q -r "$VPS/docker/broadcast-box/web" "$HOST:$STAGE/broadcast-box-web"

echo "==> 2/6 Installing Coolify $COOLIFY_VERSION (also installs Docker)"
remote "curl -fsSL https://cdn.coollabs.io/coolify/install.sh | sudo bash -s $COOLIFY_VERSION"
remote 'sudo usermod -aG docker "$USER"'

echo "==> 3/6 Restoring Docker volumes"
remote "cd $STAGE/volumes && for f in *.tgz; do
  v=\${f%.tgz}; echo \"    \$v\"
  sudo docker volume create \"\$v\" >/dev/null
  sudo docker run --rm -v \"\$v\":/v -v $STAGE/volumes:/b:ro alpine tar -C /v -xzf \"/b/\$f\"
done"

echo "==> 4/6 Restoring Coolify state"
remote "set -e
  sudo docker stop coolify coolify-redis coolify-realtime coolify-proxy >/dev/null 2>&1 || true
  mkdir -p $STAGE/coolify && sudo tar -C $STAGE/coolify -xzf $STAGE/coolify-data.tgz

  # Keep the fresh .env (its DB password matches the new DB volume) but teach Coolify the old
  # APP_KEY so it can decrypt env vars / SSH keys stored in the restored DB.
  OLD_KEY=\$(sudo grep '^APP_KEY=' $STAGE/coolify/source/.env | cut -d= -f2-)
  sudo sed -i '/^APP_PREVIOUS_KEYS=/d' /data/coolify/source/.env
  echo \"APP_PREVIOUS_KEYS=\$OLD_KEY\" | sudo tee -a /data/coolify/source/.env >/dev/null

  for d in ssh proxy applications services databases ssl; do
    sudo rm -rf /data/coolify/\$d && sudo cp -a $STAGE/coolify/\$d /data/coolify/\$d
  done

  # The restored DB references the old SSH key for root@host; authorize it.
  for k in /data/coolify/ssh/keys/ssh_key@*; do
    case \$k in *.lock) continue;; esac
    sudo ssh-keygen -y -f \"\$k\" | sudo tee -a /root/.ssh/authorized_keys >/dev/null
  done

  sudo docker cp $STAGE/coolify-db.dump coolify-db:/tmp/restore.dump
  sudo docker exec coolify-db pg_restore --clean --if-exists --no-acl --no-owner -U coolify -d coolify /tmp/restore.dump || true
  sudo docker exec coolify-db rm /tmp/restore.dump"
# Re-running the installer restarts Coolify with the restored DB.
remote "curl -fsSL https://cdn.coollabs.io/coolify/install.sh | sudo bash -s $COOLIFY_VERSION"

echo "==> 5/6 Restoring ~/docker (Minecraft, Broadcast Box)"
remote "set -e
  mkdir -p ~/docker
  cp $STAGE/compose.yaml ~/docker/compose.yaml
  tar -C ~/docker -xzf $STAGE/env.tgz && chmod 600 ~/docker/.env
  sudo tar -C ~/docker --same-owner -xzf $STAGE/docker-data.tgz
  mkdir -p ~/docker/broadcast-box && rm -rf ~/docker/broadcast-box/web && cp -r $STAGE/broadcast-box-web ~/docker/broadcast-box/web
  cd ~/docker && sudo docker compose up -d"

echo "==> 6/6 Cleaning up"
remote "sudo rm -rf $STAGE"

cat <<EOF

Done. Remaining manual steps:
  - Point DNS (funiel.com: coolify, radioguessr, tvguessr, reddit-scroller, live) at the new IP.
  - Update NAT_1_TO_1_IP in ~/docker/compose.yaml to the new IP and `docker compose up -d`.
  - Open the cloud firewall / security list: 22, 80, 443 (tcp+udp), 25565 (tcp+udp),
    50000 (tcp+udp).
  - Log into https://coolify.funiel.com, check Servers -> "Validate", then redeploy each app.
  - If Coolify's GitHub App lost access, reinstall it for funiel/radioguessr + funiel/reddit-scroller.
EOF
