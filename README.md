# funiels-vps

Everything that runs on `funiels-vps` (Oracle Cloud free tier, Ubuntu 24.04, aarch64,
`138.2.155.229`), and everything needed to rebuild it if it disappears.

## What runs there

Everything is one `docker compose` project, [`compose.yaml`](compose.yaml):

| Service | What |
| --- | --- |
| `caddy` | Reverse proxy and HTTPS for every site below, ports 80/443. Routes: [`caddy/Caddyfile`](caddy/Caddyfile) |
| `radioguessr`, `tvguessr` | radioguessr.funiel.com / tvguessr.funiel.com. One image, `ghcr.io/funiel/radioguessr`, built from `funiel/radioguessr@tv-mode` |
| `reddit-scroller` | reddit-scroller.funiel.com. `ghcr.io/funiel/reddit-scroller`, built from `funiel/reddit-scroller@new` |
| `mc` | Minecraft (Paper), port 25565 tcp/udp |
| `broadcast-box` | live.funiel.com (OBS → WHIP → browser), WebRTC on 50000 tcp/udp |

Minecraft plugins (backed up with the world, not downloaded at boot): Geyser + Floodgate,
ViaVersion, Chunky, DistantHorizonsSupport, spark. `minecraft-speedrun` (WorldEater) and the
other services in `compose.yaml` are commented out but their data is kept.

## Layout

The repo is what runs; on the server it is checked out at `~/funiel-server-utils`, and that
one directory is the whole server:

```
compose.yaml          every service
caddy/Caddyfile       which domain goes to which service
secrets/*.sops.env    encrypted env vars (see below)
broadcast-box/web/    the live.funiel.com player page
scripts/              deploy.sh (runs on the server), backup.sh / restore.sh (run on the laptop)
data/                 server only, git-ignored: Minecraft worlds, stream profiles
.secrets/             server only, git-ignored: secrets/ decrypted by deploy.sh
```

The rest of the state is in Docker volumes (listed at the bottom of `compose.yaml`).
`docker compose ...` works from the checkout directly, e.g.
`cd ~/funiel-server-utils && docker compose logs -f radioguessr`.

## Deploying

Push. That's all of it:

- **This repo** (`main`): [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) lints
  the scripts, checks the compose file and Caddyfile, then runs
  [`scripts/deploy.sh`](scripts/deploy.sh) on the server: `git pull`, decrypt secrets,
  `docker compose up -d`, reload Caddy.
- **An app repo** (`radioguessr@tv-mode`, `reddit-scroller@new`): its `deploy.yml` builds the
  image on an arm64 runner, pushes it to ghcr.io as `:latest` and `:<commit sha>`, then has
  `deploy.sh` pull and restart just that app. Pull requests only build.

By hand, from the laptop: `ssh funiel@138.2.155.229 funiel-server-utils/scripts/deploy.sh`.

Roll an app back by pinning its `image:` to an older `:<commit sha>` here and pushing (the old
image has to be on the server still, or re-run that commit's workflow in the app repo).

**Adding an app:** a service in `compose.yaml`, a block in the `Caddyfile`, a DNS record, and a
copy of an app repo's `deploy.yml` with the repo's `DEPLOY_SSH_KEY` secret and `DEPLOY_HOST` /
`DEPLOY_KNOWN_HOSTS` variables set (see "CI access").

## Env vars and secrets

Plain settings go straight into `compose.yaml` under `environment:`.

Secrets are in [`secrets/*.sops.env`](secrets), encrypted with
[sops](https://github.com/getsops/sops) + age, so they are committed like everything else:

```sh
sops secrets/guessr.sops.env     # opens $EDITOR on the decrypted file
git commit -am "..." && git push # deploys it
```

`guessr.sops.env` is shared by both games; `curseforge.sops.env` is for the commented-out
`mc-sunlit`. A new file needs an `env_file: .secrets/<name>.env`
on its service. Values are written `KEY='value'` (single quotes keep `$` and `#` literal).

Two age keys can decrypt (listed in [`.sops.yaml`](.sops.yaml)): the laptop's, in
`~/Library/Application Support/sops/age/keys.txt`, and the server's, in
`~/.config/sops/age/keys.txt`. **Keep a copy of the laptop key in a password manager**: the
server's is in every backup, but with both gone the secrets are too. Adding a key: list it in
`.sops.yaml`, then `sops updatekeys secrets/*.sops.env`.

## CI access

- The server pulls this repo with a read-only deploy key (`~/.ssh/infra_deploy`).
- The workflows reach the server with one SSH key, stored as the `DEPLOY_SSH_KEY` secret in the
  three repos. In `~/.ssh/authorized_keys` it is limited to running `deploy.sh`:
  ```
  command="/home/funiel/funiel-server-utils/scripts/deploy.sh",restrict ssh-ed25519 AAAA... github-actions-deploy
  ```
  The repos also carry the variables `DEPLOY_HOST` (`funiel@138.2.155.229`) and
  `DEPLOY_KNOWN_HOSTS` (the server's host key).
- The server drops some SSH connections while bots hammer port 22, so the workflows retry
  when `ssh` can't connect.
- The server has no registry login. An app's workflow passes its short-lived `GITHUB_TOKEN`
  along when it deploys, which is enough to pull that app's image.

## What's in git vs. in backups

Git holds config, docs and encrypted secrets. Anything with state comes from
`scripts/backup.sh` into `backups/<timestamp>/` (git-ignored, `chmod 700`):

| File | Contents |
| --- | --- |
| `data.tgz` | the server's `data/`, minus Minecraft jars/libraries/logs (re-downloaded by the image) |
| `volumes/*.tgz` | every Docker volume; SQLite files are `.backup` snapshots |
| `keys.tgz` | the server's age key and its deploy key for this repo |

Keep a copy of a recent backup somewhere off this laptop, too.

## Back up

```sh
scripts/backup.sh                # defaults to funiel@138.2.155.229
scripts/backup.sh user@host      # or another host
```

It only needs SSH as a user in the `docker` group. Minecraft gets `save-off` / `save-all flush`
around the copy (skipped if the server is auto-paused, since it's already saved then).

## Restore onto a new box

1. Create an Ubuntu 24.04 VM (arm64 matches the current one and the app images).
   Open ingress for 22, 80, 443 tcp+udp, 25565 tcp+udp, 50000 tcp+udp in the
   cloud firewall / security list.
2. Run:
   ```sh
   scripts/restore.sh ubuntu@NEW_IP backups/<timestamp>
   ```
   This installs Docker and sops, restores the server's keys and the volumes, clones this repo,
   puts `data/` back into it and starts Caddy, Minecraft and Broadcast Box. (Backups from before
   2026-11-29 are in the old Coolify layout and won't work with it.)
3. Follow the steps it prints: DNS, the new IP in a few places, CI's key, and one run of each
   app repo's workflow to bring the apps up.

## Broadcast Box (live.funiel.com)

Low-latency streaming: OBS publishes over WHIP, viewers watch at `https://live.funiel.com`.
The bundled UI is replaced by [`broadcast-box/web/index.html`](broadcast-box/web/index.html):
a full-screen player skinned with [Media Chrome](https://github.com/muxinc/media-chrome) (vendored
as one bundled file in `web/vendor/`; play/pause, mute, volume, LIVE, picture-in-picture,
fullscreen, keyboard shortcuts, plus a "Tap for sound" button since autoplay must start muted) and
nothing else, so there's no `/admin` or `/publish`.

**Viewer password = stream key.** Watching requires the stream key, so the reserved key is a
secret password, the profile is private (`IsPublic: false`) and `DISABLE_STATUS` hides the
stream list. The page asks for the password once and remembers it; share
`https://live.funiel.com/#<password>` to skip the prompt (the fragment never reaches the server).
A wrong password looks the same as "offline".

Only the reserved key's bearer token can publish (`STREAM_PROFILE_POLICY=RESERVED`). Profiles
live in `data/broadcast-box` on the server as `<streamkey>_<token>` files (backed up, not in git).

OBS (30+): Settings → Stream → Service **WHIP**, Server `https://live.funiel.com/api/whip`,
Bearer Token = the part after the last `_` of:

```sh
ssh funiel@138.2.155.229 'ls ~/funiel-server-utils/data/broadcast-box'
```

Change the viewer password without touching OBS: rename the file to `<new-password>_<token>`
(letters, digits, `-`, `_`) and set `"FileName"` inside it to the new name; OBS must restart
its stream to pick it up. A brand-new profile (new token) instead:

```sh
docker run --rm -v ~/funiel-server-utils/data/broadcast-box:/profiles -e STREAM_PROFILE_PATH=/profiles \
  seaduboi/broadcast-box:v2.1.1 -createNewProfile -streamKey PASSWORD
# then set "IsPublic": false in the new file
```

## Notes

- Oracle's default `/etc/iptables/rules.v4` only allows SSH on `INPUT`. Published Docker ports
  still work because Docker routes them through its own `FORWARD` chains.
- The compose project is named `server` (set in `compose.yaml`), so its network is `server_default`.
- `server.properties` (incl. RCON password) is generated by the `itzg/minecraft-server` image
  and lives in `data/minecraft` (so in the backup), not in git.
