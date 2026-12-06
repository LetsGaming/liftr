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
docker compose logs liftr | grep "setup code" | tail -n 1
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
( IFS= read -rsp "New password: " password && echo && docker compose exec -T liftr node packages/server/dist/resetPassword.js --user owner --password "$password" )
```

Paste the line as it is, then type the password at the prompt.

The password needs 8 to 128 characters and must not be a very common one. The reset signs the user
out on every device. The usage message of the tool shows a `pnpm` form: use the command above.

If the login still refuses after many failed tries, wait 15 minutes or run
`docker compose restart liftr`.

## Recompute ranks

Ranks, records and the consistency bonus of each workout are derived from your logged sets, runs and
streak days. Recompute them after you change the standards (see [Re-ingest](#re-ingest)) or after a
start that repaired missing seed data.

```bash
docker compose exec liftr node packages/server/dist/recompute.js
```

It runs the same recalculation as the [one-time run after an update](#one-time-recalculation-after-an-update),
for every user. It saves a copy of the database first (`liftr-before-recalculation-<timestamp>.db`
in `/data/backups`; the first copy and the newest three stay), so a run can remove an older copy. It prints the outcome and exits with a code
other than 0 when anything failed.

Know these effects before you run it:

- Ranks, peaks, rank events and records are derived again from the history that exists, so they can
  go down as well as up. Run ranks and records of a run under 1287 m go.
- Only finished workouts count. A set of a cancelled workout does not.
- Rank decay is not stored. It is applied when a rank is read.
- Stored distances and durations of runs do not change.

## One-time recalculation after an update

The update that carries the rule fixes of rules version 2 recalculates every user's stored ranks,
records and consistency bonus XP once. Numbers change and some go down. It runs in the server
process after the server listens, so the health check does not wait for it. It handles one exercise,
run bucket or user in one transaction at a time and gives the event loop a turn in between, so
requests keep working during it.

What it does, in this order:

1. The start first does its own steps: the catalog update (the bootstrap before the server), the
   repair of stored runs and the dating of stored ranks. The recalculation comes after them.
2. Stops if `app_meta` holds `rulesVersion` = `2`. A new install without history only stores that
   value.
3. Waits when the catalog update of this version is not confirmed (`app_meta.catalogCurrent` is not
   `1`, for example after `catalog update failed`). It changes nothing and the next start tries again.
4. Takes a lease in `app_meta` (`rulesRebuildClaim`), so a second process does not run it too. The
   lease expires after 5 minutes without progress. A process that finds a lease waits for it to
   expire and tries once more. A stop signal gives the lease back.
5. Saves a copy of the database as `/data/backups/liftr-before-recalculation-<timestamp>.db` with a
   separate process, so the server keeps answering. The copy gets its final name only after it was
   opened and checked, and a copy that takes longer than 10 minutes plus 1 minute for each 100 MB is
   stopped and removed. It changes no row when this fails. Only the first copy ever made and the newest
   three are kept, so repeated failures cannot push out the first good copy. Other file names in the
   folder are never touched.
6. Derives ranks, peaks, rank events and records again for every exercise and run bucket that has
   history or stored rows, for every user. History that has no standards, where standards are
   expected, counts as a failed step.
7. Checks the consistency bonus of each finished workout. The day that a workout counted for is not
   stored, so the check takes the UTC date and the days next to it that hold a workout streak day. A
   stored bonus that the streak of any of these days explains was correct when it was given and stays.
   Only a bonus that none of them explains (from the old streak rule) is set to the bonus of the most
   likely day. A workout with no stored bonus keeps none.
8. Stores `rulesVersion` = `2` only when every step succeeded.

A failure is logged (`recalculating one part of the stored history failed`) and the server keeps
running. The next start tries again. Stored distances and durations of runs, and the variety bonus,
do not change.

To see it, read the log:

```bash
docker compose logs liftr | grep -i "recalculat"
```

To see whether it finished, look for `recalculated stored ranks, records and consistency bonuses`.
This build logs that line at warn level, so it shows with the default log level, once for each run,
together with the path of the copy. The Diagnostics page of the app (owner only) and
`GET /api/diagnostics/health` also show it as `recalculation: done`. While it shows `pending`, the
recalculation has not finished: the next start tries again, so restart the server
(`docker compose restart liftr`) and look again. A failure logs
`recalculating one part of the stored history failed`. To undo it, restore the copy. Follow [Restore](docker-deployment.md#restore) with the file
`liftr-before-recalculation-<timestamp>.db` instead of a dated backup. The old file has no
`rulesVersion`, so the next start recalculates again.

## Re-ingest

What an update brings to an existing install by itself:

| Data | What an update does by itself |
|---|---|
| Running, walking and hiking standards | The server applies them at each start and recomputes those ranks if they changed. |
| Exercise catalog and strength standards | The first start of a new catalog version adds and changes them. Stored ranks are not recalculated by this, but run `recompute.js` to apply them. |
| Exercise images | Missing files are downloaded until the first complete download, and again when an update adds exercises. |
| Muscle figures | Downloaded only until the first complete download. |

The catalog update never writes to a custom exercise, also not to one that has the same short name
as a new catalog exercise: that catalog exercise is then left out. It never removes an exercise. An
exercise that is no longer in the catalog stays as it is. If the update fails, the server starts with
the old catalog, the log says `catalog update failed`, and the next start tries again. If wger did not
answer, the update is applied without its equipment data, and later starts ask wger again until it
answers.

Always give one of the flags below. **Do not run the tool without a flag, with `--all` or with
`--catalog`.** The catalog step changes the database and then fails, because it also writes language
files and the container is read-only. A misspelled flag does nothing and still prints `done.`.

To write the strength standards of the installed version again, for example after you changed rows by
hand, and then recompute:

```bash
docker compose exec liftr node packages/ingest/dist/index.js --standards
docker compose exec liftr node packages/server/dist/recompute.js
```

Warnings for `plank` and `side-plank` are normal: they have no standard. An exercise that the output
reports as `not found` is not installed, for example because the catalog update failed. A restart
tries it again.

Write the running standards again (a server start does this too):

```bash
docker compose exec liftr node packages/ingest/dist/index.js --run-standards
```

Download missing exercise images, or all muscle figures again. Both need internet access. To replace an
exercise image, first delete its file in `/data/images/<exercise>/`:

```bash
docker compose exec liftr node packages/ingest/dist/index.js --images
docker compose exec liftr node packages/ingest/dist/index.js --muscles
```

`--images` can print `done.` when some downloads failed. A line that starts with `!` names an
exercise with a missing image.

## Upgrade

1. Read the [CHANGELOG](../../CHANGELOG.md) for every version that is new to you. Some changes need
   a new setting in `.env`, for example `LIFTR_HOST_BIND` or `LIFTR_TRUST_PROXY`.
2. Check the free disk space. The first start can write three full copies of the database, so keep
   about 3 times the database size free for the copies plus 2 times for the schema change. See
   [Copies before a database change](docker-deployment.md#copies-before-a-database-change).
3. Write down the version that you run now. You need it for a rollback:

   ```bash
   git log -1 --format=%h
   ```

   If you already ran `git pull`, this shows the new version. If you did not build it yet,
   `curl http://localhost:3001/api/health` shows the running version (from 1.8.0 on), and its tag is
   `v<version>`. If you run a build between two releases, built the new version already, or see no
   version, find the commit from before the pull in `git reflog`.

4. Make a backup with the [Back up](docker-deployment.md#back-up) block. Versions before 1.9.3 have
   no backup tool. If `docker compose exec -T liftr ls packages/server/dist/backup.js` reports no
   such file, use the block [below](#back-up-a-version-before-193) instead.

   Then, in the same shell, print the name of the backup and keep a copy that the scheduled job does
   not delete:

   ```bash
   test -f "$HOME/liftr-backups/$name" &&
     echo "$name" &&
     mkdir -p "$HOME/liftr-copies" && chmod 700 "$HOME/liftr-copies" &&
     cp "$HOME/liftr-backups/$name" "$HOME/liftr-copies/"
   ```

   Write down the name. A rollback needs this file.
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
   Then open the app and look at your data. Update the server first, then the app on every phone.

### Back up a version before 1.9.3

This builds the new image and uses its backup tool on the database. The old server keeps running.
Then do the rest of step 4 (print and copy the name) and continue with step 5.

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
changes made since then are undone. Do not use any backup that was made after the upgrade, also not
one from the scheduled job: it holds the changed database.

**Releases up to 1.10.0 publish the port on all network interfaces and ask for no setup code.** Check
your firewall before you start one of them.

Versions before 1.9.3 have no `backup.js`. After a rollback to one of them, the
[Back up](docker-deployment.md#back-up) block and the scheduled backup job fail. Cron can fail
silently.

1. Choose the database. Use your backup from step 4 of the upgrade, in `$HOME/liftr-copies`. If you
   have none, use a copy that the server saved at the time of the upgrade, and copy it to the host
   (see [Database copies in the volume](#database-copies-in-the-volume)):

   - For an old version from 1.3.0 on: the `pre-migration-*` copy.
   - For an old version before 1.3.0: the `liftr-before-upgrade-*.db` file. Never use a
     `pre-migration-*` copy there.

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

   **Read this before step 4.** The live database is still the new one. The failure advice below the
   Restore block, and its "Roll back a restore" section, can start the old version on it. During a
   rollback:

   - Do not follow that advice or "Roll back a restore".
   - Do not run `docker compose up` yourself.
   - If the block fails, correct the cause and run the whole block again.

   To give up instead and return to the new version, first check what the runs of this rollback did:

   - No run printed `previous database kept in`, and no run failed at `rm` or `mv`. The database is
     unchanged:

     ```bash
     git checkout master && docker compose up -d --build
     ```

   - Otherwise, build the new version without starting it:

     ```bash
     git checkout master && docker compose build
     ```

     Then run [Roll back a restore](docker-deployment.md#roll-back-a-restore) with its `keep=` line
     replaced by `keep=/data/pre-restore-<timestamp>`. Use the directory of the **first** run of
     this rollback that printed `previous database kept in` (the line names it) or failed at `rm` or
     `mv`. Later directories hold other data. A directory from a run that failed before that can be
     incomplete. To list them:

     ```bash
     docker compose run --rm --no-deps -T --entrypoint sh liftr -c 'ls -ld /data/pre-restore-*'
     ```

4. Run the [Restore](docker-deployment.md#restore) block from your copy of the guide. Replace its
   `backup=` line with the path of the database from step 1, for example:

   ```bash
   backup="$HOME/liftr-copies/liftr-<date>-<time>.db"
   ```

   The block starts the old version.

To update again later, first write down the version that you run now:

```bash
git log -1 --format=%h
```

Then run `git checkout master` and follow [Upgrade](#upgrade). Use this value for its step 3: after
the checkout, git no longer shows it.

## Database copies in the volume

The server and the backup tool write to `/data/backups`:

| File | When | Removed by the server |
|---|---|---|
| `pre-migration-<timestamp>.db` | Before an update changes the database schema | Yes, it keeps at most 3 |
| `liftr-before-upgrade-<timestamp>.db` | Before the upgrade of a database from before 1.3.0 | No |
| `liftr-before-repair-<timestamp>.db` | Before a start repairs stored runs | No |
| `liftr-before-recalculation-<timestamp>.db` | Before the one-time recalculation of ranks, records and bonus XP, and before each `recompute.js` run | Yes, it keeps the first copy and the newest 3 |
| `liftr-<timestamp>.db` | A run of `backup.js` without a target | No |

Timestamps in the names in this table are UTC. The backup blocks and the scheduled job name their
files with the local time of the host.

**All of these hold password hashes and sessions.** Protect them like the database, and keep every
folder with copies private. List them, and copy one to the host:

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
- You can first copy the backup folder to a private folder on another disk. This works while the
  container restarts:

  ```bash
  mkdir -p <directory-on-another-disk> && chmod 700 <directory-on-another-disk> &&
    docker compose cp liftr:/data/backups <directory-on-another-disk>/
  ```

Then start again and check that the service becomes `healthy`:

```bash
docker compose restart liftr
docker compose ps
```
