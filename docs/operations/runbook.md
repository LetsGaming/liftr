# Operator runbook

Admin tasks for a Docker Compose install. For the first deployment, backups and restore, see
[docker-deployment.md](docker-deployment.md).

Run every command in a host shell (bash), in the directory with `docker-compose.yml`.

The image has no `pnpm`, `npm`, `tsx` or TypeScript sources. Run each admin tool as built
JavaScript:

```bash
docker compose exec liftr node packages/<package>/dist/<file>.js
```

`exec` needs a running container. The `pnpm` forms in other docs are for development only.

## First-time setup

The first visit to a new server asks for a setup code and a new password. Read the code from the
log:

```bash
docker compose logs liftr | grep "setup code"
```

The server logs the code at each start until the owner password is set. A restart makes a new code,
unless you set `LIFTR_SETUP_CODE` in `.env` (12 to 128 characters).

The setup screen does not ask for a username. The owner's username is `owner`. Enter it when you
log in later. The owner can change it in the app.

## Reset a password

List the usernames:

```bash
docker compose exec -T -w /app/packages/db liftr node -e "const D = require('better-sqlite3'); console.log(new D('/data/liftr.db', { readonly: true }).prepare('SELECT username, role FROM users').all())"
```

Set a new password. Replace `owner` for another user. This form keeps the password out of your shell
history. Other users of the host can still see it in the process list while the command runs.

```bash
read -rsp "New password: " password && echo &&
  docker compose exec -T liftr node packages/server/dist/resetPassword.js --user owner --password "$password"
unset password
```

The password needs 8 to 128 characters and must not be a very common one. The reset signs the user
out on every device. The usage message of the tool shows a `pnpm` form: use the command above.

If the login still refuses after many failed tries, wait 15 minutes or run
`docker compose restart liftr`.

## Recompute ranks

Ranks and records are derived from your logged sets and runs. Recompute them after you change the
standards (see [Re-ingest](#re-ingest)) or after a start that repaired missing seed data.

[Back up](docker-deployment.md#back-up) first. Then run:

```bash
docker compose exec liftr node packages/server/dist/recompute.js
```

It prints how many strength and cardio ranks it updated and skipped. It covers every user.

Know these effects before you run it:

- The current rank of an exercise or activity that was not trained for a long time can drop (rank
  decay). XP and level follow the current ranks, so they can change too. A peak rank does not drop.
- It does not apply the plausibility check. A set or run that the app held back as implausible can
  become a rank or a record.
- It adds records, but removes none.

## Re-ingest

An update does not bring all new seed data to an existing install:

| Data | What an update does by itself |
|---|---|
| Running, walking and hiking standards | The server applies them at each start and recomputes those ranks if they changed. |
| Strength standards | A start fills only exercises that have none. Changed values stay old until you run `--standards`. |
| Exercise catalog (new or changed exercises) | Nothing. There is no supported way to apply them yet. |
| Exercise images and muscle figures | Downloaded only until the first complete download. |

Always give one of the flags below. **Do not run the tool without a flag, with `--all` or with
`--catalog`.** The catalog step changes the database and then fails, because it also writes language
files and the container is read-only. A misspelled flag does nothing and still prints `done.`.

Apply the strength standards of the installed version, then recompute:

```bash
docker compose exec liftr node packages/ingest/dist/index.js --standards
docker compose exec liftr node packages/server/dist/recompute.js
```

Warnings for `plank` and `side-plank` are normal: they have no standard. An exercise that the output
reports as `not found` is new in the catalog. Do not follow the hint to run `--catalog`.

Write the running standards again (a server start does this too):

```bash
docker compose exec liftr node packages/ingest/dist/index.js --run-standards
```

Download the exercise images or the muscle figures again. Both need internet access:

```bash
docker compose exec liftr node packages/ingest/dist/index.js --images
docker compose exec liftr node packages/ingest/dist/index.js --muscles
```

`--images` can print `done.` when some downloads failed. A line that starts with `!` names an
exercise with a missing image.

## Upgrade

1. Read the [CHANGELOG](../../CHANGELOG.md) for every version that is new to you. Some changes need
   a new setting in `.env`, for example `LIFTR_HOST_BIND` or `LIFTR_TRUST_PROXY`.
2. Check the free disk space. See
   [Copies before a database change](docker-deployment.md#copies-before-a-database-change).
3. Write down the version that you run now. You need it for a rollback:

   ```bash
   git log -1 --format=%h
   ```

4. Make a backup with the [Back up](docker-deployment.md#back-up) block. Versions before 1.9.3 have
   no backup tool. If `docker compose exec -T liftr ls packages/server/dist/backup.js` reports no
   such file, use the block [below](#back-up-a-version-before-193) instead.
5. Update and start:

   ```bash
   git pull && docker compose up -d --build
   ```

6. Check the result:

   ```bash
   docker compose logs liftr
   docker compose ps
   ```

   `docker compose ps` must show the service as `healthy`. The first start can take some minutes.
   Then open the app and look at your data. Update the app on your phones too.

### Back up a version before 1.9.3

This builds the new image and uses its backup tool on the database. The old server keeps running.
Then continue with step 5.

```bash
git pull && docker compose build &&
  mkdir -p "$HOME/liftr-backups" && chmod 700 "$HOME/liftr-backups" &&
  name="liftr-$(date +%Y%m%d-%H%M%S).db" &&
  docker compose run --rm --no-deps -T --entrypoint node liftr packages/server/dist/backup.js "/data/backups/$name" &&
  docker compose cp "liftr:/data/backups/$name" "$HOME/liftr-backups/$name.part" &&
  mv "$HOME/liftr-backups/$name.part" "$HOME/liftr-backups/$name" &&
  docker compose exec -T liftr rm "/data/backups/$name"
```

## Roll back an upgrade

A rollback needs two things: the old version and a database from before the upgrade. Do not start an
old version on a database that a newer version changed. The old version does not detect this.

**All data entered after the backup is lost**, also entries that phones synced since then. Password
changes made since then are undone.

1. Choose the database. Use your backup from step 4 of the upgrade. If you have none, use the
   `pre-migration-*` copy from the time of the upgrade (see
   [Database copies in the volume](#database-copies-in-the-volume)).
2. Keep a copy of the current guides, because the old version has older ones:

   ```bash
   mkdir -p "$HOME/liftr-copies" && chmod 700 "$HOME/liftr-copies" &&
     cp docs/operations/runbook.md docs/operations/docker-deployment.md "$HOME/liftr-copies/"
   ```

3. Stop the server, check out the old version and build it. Replace `<old-version>` with the value
   from step 3 of the upgrade, or with a release tag such as `v1.10.0`:

   ```bash
   docker compose stop liftr &&
     git checkout <old-version> &&
     docker compose build
   ```

4. Run the [Restore](docker-deployment.md#restore) block from your copy of the guide. Replace its
   `backup=` line with the path of the database from step 1. The block starts the old version.

Releases up to 1.10.0 publish the port on all network interfaces and ask for no setup code. Check
your firewall before you roll back to one of them.

To update again later, run `git checkout master` and then follow [Upgrade](#upgrade).

## Database copies in the volume

The server and the backup tool write to `/data/backups`:

| File | When | Removed by the server |
|---|---|---|
| `pre-migration-<timestamp>.db` | Before an update changes the database schema | Yes, it keeps at most 3 |
| `liftr-before-upgrade-<timestamp>.db` | Before the upgrade of a database from before 1.3.0 | No |
| `liftr-before-repair-<timestamp>.db` | Before a start repairs stored runs | No |
| `liftr-<timestamp>.db` | A run of `backup.js` without a target | No |

**All of these hold password hashes and sessions.** Protect them like the database. List them, and
copy one to the host:

```bash
docker compose exec -T liftr ls -l /data/backups
mkdir -p "$HOME/liftr-copies" && chmod 700 "$HOME/liftr-copies" &&
  docker compose cp liftr:/data/backups/<file> "$HOME/liftr-copies/"
```

Do not put the `liftr-before-*` files into `$HOME/liftr-backups`. The restore block takes the last
`liftr-*.db` file by name there, and these names sort after your dated backups. The scheduled backup
job also deletes old files of that name.

## Disk full after an upgrade from before 1.3.0

The upgrade of such a database first saves `liftr-before-upgrade-<timestamp>.db` and keeps it. On a
nearly full disk, a later step of the same update can then fail, at this start and at every later
one. The container restarts in a loop, and the log shows an error such as
`database or disk is full`:

```bash
docker compose logs --tail 50 liftr
```

**Do not delete `liftr-before-upgrade-*.db` until the server has started successfully.** It is the
copy of your data from before the upgrade.

Free space on the disk that holds the Docker data instead:

```bash
df -h
docker system df
docker compose run --rm --no-deps -T --entrypoint sh liftr -c 'du -sh /data/*'
```

- Delete files on the host that you no longer need.
- `docker image prune` removes dangling images, and `docker builder prune` removes the build cache.
  Do not prune volumes: your data is in one.
- You can first copy the backup folder to another disk or machine. This works while the container
  restarts: `docker compose cp liftr:/data/backups <directory-on-another-disk>`.

Then start again and check that the service becomes `healthy`:

```bash
docker compose restart liftr
docker compose ps
```
