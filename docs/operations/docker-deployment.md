# Deploying Liftr with Docker

Runs the backend and the built web client (PWA) as one container: the server already serves the
client's built assets as a static origin in production (see `docs/reference/environment-variables.md`'s
`LIFTR_CLIENT_DIST`), so there's no separate web container. This guide assumes you already have
Docker and Docker Compose installed, and, per `docs/reference/environment-variables.md`'s note on
`LIFTR_ALLOWED_ORIGINS`, a reverse proxy of your own in front of this for TLS/domain routing; the
container itself only publishes plain HTTP.

## 1. Configure `.env`

```bash
cp .env.example .env
```

There's nothing required to set: every variable in `.env.example` is optional (see the comments
there for what each one does). On first launch you'll set the owner's password directly in the
app; there's no `LIFTR_TOKEN` or other secret to configure beforehand.

## 2. Start it

```bash
docker compose up --build -d
```

First run: watch `docker compose logs -f liftr` for a `bootstrap: seeding ...` line. This seeds the
exercise catalog, the standards and the images into the persistent volume. A later start with
nothing missing logs `bootstrap: nothing to seed, skipping.` and does not use the network.

Once it is up, `curl http://localhost:3001/api/health` returns a JSON object with `ok`, `service`
and `version` (this endpoint is public, no token needed). The web UI is at `http://localhost:3001/`
(or through your reverse proxy, wherever you pointed it). The first visit prompts the owner to set
a password.

## 3. Back up your data

Your data is in the SQLite database `/data/liftr.db`, in the volume mounted at `/data`. Compose
names that volume `<project>_liftr-data`, so use the commands below instead of a volume name. The
exercise images in `/data/images` can be downloaded again and need no backup.

Do not copy `liftr.db` by hand while the server runs: recent writes are in `liftr.db-wal`. The
backup command makes a consistent copy of a running database. It never overwrites a file.

Run the commands in this section in a host shell, in the directory with `docker-compose.yml`.

### Back up

```bash
mkdir -p "$HOME/liftr-backups"
name="liftr-$(date +%Y%m%d-%H%M%S).db"
docker compose exec -T liftr node packages/server/dist/backup.js "/data/backups/$name"
docker compose cp "liftr:/data/backups/$name" "$HOME/liftr-backups/$name" &&
  docker compose exec -T liftr rm "/data/backups/$name"
```

The last command removes the copy in the volume, so backups do not accumulate there. A backup
contains password hashes and sessions: keep it private, and keep a copy on another machine.

### Restore

The restore replaces the current database. All changes made after the backup are lost.

```bash
# The newest backup. To restore an older one, set backup to its path instead.
backup="$(ls -1t "$HOME"/liftr-backups/liftr-*.db | head -n 1)"
docker compose stop liftr
docker compose run --rm --no-deps -T --entrypoint sh liftr -c 'cat > /data/liftr.db.restore && rm -f /data/liftr.db-wal /data/liftr.db-shm && mv /data/liftr.db.restore /data/liftr.db' < "$backup"
docker compose up -d --wait liftr
docker compose exec -T -w /app/packages/db liftr node -e "const D = require('better-sqlite3'); console.log(new D('/data/liftr.db', { readonly: true }).pragma('integrity_check', { simple: true }))"
```

The last command must print `ok`. The restore writes the file from inside a container, so it
belongs to the container user `node` (uid 1000). A file that you copy in with `docker compose cp`
belongs to root, and the server cannot write to it.

### Back up on a schedule

Add this line to the host's crontab (`crontab -e`). Replace `/path/to` and `/home/you`, and create
`/home/you/liftr-backups` first. It runs daily at 03:00 and keeps 14 days. It must stay on one
line, and each `%` must stay escaped as `\%`.

```cron
0 3 * * * f=liftr-$(date +\%Y\%m\%d-\%H\%M\%S).db && docker compose -f /path/to/docker-compose.yml exec -T liftr node packages/server/dist/backup.js /data/backups/$f && docker compose -f /path/to/docker-compose.yml cp liftr:/data/backups/$f /home/you/liftr-backups/$f && docker compose -f /path/to/docker-compose.yml exec -T liftr rm /data/backups/$f && find /home/you/liftr-backups -name 'liftr-*.db' -mtime +14 -delete
```

Test a restore from time to time. A backup that you never restored is not proven.

## 4. Update

```bash
git pull
docker compose up -d --build
```

The container runs the bootstrap step (`packages/ingest/src/bootstrap.ts`) before the server on
every start. Each seed step has its own completion check
([`seedState.ts`](../../packages/ingest/src/seedState.ts)), so a start runs only the missing steps.
After an interrupted or offline start, a later start retries them. Do not delete the volume to
repair an install: that destroys all your data.

The first start after you upgrade from a version without these checks downloads the exercise images
and muscle figures once more. The server starts after the downloads, so a slow network can delay
startup.

If a later start repaired the seed data of an install that already has logged sets, give those sets
their ranks:

```bash
docker compose exec -T liftr node packages/server/dist/recompute.js
```

To download the exercise images again, delete their marker file and restart:

```bash
docker compose exec -T liftr rm -f /data/images/.seeded-images
docker compose restart liftr
```

For the muscle figures, do the same with their marker file:

```bash
docker compose exec -T liftr rm -f /data/images/.seeded-muscles
docker compose restart liftr
```

## Diagnosing problems

Two ways to see what's gone wrong without needing a live terminal on the box every time, neither
requiring a cloud account or a second service to run:

- **In the app itself**: the owner account's Profil page has a "Diagnose" panel showing the last
  100 unexpected server errors (`GET /api/diagnostics/errors`, owner-only).
- **On disk**: the same errors, one JSON line each, at `/data/logs/errors.log` inside the volume.
  The file survives restarts. The database backup does not include it. Read it with
  `docker compose exec -T liftr tail -n 50 /data/logs/errors.log`.
- For routine request logging (not just unexpected errors), `docker compose logs -f liftr` remains
  the way to watch what the server is doing live.

If this instance ever justifies self-hosting a Sentry-compatible service (e.g. GlitchTip), worth
considering only if other projects on the same box would use it too, since running one more
service is a real cost: see the doc comment on
[`packages/server/src/lib/errorReporting.ts`](../../packages/server/src/lib/errorReporting.ts) for
the adapter seam that plugs it in without touching how errors are caught.

## If the container won't start

Check `docker compose logs liftr` first for the actual error: there's no required env var left
that would cause a deliberate startup refusal, so a failure here is a real misconfiguration
(a bad `LIFTR_DB_PATH`/volume mount, a port conflict, etc.), not a missing secret.
