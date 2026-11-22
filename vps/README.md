# funiels-vps

Everything needed to rebuild `funiels-vps` (Oracle Cloud free tier, Ubuntu 24.04, aarch64,
`138.2.155.229`) if it disappears.

## What runs there

| Thing | How | Where it's defined |
| --- | --- | --- |
| Minecraft (Paper, `mc`, port 25565 tcp/udp) | plain `docker compose` in `~/docker` | [`docker/compose.yaml`](docker/compose.yaml) |
| Coolify 4.7.6 + Traefik (ports 80/443) | Coolify installer, `/data/coolify` | [`coolify/apps.yaml`](coolify/apps.yaml) |
| radioguessr.funiel.com / tvguessr.funiel.com | Coolify app, `funiel/radioguessr@tv-mode` | `coolify/apps.yaml` |
| reddit-scroller.funiel.com | Coolify app, `funiel/reddit-scroller@new` | `coolify/apps.yaml` |
| coolify.funiel.com | Coolify dashboard | — |
| live.funiel.com (Broadcast Box: OBS → WHIP → browser; WebRTC on 50000 tcp/udp) | `docker compose` in `~/docker`, HTTPS via Coolify's Traefik (labels) | `docker/compose.yaml` |

Minecraft plugins (backed up with the world, not downloaded at boot): Geyser + Floodgate,
ViaVersion, Chunky, DistantHorizonsSupport, spark. `minecraft-speedrun` (WorldEater) and the
other services in `compose.yaml` are commented out but their data is kept.

## What's in git vs. in backups

Git holds config and docs only. Anything with state or secrets comes from `scripts/backup.sh`
into `backups/<timestamp>/` (git-ignored, `chmod 700`):

| File | Contents |
| --- | --- |
| `docker-data.tgz` | `~/docker/minecraft*` minus jars/libraries/logs (re-downloaded by the image), `~/docker/broadcast-box/profiles` |
| `env.tgz` | `~/docker/.env` |
| `volumes/*.tgz` | every Docker volume except coolify-db/redis; SQLite files are `.backup` snapshots |
| `coolify-db.dump` | `pg_dump -Fc` of Coolify's DB (apps, encrypted env vars, domains, GitHub App) |
| `coolify-data.tgz` | `/data/coolify`: `source/.env` (**APP_KEY**), SSH keys, Traefik config + certs |

Without `coolify-data.tgz`'s `APP_KEY` the env vars in the DB dump can't be decrypted. Keep a copy
of a recent backup somewhere off this laptop, too.

## Back up

```sh
vps/scripts/backup.sh                # defaults to funiel@138.2.155.229
vps/scripts/backup.sh user@host      # or another host
```

It only needs SSH as a user in the `docker` group. Minecraft gets `save-off` / `save-all flush`
around the copy (skipped if the server is auto-paused, since it's already saved then).

## Restore onto a new box

1. Create an Ubuntu 24.04 VM (arm64 matches the current one; amd64 works too, images are multi-arch).
   Open ingress for 22, 80, 443 tcp+udp, 25565 tcp+udp, 50000 tcp+udp in the
   cloud firewall / security list.
2. Run:
   ```sh
   vps/scripts/restore.sh ubuntu@NEW_IP backups/<timestamp>
   ```
   This installs Coolify (and Docker), restores volumes, restores Coolify's DB and `/data/coolify`
   (keeping the fresh `.env` but adding the old key as `APP_PREVIOUS_KEYS`), authorizes Coolify's
   old SSH key for root, then restores `~/docker` and starts Minecraft.
3. Point the `funiel.com` DNS records (`coolify`, `radioguessr`, `tvguessr`, `reddit-scroller`,
   `live`, plus whatever you use for Minecraft) at the new IP, and update `NAT_1_TO_1_IP`
   in `docker/compose.yaml`.
4. In Coolify: Servers → validate the server, then redeploy each app. If the GitHub App lost
   access, reinstall it for the two repos.

If the Coolify DB is unusable, install Coolify fresh and recreate the apps from
`coolify/apps.yaml`, then put the app volumes back from `volumes/`.

## Broadcast Box (live.funiel.com)

Low-latency streaming: OBS publishes over WHIP, viewers watch at `https://live.funiel.com`.
The bundled UI is replaced by [`docker/broadcast-box/web/index.html`](docker/broadcast-box/web/index.html):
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
live in `~/docker/broadcast-box/profiles` as `<streamkey>_<token>` files (backed up, not in git).

OBS (30+): Settings → Stream → Service **WHIP**, Server `https://live.funiel.com/api/whip`,
Bearer Token = the part after the last `_` of:

```sh
ssh funiel@138.2.155.229 'ls ~/docker/broadcast-box/profiles'
```

Change the viewer password without touching OBS: rename the file to `<new-password>_<token>`
(letters, digits, `-`, `_`) and set `"FileName"` inside it to the new name; OBS must restart
its stream to pick it up. A brand-new profile (new token) instead:

```sh
docker run --rm -v ~/docker/broadcast-box/profiles:/profiles -e STREAM_PROFILE_PATH=/profiles \
  seaduboi/broadcast-box:v2.1.1 -createNewProfile -streamKey PASSWORD
# then set "IsPublic": false in the new file
```

## Notes

- Oracle's default `/etc/iptables/rules.v4` only allows SSH on `INPUT`. Published Docker ports
  still work because Docker routes them through its own `FORWARD` chains.
- `~/docker` is the compose project `docker`, so its network is `docker_default`.
- `server.properties` (incl. RCON password) is generated by the `itzg/minecraft-server` image
  and lives in the backup, not in git.
