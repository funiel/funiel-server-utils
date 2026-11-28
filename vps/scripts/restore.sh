#!/usr/bin/env bash
# Rebuild the whole server on a fresh Ubuntu 24.04 box from a backups/<timestamp>/ dir.
# The remote user needs passwordless sudo (the default `ubuntu` user on Oracle images has it).
#
# Usage: vps/scripts/restore.sh <user@new-host> <backups/TIMESTAMP>
set -euo pipefail

HOST="${1:?usage: restore.sh <user@host> <backup-dir>}"
BACKUP="${2:?usage: restore.sh <user@host> <backup-dir>}"
SOPS_VERSION="${SOPS_VERSION:-3.13.3}"
REPO_URL="git@github.com:funiel/funiel-server-utils.git"
STAGE=/tmp/vps-restore

remote() { ssh -o BatchMode=yes "$HOST" "$@"; }

[ -f "$BACKUP/keys.tgz" ] || { echo "Not a backup dir: $BACKUP" >&2; exit 1; }

echo "==> 1/5 Uploading backup to $HOST:$STAGE"
remote "rm -rf $STAGE && mkdir -p $STAGE && chmod 700 $STAGE"
scp -q -r "$BACKUP"/* "$HOST:$STAGE/"

echo "==> 2/5 Installing Docker, sops and the server's keys"
remote "set -e
  command -v docker >/dev/null || curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker \"\$USER\"
  arch=\$(dpkg --print-architecture)
  sudo curl -fsSL -o /usr/local/bin/sops https://github.com/getsops/sops/releases/download/v$SOPS_VERSION/sops-v$SOPS_VERSION.linux.\$arch
  sudo chmod 755 /usr/local/bin/sops
  mkdir -p ~/.ssh && chmod 700 ~/.ssh
  tar -C ~ -xzf $STAGE/keys.tgz"

echo "==> 3/5 Restoring Docker volumes"
remote "cd $STAGE/volumes && for f in *.tgz; do
  v=\${f%.tgz}; echo \"    \$v\"
  # labelled like compose would have, so it adopts them without complaint
  sudo docker volume create --label com.docker.compose.project=docker --label com.docker.compose.volume=\"\${v#docker_}\" \"\$v\" >/dev/null
  sudo docker run --rm -v \"\$v\":/v -v $STAGE/volumes:/b:ro alpine tar -C /v -xzf \"/b/\$f\"
done"

echo "==> 4/5 Restoring ~/docker (Minecraft worlds, Broadcast Box profiles) and cloning this repo"
remote "set -e
  mkdir -p ~/docker
  tar -C ~/docker -xzf $STAGE/env.tgz && chmod 600 ~/docker/.env
  sudo tar -C ~/docker --same-owner -xzf $STAGE/docker-data.tgz
  ssh-keyscan -t ed25519 github.com >> ~/.ssh/known_hosts 2>/dev/null
  [ -d ~/funiel-server-utils ] || git -c core.sshCommand='ssh -i ~/.ssh/infra_deploy -o IdentitiesOnly=yes' clone -q $REPO_URL ~/funiel-server-utils
  git -C ~/funiel-server-utils config core.sshCommand 'ssh -i ~/.ssh/infra_deploy -o IdentitiesOnly=yes'"

echo "==> 5/5 Starting everything that doesn't need a private image"
# The app images live in ghcr.io and are pulled when the app repos' workflows deploy (see below).
# sg: the docker group membership from step 2 isn't active in this login yet.
remote "sg docker -c 'cd ~/funiel-server-utils/vps/docker && mkdir -p .secrets && touch .secrets/guessr.env .secrets/reddit-scroller.env && docker compose up -d caddy mc broadcast-box'"
remote "sudo rm -rf $STAGE"

cat <<'MSG'

Done. Remaining manual steps:
  - Open the cloud firewall / security list: 22, 80, 443 (tcp+udp), 25565 (tcp+udp), 50000 (tcp+udp).
  - Point DNS (funiel.com: radioguessr, tvguessr, reddit-scroller, live) at the new IP.
  - New IP? Update NAT_1_TO_1_IP in vps/docker/compose.yaml, and the DEPLOY_HOST variable and
    DEPLOY_KNOWN_HOSTS (ssh-keyscan -t ed25519 NEW_IP) in the three repos (see vps/README.md).
  - Authorize CI's deploy key on the new box (the line is in vps/README.md, "CI access").
  - Run the "Deploy" workflow in funiel/radioguessr and funiel/reddit-scroller (gh workflow run
    deploy.yml -R funiel/<repo> --ref <branch>): that pulls their images and starts them.
MSG
