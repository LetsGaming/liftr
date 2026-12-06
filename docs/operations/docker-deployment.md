# Deploying Liftr with Docker

Runs the backend and the built web client (PWA) as one container: the server already serves the
client's built assets as a static origin in production (see `docs/reference/environment-variables.md`'s
`LIFTR_CLIENT_DIST`), so there's no separate web container. This guide assumes you already have
Docker and Docker Compose installed, and, per `docs/reference/environment-variables.md`'s note on
`LIFTR_ALLOWED_ORIGINS`, a reverse proxy of your own in front of this for TLS/domain routing; the
container itself only publishes plain HTTP, and by default only on `127.0.0.1`.

For password reset, recompute, re-ingest, upgrade and rollback, see the
[operator runbook](runbook.md).

**HTTPS is required** for every device other than the server itself. The Android app connects only
to an `https://` address. The web app warns on an `http://` address, and there the browser also
switches off installation and offline use. See [behind a reverse proxy](#behind-a-reverse-proxy).

## 1. Configure `.env`

```bash
cp .env.example .env
```

There's nothing required to set: every variable in `.env.example` is optional (see the comments
there for what each one does). On first launch you'll set the owner's password directly in the
app; there's no token or other secret to configure beforehand.

### Who can connect

Compose publishes the port on `127.0.0.1`, so only programs on the host can connect. A reverse
proxy on the host needs nothing else, and phones and other computers connect through it. A proxy on
another machine needs the port: put this in `.env` and run `docker compose up -d`:

```
LIFTR_HOST_BIND=0.0.0.0
```

The port itself speaks plain HTTP, so do not give its address to phones or browsers.

With a proxy on another machine, the connection from the proxy to Liftr is not encrypted: passwords
and session tokens cross that network as plain text. Use it only on a network that you trust, and
let only the proxy's address reach the port. A `ufw` rule on the Docker host does not do this,
because [Docker publishes ports past it](https://docs.docker.com/engine/network/packet-filtering-firewalls/).
Use a rule in Docker's [`DOCKER-USER` chain](https://docs.docker.com/engine/network/firewall-iptables/)
or a firewall in front of the machine, and check from a third machine that the port does not answer.
Then `LIFTR_TRUST_PROXY` is safe to set.

Older versions published on all interfaces. If you relied on that (LAN access without a proxy, or a
proxy on another machine), set this when you update.

### Behind a reverse proxy

The proxy ends HTTPS and forwards to the port. An nginx example for a proxy on the server machine,
with your own name and certificate paths:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name liftr.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name liftr.example.com;

    ssl_certificate     /etc/letsencrypt/live/liftr.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/liftr.example.com/privkey.pem;

    # Run imports and long GPS routes. The nginx default of 1m is too small.
    client_max_body_size 11m;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Another proxy needs the same things: HTTPS, a request body limit of at least 11 MiB and the
`X-Forwarded-For` header.

The certificate must come from a public certificate authority, such as Let's Encrypt. The Android app
trusts only the certificate authorities that Android ships with: it rejects a self-signed certificate
and one from your own authority, also when you added that authority to the phone. A server that only
your home network can reach still needs a domain name, with a certificate that your proxy or ACME
client gets through the DNS challenge.

#### Name the proxy

The server limits login tries by client address and username: 10 tries in 15 minutes for each
address and username, and 60 in 15 minutes for each address. Behind a proxy, every request seems to
come from the proxy until you name it. Without `LIFTR_TRUST_PROXY` all clients therefore share the
proxy's address, so one attacker can lock a username, for example `owner`, out of new logins with
ten wrong tries, and the whole household shares the 60 tries. The server logs a one-time warning
when it sees an `X-Forwarded-For` header while `LIFTR_TRUST_PROXY` is unset. Set `LIFTR_TRUST_PROXY`
whenever a proxy is in front. Name the proxy:

```
LIFTR_TRUST_PROXY=172.18.0.1
```

Use the address that the server sees, which in Docker is usually not `127.0.0.1`. For a proxy on
the host it is the gateway of the Compose network. To find it, set `LIFTR_LOG_VERBOSE=1`, open the
app through the proxy, and read `remoteAddress` in `docker compose logs liftr`. Then remove
`LIFTR_LOG_VERBOSE` again. The proxy must send `X-Forwarded-For`.

The server believes that header from every address you list. Set it only if clients can reach
Liftr through the proxy alone: with `LIFTR_HOST_BIND=0.0.0.0`, only after a firewall limits the port
to the proxy ([who can connect](#who-can-connect)). Otherwise a client can claim any
address and avoid the per-address limit.

## 2. Start it

```bash
docker compose up --build -d
```

First run: watch `docker compose logs -f liftr` for a `bootstrap: seeding ...` line. This seeds the
exercise catalog, the standards and the images into the persistent volume. A later start with
nothing missing logs `bootstrap: nothing to seed, skipping.` and does not use the network. The
first start of a version with a changed catalog contacts wger (`wger.de`), and GitHub for the photos
of new exercises.

Once it is up, `curl http://localhost:3001/api/health` returns a JSON object with `ok`, `service`
and `version` (this endpoint is public, no token needed). On the server machine the web UI is at
`http://localhost:3001/`. Everywhere else it is the `https://` address of your reverse proxy. The first visit prompts the owner to set
a password and asks for the setup code. While no owner password exists, the server writes the code
to its log at each start:

```bash
docker compose logs liftr | grep "setup code" | tail -n 1
```

The code changes at each restart unless you set `LIFTR_SETUP_CODE` in `.env`.

The owner's username is `owner`. The setup screen does not ask for it, but each later login does.

## 3. Back up your data

Your data is in the SQLite database `/data/liftr.db`, in the volume mounted at `/data`. Compose
names that volume `<project>_liftr-data`, so use the commands below instead of a volume name. The
exercise images in `/data/images` can be downloaded again and need no backup.

Do not copy `liftr.db` by hand while the server runs: recent writes are in `liftr.db-wal`. The
backup command makes a consistent copy of a running database. It never overwrites a file.

Run the commands in this section in a host shell, in the directory with `docker-compose.yml`.

### Back up

```bash
mkdir -p "$HOME/liftr-backups" && chmod 700 "$HOME/liftr-backups" &&
  name="liftr-$(date +%Y%m%d-%H%M%S).db" &&
  docker compose exec -T liftr node packages/server/dist/backup.js "/data/backups/$name" &&
  docker compose cp "liftr:/data/backups/$name" "$HOME/liftr-backups/$name.part" &&
  mv "$HOME/liftr-backups/$name.part" "$HOME/liftr-backups/$name" &&
  docker compose exec -T liftr rm "/data/backups/$name"
```

The copy gets its `.db` name only when it is complete, so a restore never picks a half copy. The
last command removes the copy in the volume, so backups do not accumulate there. A backup contains
password hashes and sessions: keep the directory private, and keep a copy on another machine.

### Copies before a database change

When an update changes the database schema, the first start saves a copy before it changes anything:
`/data/backups/pre-migration-<timestamp>.db` in the volume (without Docker: `backups/` next to the
database file). The server keeps at most 3 of these copies: it removes older ones before it saves a
new one, and removes no other file there. A fresh install and a start without a schema change save nothing. An upgrade from a version before
1.3.0 saves `liftr-before-upgrade-<timestamp>.db` in the same folder instead.

These copies contain password hashes and sessions, like every backup. Protect the volume
accordingly.

The first start after an update that changes the schema and the stored history can write three
full copies (`pre-migration-*`, `liftr-before-repair-*` and `liftr-before-recalculation-*`), and the
schema change itself needs more. Keep free space of about 3 times the database size for the copies
plus 2 times for the change. If a copy cannot be saved, the
log shows a `WARNING` line and the server updates anyway. If the update fails after a copy was saved,
the server removes that copy, logs a `WARNING` line and tries once more without it. So these copies
do not replace your own backups.

To use one, copy it to the host and run the [restore](#restore) block with `backup` set to its path:

```bash
docker compose exec -T liftr ls -l /data/backups
docker compose cp liftr:/data/backups/pre-migration-<timestamp>.db "$HOME/liftr-backups/"
```

The restore block starts the installed version, which changes the restored database again. To stay on
the old schema, install the old version before you start the server.

### Restore

The restore replaces the current database. All changes made after the backup are lost. The previous
database files stay in `/data/pre-restore-<timestamp>/` in the volume.

```bash
# The newest backup by name. To restore another one, set backup to its path instead.
backup="$(ls -1 "$HOME"/liftr-backups/liftr-*.db | sort | tail -n 1)"
test -s "$backup" &&
  docker compose stop liftr &&
  docker compose run --rm --no-deps -T -w /app/packages/db --entrypoint sh liftr -c '
    set -e
    new=/data/liftr.db.restore
    trap "rm -f $new $new-wal $new-shm" EXIT
    cat > "$new"
    node -e "
      const D = require(\"better-sqlite3\");
      const db = new D(process.argv[1], { readonly: true, fileMustExist: true });
      const check = db.pragma(\"integrity_check\", { simple: true });
      const pages = db.pragma(\"page_count\", { simple: true });
      const bytes = pages * db.pragma(\"page_size\", { simple: true });
      const users = db.prepare(\"SELECT 1 FROM sqlite_master WHERE name = ?\").get(\"users\");
      db.close();
      const size = require(\"node:fs\").statSync(process.argv[1]).size;
      if (check !== \"ok\" || !users || size !== bytes) {
        console.error(\"not a complete Liftr database, nothing was replaced\");
        process.exit(1);
      }
    " "$new"
    keep=/data/pre-restore-$(date +%Y%m%d-%H%M%S)
    mkdir "$keep"
    for file in /data/liftr.db /data/liftr.db-wal /data/liftr.db-shm; do
      if [ -e "$file" ]; then cp -p "$file" "$keep/"; fi
    done
    rm -f /data/liftr.db-wal /data/liftr.db-shm
    mv "$new" /data/liftr.db
    echo "previous database kept in $keep"
  ' < "$backup" &&
  docker compose up -d --wait liftr &&
  docker compose exec -T -w /app/packages/db liftr node -e "const D = require('better-sqlite3'); console.log(new D('/data/liftr.db', { readonly: true }).pragma('integrity_check', { simple: true }))"
```

The last command must print `ok`.

Each step runs only if the step before it succeeded:

- If the block prints no `previous database kept in` line, the live database was not replaced. If
  the service was already stopped, it stays stopped. Start it with `docker compose up -d liftr`.
  One exception: if `rm` or `mv` reported the error, roll back before you start the service.
- If a step fails after that line, the database was replaced. Read `docker compose logs liftr`,
  then roll back.

The restore writes the file from inside a container, so it belongs to the container user `node`
(uid 1000). A file that you copy in with `docker compose cp` belongs to root, and the server cannot
write to it.

### Roll back a restore

This puts back the files from the newest `pre-restore-*` directory. To use an older one, set `keep`
to its path.

```bash
docker compose stop liftr &&
  docker compose run --rm --no-deps -T --entrypoint sh liftr -c '
    set -e
    keep="$(ls -d /data/pre-restore-* | sort | tail -n 1)"
    test -s "$keep/liftr.db"
    rm -f /data/liftr.db-wal /data/liftr.db-shm
    cp -p "$keep"/liftr.db* /data/
  ' &&
  docker compose up -d --wait liftr
```

The `pre-restore-*` directories hold complete copies of your data and use space in the volume.
Delete them after you have checked the restored data in the app:

```bash
docker compose exec -T liftr sh -c 'rm -rf /data/pre-restore-*'
```

### Back up on a schedule

Create the backup directory first: `mkdir -p /home/you/liftr-backups && chmod 700
/home/you/liftr-backups`. Then add this line to the host's crontab (`crontab -e`) and replace
`/path/to` and `/home/you`. It runs daily at 03:00 and keeps 14 days. It must stay on one line, and
each `%` must stay escaped as `\%`.

```cron
0 3 * * * f=liftr-$(date +\%Y\%m\%d-\%H\%M\%S).db && docker compose -f /path/to/docker-compose.yml exec -T liftr node packages/server/dist/backup.js /data/backups/$f && docker compose -f /path/to/docker-compose.yml cp liftr:/data/backups/$f /home/you/liftr-backups/$f.part && mv /home/you/liftr-backups/$f.part /home/you/liftr-backups/$f && docker compose -f /path/to/docker-compose.yml exec -T liftr rm /data/backups/$f && find /home/you/liftr-backups -name 'liftr-*.db*' -mtime +14 -delete
```

Cron differs from your login shell:

- Its `PATH` is short. If it does not find `docker`, use the full path from `command -v docker`.
- The user who owns the crontab needs access to Docker.
- A failure is silent unless the host can deliver cron mail. Check regularly that new files appear.

Test a restore from time to time. A backup that you never restored is not proven.

## 4. Update

Note the version that you run now (`git log -1 --format=%h`) and back up first. A rollback needs
both. The [operator runbook](runbook.md#upgrade) has the full upgrade and rollback steps, and says
which seed data an update applies.

```bash
git pull
docker compose up -d --build
```

The first start after 1.11.0 saves a copy of the database as `liftr-before-recalculation-<timestamp>.db`,
recalculates ranks, records and consistency bonuses once after the server listens, and changes some
numbers. See [the one-time recalculation after an update](runbook.md#one-time-recalculation-after-an-update).

The container runs the bootstrap step (`packages/ingest/src/bootstrap.ts`) before the server on
every start. Each seed step has its own completion check
([`seedState.ts`](../../packages/ingest/src/seedState.ts)), so a start runs only the steps that are
missing or that a new catalog version needs. After an interrupted or offline start, a later start
retries them. Do not delete the volume to
repair an install: that destroys all your data.

A start downloads only the exercise images that are missing. The server starts after the downloads,
so the image download stops after a time limit (see `seedState.ts`), and the next start continues.
The muscle figures have no such limit, so a slow network can delay the startup that downloads them.

If a later start repaired the seed data of an install that already has logged sets, give those sets
their ranks:

```bash
docker compose exec -T liftr node packages/server/dist/recompute.js
```

To download missing exercise images again, delete their marker file and restart. To replace an image,
also delete its file in `/data/images/<exercise>/`:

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

- **In the app itself**: the owner account's Profile page has a "Diagnostics" panel showing the last
  100 unexpected server errors (`GET /api/diagnostics/errors`, owner-only).
- **On disk**: the same errors, one JSON line each, at `/data/logs/errors.log` inside the volume.
  The file survives restarts. The database backup does not include it. Read it with
  `docker compose exec -T liftr tail -n 50 /data/logs/errors.log`.
  If the container restarts in a loop, `exec` does not work. Copy the file out with
  `docker compose cp liftr:/data/logs/errors.log .` instead.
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
