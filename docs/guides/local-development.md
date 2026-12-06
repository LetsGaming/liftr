# Local development

How to get Liftr running on your own machine for development.

## Prerequisites

- **Node.js >= 22.22.2**: the exact constraint lives in the root [`package.json`](../../package.json)'s
  `engines` field; anything older isn't supported. CI and the Docker image use Node 26, the
  current LTS line. The test tools also reject 23, 25 and 24 releases before 24.15.
- **pnpm**: this is a pnpm monorepo (workspaces under `packages/*`). If you don't have it,
  install it however you normally manage Node tooling (`corepack enable`, a global install, etc).

No other services are required. There's no external database, no Docker Compose stack, nothing to
sign up for: Liftr's whole backing store is a single SQLite file (see
[SQLite database](#sqlite-database--migrations) below).

## Install

```bash
pnpm install
```

Installs dependencies for every workspace package (`client`, `server`, `db`, `shared`, `ingest`)
in one pass.

## Run it

```bash
pnpm dev
```

This is the one command you need. Per the root `package.json`'s `dev` script, it does two things
in sequence:

1. **`pnpm bootstrap`** first (see [Bootstrap: first-run data seeding](#bootstrap-first-run-data-seeding)
   below): makes sure the database exists, is migrated, and has the exercise catalog loaded.
2. Then starts the Fastify API and the Vue client **together**, via `concurrently`:
   - `@liftr/server dev` → `tsx watch src/index.ts`, the API on `http://localhost:3001`
     (default `PORT`, see [`packages/server/src/env.ts`](../../packages/server/src/env.ts))
   - `@liftr/client dev` → `vite`, the client dev server on Vite's default port (`5173`)

Open the client's dev URL in your browser; that's the app.

### How the client talks to the server in dev

The client doesn't hardcode the API's origin. Vite's dev server proxies requests for it, per
[`packages/client/vite.config.ts`](../../packages/client/vite.config.ts)'s `server.proxy` block:

```ts
server: {
  proxy: {
    "/api": "http://localhost:3001",
    "/images": "http://localhost:3001",
  },
},
```

Any request the client makes to `/api/...` or `/images/...` is transparently forwarded to the
Fastify server on port 3001. This means the client code never needs to know the server's address
(in dev or in production, where the server serves the built client directly: see
`clientDistDir` in `env.ts`), and there's no CORS dance to worry about locally.

## Isolated dev sessions & mock data

`pnpm dev` above is the single-instance flow: one server, one client, one `data/liftr.db`. If you
want an isolated backend + dashboard pair on its own ports with its own disposable database (useful
for multiple agents/people working in the same checkout at once, or for trying something risky
without touching your main dev database), use the two scripts under `scripts/` instead:

```bash
node scripts/dev-up.mjs --id my-session     # start
node scripts/dev-down.mjs --id my-session   # stop + clean up when done
```

`dev-up.mjs`:

1. Picks two free ports and starts the server (`PORT`, `LIFTR_DB_PATH` pointed at
   `data/agent-<id>/liftr.db`) and the client dev server (`BACKEND_PORT` env var, which
   `vite.config.ts`'s proxy target reads, so it talks to *this* session's backend instead of the
   default `:3001`). The seed sets the owner's password (the dev-only constants in
   [`scripts/lib/devOwner.mjs`](../../scripts/lib/devOwner.mjs)), and `dev-up.mjs` logs itself in as
   that owner: the printed dashboard URL is already signed in and goes straight to the seeded
   content. Pass `--loggedout` to get a plain URL that lands on the login screen. The script also
   prints the login credentials, for a second device or tab.
2. Ingests the exercise catalog *and* the running-standards table into that fresh database
   (`tools/catalog/curated.yaml`, plus `ingestRunStandards`'s `run_standards` table, covering run,
   walk, and hike thresholds):
   always, since a new database starts empty and running rank/PR recompute has nothing to resolve
   against without it. Catalog *images* are the one part of this that's shared, not per-session:
   they're static, network-fetched, and identical across every session, so they live in the
   ordinary `data/images/` dir (same one `pnpm dev`'s bootstrap uses) and are only fetched once per
   machine, the first session that needs them.
3. Steps 2–4 below (catalog ingest + mock-data seed) are the slow part of this script, and their
   output is fully determined by code/schema/catalog state, not by which session runs it: so
   `dev-up.mjs` also maintains a **seed cache**: a content hash over the schema/migrations, ingest
   code, seed script, and catalog data, keyed to a previously-seeded database snapshot under the
   shared `data/.devcache/seed-db/` dir. On a cache hit, it copies that snapshot straight into this
   session's own private `data/agent-<id>/liftr.db` instead of re-running catalog ingest and the
   full mock-data seed: the cache is read-only from a session's point of view, and every session
   still gets its own private, freely-mutable copy of the file, so this never couples one session's
   database to another's. The cache is **not** date-scoped: a cached database's mock-data
   timestamps (e.g. "last workout") stay fixed at whenever it was built, since these scripts'
   concern is isolation between sessions, not wall-clock freshness of the mock data. Pass `--fresh`
   to bypass the cache for a specific run (it still repopulates the cache afterward) when you
   specifically need today-relative timestamps.
4. Seeds realistic mock data via `scripts/seed-mock-data.ts`: an onboarded profile, owned
   equipment + gym/plate setup, a bodyweight trend, a custom exercise, three routines (one with a
   mesocycle), and ~4 weeks of finished workouts, fed through the real sync pipeline
   (`applySyncBatch`) so ranks, PRs, streaks, and XP are all correctly derived rather than
   hand-computed. Plus a short GPS-tracked run history: three 5k-category runs at varied paces on
   different days (corroborating a 5k rank) and one 8 km run that's off any category's exact
   distance, exercising the Riegel-adjustment path onto the 10k category: each pushed through the
   same plausibility-gate → rank-recompute pipeline a real GPX import uses, plus one manually
   logged run (no route/HR/elevation, matching the real manual-entry contract, and: since a
   manual run has no GPS points to rank-eligibility-check against: XP-only, no rank chip). So both
   what a run can and can't show, rank-wise, are covered, not just the GPS happy path. Also two
   planned routes, written straight through `plannedRouteRepository` (never via the OpenRouteService
   adapter, so this stays fully offline): Tempelhof-Runde with full ORS-style geometry, and a second
   left as an unresolved straight-line fallback: the manual run above is linked back to the first.

`dev-down.mjs --id my-session` stops exactly the two processes that id's `dev-up.mjs` started (by
recorded PID, never a broad kill) and deletes `data/agent-<id>/` + `logs/agent-<id>/`: never the
shared `data/images/` cache, never the shared `data/.devcache/seed-db/` seed cache, and never
another session's `--id`.

Session state (PIDs, ports, paths) is recorded in `data/agent-<id>/dev-session.json` while a
session is up.

## Android emulator sessions

The Android counterparts of the two scripts run the real debug APK on an emulator, against the same
kind of isolated session:

```bash
node scripts/android-dev-up.mjs --id my-session     # start
node scripts/android-dev-down.mjs --id my-session   # stop + clean up when done
```

Use them for what a browser cannot show: the WebView, safe areas and the display cutout, the back
button, the lock screen, permissions, GPS, notifications and network changes.

You need Node.js as above, a JDK for the Android build (`JAVA_HOME`), and an Android SDK named by
`ANDROID_HOME` or `ANDROID_SDK_ROOT` with `platform-tools`, `emulator`, `cmdline-tools/latest`, the
platform the app targets, and one system image (`system-images;android-<api>;google_apis;<abi>`).
Hardware acceleration must work (`emulator -accel-check`). Android Studio is not needed.

`android-dev-up.mjs` does the following:

1. Starts the same backend, seeded database and dashboard as `dev-up.mjs` (shared code in
   [`scripts/lib/devSession.mjs`](../../scripts/lib/devSession.mjs)), with the same session file.
2. Builds the debug APK. One build runs at a time, because all sessions share the Android project.
   The live-reload address goes only into the generated, gitignored runtime config, which is put
   back after the build, as are the tracked Gradle files that `cap sync` regenerates.
3. Creates the AVD `liftr-<id>` in `data/agent-<id>/avd/` and starts it on a free console port. Your
   own AVDs live elsewhere and are never touched.
4. Installs the app, then stores the server address and the owner's token in it through the WebView
   DevTools protocol. The app has no code for this. `--loggedout` stores the address only.

| Flag | Effect |
|---|---|
| `--bundled` | A self-contained debug APK instead of live reload, for release-like testing |
| `--headless` | No emulator window and no audio |
| `--loggedout` | The app starts on the login screen |
| `--grant-permissions` | Installs with every runtime permission granted. By default the app asks, as on a real device |
| `--fresh`, `--verbose` | As for `dev-up.mjs` |
| `--api <level>` | System image API level (default: the app's target level, else the newest installed) |
| `--device <id>` | Device profile from `avdmanager list device -c` (default `pixel_6`) |

The app reaches the host through `adb reverse`, so both servers are `http://localhost:<port>` on the
device too. This keeps the WebView in a secure context, lets the bundled app's `https` page call the
server, and needs no port open on your network. The app allows cleartext traffic to these two
loopback names only, `localhost` and `127.0.0.1`, so `10.0.2.2` and other machines need `https`.

The script prints the commands for back, lock, unlock, GPS and the WebView inspector
(`chrome://inspect`). [`scripts/android-dev.mjs`](../../scripts/android-dev.mjs) covers the rest:

```bash
node scripts/android-dev.mjs --id my-session screenshot shot.png
node scripts/android-dev.mjs --id my-session logcat        # -d dumps and exits
node scripts/android-dev.mjs --id my-session offline       # radios off, server unreachable
node scripts/android-dev.mjs --id my-session online
```

Switching the radios off alone does not cut `adb reverse`, so use `offline` to test offline behavior.
On a Play Store system image, which has no root, connections that are already open last until they
idle out.

A process is stopped only when it proves to be this session's: the emulator by its AVD directory and
command line, the backend and dashboard by their start time. `dev-down.mjs` applies the same rule.
Otherwise the script says so and leaves the process running. The helper commands refuse to act on a
serial that another emulator holds.

To test the live-run recorder, start a run in the app, lock the screen, and feed positions with
`adb -s <serial> emu geo fix <longitude> <latitude>`, about one a second. On a debuggable build you
can look at the recording and the service:

```bash
adb -s <serial> shell run-as dev.liftr.app sh -c "wc -l no_backup/liverun/*.jsonl"
adb -s <serial> shell dumpsys activity services dev.liftr.app
adb -s <serial> shell dumpsys power | grep liftr:run-recorder
```

`dumpsys deviceidle force-idle` forces Doze. An emulator cannot show what a phone vendor's battery
saver does, so a change to the recorder also needs a long screen-off run on real phones.

To try the in-app update (ADR 0016) you need two debug APKs with different version codes and a way
to offer the newer one:

1. Start the session with `--bundled` (the updated APK must carry its web files), and set
   `LIFTR_DEV_RELEASE_FILE` in the environment of `android-dev-up.mjs` to a path inside
   `data/agent-<id>/`. The session's server then answers `GET /api/app-release` with that JSON file
   (the same shape as the real answer, with `apkUrl`, `apkDigest` and `apkSize`) instead of asking
   GitHub. The server honours it only when `NODE_ENV` is exactly `development` or `test`; the dev session scripts start their backend with `development`. The file is read at
   every request, so you can change it while the session runs.
2. Build the newer APK with a higher version: `./gradlew assembleDebug -PversionName=1.99.0
   -PversionCode=3` in `packages/client/android` (the session built version code 1). Every debug
   build is signed with the same debug key, so the signer check passes.
3. Serve it from the host (any static server that answers `Range` requests) and make it reachable
   with `adb -s <serial> reverse tcp:<port> tcp:<port>`. A debuggable build accepts the address
   `http://localhost:<port>/liftr-1.99.0.apk` for this; a release build accepts only the GitHub
   asset address. The digest in the file is the SHA-256 of that APK.

`android-dev-down.mjs` stops the emulator through its console (or its recorded process id), stops the
backend and dashboard, and deletes the session's data, logs and AVD. The adb server and the
emulator's `netsimd` helper are shared by all emulators and stay running. A failed
`android-dev-up.mjs` cleans up after itself, and running it again with the same id cleans that id
first.

## Bootstrap: first-run data seeding

`pnpm bootstrap` (`packages/ingest/src/bootstrap.ts`) is what turns an empty checkout into a
working instance. It:

1. Opens the SQLite db (creating the file if needed) and runs migrations
   (`runMigrations`, from `@liftr/db`).
2. Checks each seed step on its own (`pendingSeedSteps` in
   [`packages/ingest/src/seedState.ts`](../../packages/ingest/src/seedState.ts)) and runs only the
   missing ones:
   - **Exercise catalog and strength standards** (`tools/catalog/curated.yaml`): when the db has
     no catalog exercise, or `app_meta.catalogVersion` differs from the hash of the installed
     sources ([`catalogUpdate.ts`](../../packages/ingest/src/catalogUpdate.ts)). One transaction
     upserts the exercises, their muscle tags and standards and records the hash. It removes no
     exercise and writes to no custom exercise. New exercises also bring back the photo step. If
     wger did not answer, later starts ask it again and write the catalog once more when it does.
   - **Missing strength standards**: otherwise, for the exercises in the db that miss the
     thresholds of a sex. Other exercises keep their rows.
   - **Running standards** (`ingestRunStandards`): when the table is empty. Without them every
     running rank/PR recompute silently returns nothing. The server resyncs outdated rows at boot.
   - **Exercise photos** and **muscle-map assets**: until the marker file `.seeded-images` or
     `.seeded-muscles` exists in the images directory. A network error, HTTP 429 or 5xx is logged,
     does not fail bootstrap, and is retried at the next start. A photo that answers 404 is not.
     Photos that are there are not downloaded again, and the photo step has a time limit.

   With nothing missing, it logs `bootstrap: nothing to seed, skipping.` and exits. A failed
   catalog update of a db that already has a catalog is logged, changes nothing and is retried at
   the next start. A failure of the first catalog seed or of either other standards step fails
   bootstrap.

The very first `pnpm dev` you run will take noticeably longer (it's doing a real ingest, including
some network fetches for images). Every run after that is fast, because no step is pending.
Bootstrap does not regenerate the exercise-name i18n files: `pnpm ingest --catalog` does that.

You generally never need to run `pnpm bootstrap` by hand: `pnpm dev` already does it. You would
run the underlying ingest steps manually if you're actively editing the exercise catalog itself;
see [adding-an-exercise.md](./adding-an-exercise.md).

## SQLite database & migrations

- **Location**: `data/liftr.db` at the repo root by default (`LIFTR_DB_PATH` env var overrides
  this: see `packages/server/src/env.ts` and `packages/ingest/src/bootstrap.ts`/`index.ts` for
  where it's read). Images live alongside it under `data/images/` (`LIFTR_IMAGES_DIR`).
- **Schema source of truth**: [`packages/db/src/schema.ts`](../../packages/db/src/schema.ts)
  (Drizzle ORM). Migration files live in `packages/db/drizzle/`.
- **`pnpm db:migrate`** (`packages/db` → `tsx src/migrate.ts`): applies any pending migrations to
  the db at `LIFTR_DB_PATH` (or the same `../../data/liftr.db` default). You rarely need this by
  hand in dev: migrations already run automatically on server boot (wired into `buildApp()`) and
  again at the start of `pnpm bootstrap`/`pnpm dev`. It's useful if you want to migrate a db
  without also starting the server, e.g. before running `pnpm db:generate` again or when scripting
  something against the db directly.
- **`pnpm db:generate`** (`packages/db` → `drizzle-kit generate`): you need this only when you've
  **changed `schema.ts` yourself**. It diffs the schema against the existing migrations and writes
  a new SQL migration file into `packages/db/drizzle/`. Review the generated SQL before committing
  it, then run `pnpm db:migrate` (or just restart the server/`pnpm dev`) to apply it.

If you ever want a truly clean slate, delete `data/` and re-run `pnpm dev`: bootstrap will detect
the empty `exercises` table and re-seed everything from scratch (see the bootstrap section above).

## Resetting a forgotten password

There's no email/SMTP in this app, so a forgotten password is recovered via a host-side script,
not a web flow:

```bash
pnpm reset-password -- --user owner --password 'a new passphrase'
```

This is the development form. For a Docker install, see the
[operator runbook](../operations/runbook.md#reset-a-password).

(`packages/server/src/resetPassword.ts`, run against `LIFTR_DB_PATH`/`env.ts`'s default like every
other script here.) It hashes the new password and signs that user out everywhere: every existing
session for them is deleted, in case the reset was needed because a session leaked. See
[SECURITY.md#auth-model](../SECURITY.md#auth-model) for why this is CLI-only.

## Tests

Not part of getting the app running, but worth knowing up front: `pnpm test` runs the full suite.
See [writing-tests.md](./writing-tests.md) and `tests/README.md` if you're adding tests.

The Android app has its own JVM tests under `packages/client/android/app/src/test/` (the update rules
and the downloader against a local socket server, besides the recorder). They are not
part of `pnpm test`. Run `npx cap sync android` in `packages/client` first, then
`./gradlew testDebugUnitTest` in `packages/client/android`.

`dev-up.mjs` also prints a URL with `?devLiveRun=1`, which stores a live run that was never
uploaded, to see the prompt that offers to save it.

### What CI runs

`.github/workflows/ci.yml` runs on every push to main or master and on every pull request. The
`check` job runs, in order: `pnpm typecheck` (all packages, the tests and `scripts/`, through
`scripts/tsconfig.json`), `pnpm i18n:check`, `pnpm lint`, `pnpm test`, the build of every package,
a seed of a temporary database and a boot of the compiled server. The seed runs
`scripts/seed-mock-data.ts` with `LIFTR_SEED_OFFLINE=1`, so it needs no network. The
`android-debug` job syncs the web assets, runs `./gradlew assembleDebug testDebugUnitTest` and so
compiles the debug app and runs the JVM tests. The release workflow reuses the `check` job and
builds the release APK itself, so it skips `android-debug`.

Not in CI on pull requests: the Docker compose rehearsal (the release workflow runs it, and
`docker.yml` builds the image for pushes that touch the image files), emulator tests, and the
`.mjs` files in `scripts/` (their types are inferred, not checked).
