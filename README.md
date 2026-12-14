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
| `elese-christmas` | elese.funiel.com/christmas26 (the bare domain redirects there), a static site. `ghcr.io/funiel/elese-christmas-2026`, built from `funiel/elese-christmas-2026@main` |
| `mc` | Minecraft (Paper), port 25565 tcp/udp |
| `mediamtx` | live.funiel.com (OBS → WHIP → browser), WebRTC media on 50000 tcp/udp |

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
live/                 live.funiel.com: MediaMTX config, and the player page in live/web/
scripts/              deploy.sh (runs on the server), backup.sh / restore.sh (run on the laptop)
data/                 server only, git-ignored: Minecraft worlds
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
- **An app repo** (`radioguessr@tv-mode`, `reddit-scroller@new`, `elese-christmas-2026@main`):
  its `deploy.yml` builds the image on an arm64 runner, pushes it to ghcr.io as `:latest` and
  `:<commit sha>`, then has `deploy.sh` pull and restart just that app. Pull requests only build.

By hand, from the laptop: `ssh funiel@138.2.155.229 funiel-server-utils/scripts/deploy.sh`.

Roll an app back by pinning its `image:` to an older `:<commit sha>` here and pushing (the old
image has to be on the server still, or re-run that commit's workflow in the app repo).

**Adding an app:** a service in `compose.yaml`, a block in the `Caddyfile`, a DNS record, and a
copy of an app repo's `deploy.yml` with the repo's `DEPLOY_SSH_KEY` secret and `DEPLOY_HOST` /
`DEPLOY_KNOWN_HOSTS` variables set (see "CI access"). The first time, push this repo with
`[skip ci]` in the commit message (a full deploy would fail on the app's image, which only the
app's own workflow can pull), then run the app's workflow, then a full deploy (or just
`docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`) so Caddy picks up the site.

## Env vars and secrets

Plain settings go straight into `compose.yaml` under `environment:`.

Secrets are in [`secrets/*.sops.env`](secrets), encrypted with
[sops](https://github.com/getsops/sops) + age, so they are committed like everything else:

```sh
sops secrets/guessr.sops.env     # opens $EDITOR on the decrypted file
git commit -am "..." && git push # deploys it
```

`guessr.sops.env` is shared by both games; `live.sops.env` holds the stream's passwords; `curseforge.sops.env` is for the commented-out
`mc-sunlit`. A new file needs an `env_file: .secrets/<name>.env`
on its service. Values are written `KEY='value'` (single quotes keep `$` and `#` literal).

Two age keys can decrypt (listed in [`.sops.yaml`](.sops.yaml)): the laptop's, in
`~/Library/Application Support/sops/age/keys.txt`, and the server's, in
`~/.config/sops/age/keys.txt`. **Keep a copy of the laptop key in a password manager**: the
server's is in every backup, but with both gone the secrets are too. Adding a key: list it in
`.sops.yaml`, then `sops updatekeys secrets/*.sops.env`.

## CI access

- The server pulls this repo with a read-only deploy key (`~/.ssh/infra_deploy`).
- The workflows reach the server with an SSH key stored as the `DEPLOY_SSH_KEY` secret: one key
  shared by this repo, radioguessr and reddit-scroller, and its own one (`elese-christmas-deploy`)
  for elese-christmas-2026. In `~/.ssh/authorized_keys` each is limited to running `deploy.sh`:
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
| `data.tgz` | the server's `data/` (Minecraft), minus jars/libraries/logs (re-downloaded by the image) |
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
   puts `data/` back into it and starts Caddy, Minecraft and MediaMTX. (Backups from before
   2026-11-29 are in the old Coolify layout and won't work with it.)
3. Follow the steps it prints: DNS, the new IP in a few places, CI's key, and one run of each
   app repo's workflow to bring the apps up.

## Live stream (live.funiel.com)

Low-latency streaming: OBS publishes over WHIP to [MediaMTX](https://github.com/bluenviron/mediamtx),
viewers watch in the browser. Config: [`live/mediamtx.yml`](live/mediamtx.yml) (everything but
WebRTC is off; MediaMTX reloads it when it changes).

**Sessions.** Every stream goes to a session, named by the URL OBS streams to; there's nothing to
set up on the server. OBS streams to `https://live.funiel.com/<session>/whip`, and viewers open
`https://live.funiel.com/<session>` (or `https://live.funiel.com` and type the name in). Names
are letters, numbers, `-` and `_`, up to 64, and case-sensitive. Anyone who knows a session's name
can watch it, so the name is the password: use something unguessable like `movie-night-k7q2x` when
it matters, and a new one to lock out a past audience. Streaming needs the obs password.

OBS (30+): Settings → Stream → Service **WHIP**, Server `https://live.funiel.com/<session>/whip`,
Bearer Token `obs:<obs password>`. Change the session part of the Server for each stream; the
token stays. The password is `MTX_AUTHINTERNALUSERS_0_PASS` in `secrets/live.sops.env`:

```sh
sops decrypt secrets/live.sops.env
```

**OBS must send H.264** (Settings → Output → Streaming → Video Encoder): MediaMTX relays the video
as-is, and most browsers can't play H.265 or AV1 over WebRTC.

The page, [`live/web/index.html`](live/web/index.html) with its script in `app.js`, is a
full-screen player with its own controls (play/pause, mute and volume, picture-in-picture,
fullscreen; keys `k`/space, `m`, `f`, arrows), a "Tap for sound" button since autoplay must start
muted, and screens for picking a session, nothing live yet (it starts playing by itself once the
stream begins), and a stream this browser can't decode. Caddy serves it for `/<session>` and passes
`/<session>/whip` and `/<session>/whep` through to MediaMTX. `?stats` shows a latency overlay,
`?noaudio` plays video only.

## Hardening

- **Containers** (`x-hardened` in `compose.yaml`): no Linux capabilities (Caddy keeps the one for
  ports 80/443), `no-new-privileges`, read-only filesystems, memory limits. The apps and MediaMTX
  run as uid 1000 (elese-christmas as nginx's 101), not root; the app volumes are owned by it.
  Minecraft is left as is: its image starts as root and switches user itself, and autopause needs
  raw network access.
- **Healthchecks** on the apps and Caddy. Deploys wait for them (`up --wait`), so a container
  that doesn't come up healthy fails the workflow.
- **Images float** (`caddy:2`, `mediamtx:1`, Minecraft and the apps on `latest`), so fixes come
  with the next pull: every full deploy pulls the public images, and the Deploy workflow also runs
  every Monday 04:00 UTC for that. The apps' base image (`oven/bun:1`) updates when an app is
  rebuilt, i.e. on its next push.
- **Cloudflare only:** all five sites are proxied by Cloudflare. Caddy drops connections from
  anywhere else, takes the visitor's IP from `CF-Connecting-IP` and passes it to the apps as
  `X-Forwarded-For`. Cloudflare's ranges are in the Caddyfile; they change rarely, but check
  https://www.cloudflare.com/ips/ now and then. Minecraft and WebRTC (port 50000) don't go through
  Cloudflare, so the server's IP isn't secret; this is about not letting anyone bypass Cloudflare
  for the websites.
- **Headers:** HSTS, `nosniff`, `Referrer-Policy`, `X-Frame-Options` everywhere (the last two only
  where the app sets none), and a strict Content-Security-Policy on live.funiel.com (which is why
  its script is a separate `app.js`).

## Notes

- Oracle's default `/etc/iptables/rules.v4` only allows SSH on `INPUT`. Published Docker ports
  still work because Docker routes them through its own `FORWARD` chains.
- The compose project is named `server` (set in `compose.yaml`), so its network is `server_default`.
- `server.properties` (incl. RCON password) is generated by the `itzg/minecraft-server` image
  and lives in `data/minecraft` (so in the backup), not in git.
