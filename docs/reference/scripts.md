# Scripts Reference

Every `pnpm` script a developer would actually run, grouped by purpose. Root-level scripts are run
from the repo root; package-level scripts can be run either via `pnpm --filter <package> run
<script>` or by `cd`-ing into that package's directory. Source: root
[`package.json`](../../package.json) and each package's own `package.json`
(`packages/{client,server,db,ingest,shared}/package.json`).

These are development commands. A Docker install has no `pnpm`: see the
[operator runbook](../operations/runbook.md).

## Dev

| Command | What it does |
|---|---|
| `pnpm dev` | The everyday entry point. Runs `pnpm bootstrap` first (seeds the db if needed), then starts the server (`tsx watch src/index.ts`) and client (Vite dev server) concurrently, labeled `server`/`client` in the combined output. Reach for this to work on anything end-to-end. |
| `pnpm --filter @liftr/server dev` | Server only: `tsx watch src/index.ts`: auto-restarts on file change. Listens on `PORT` (default `3001`); see [environment-variables.md](./environment-variables.md). |
| `pnpm --filter @liftr/client preview` | `vite preview`: serves the built client (after `build`) locally. |
| `pnpm --filter @liftr/client dev` | Client only: `vite`. Proxies `/api` and `/images` to `http://localhost:3001` (`vite.config.ts`), so the server needs to be running separately for API calls to resolve: use `pnpm dev` instead unless you specifically want the client alone (e.g. iterating on a page that doesn't hit the API). |

These run from the repo root with `node`, not as `pnpm` scripts:

| Command | What it does |
|---|---|
| `node scripts/dev-up.mjs --id <name>` / `dev-down.mjs` | Starts and removes an isolated, seeded backend and dashboard: see [local-development.md](../guides/local-development.md#isolated-dev-sessions--mock-data). |
| `node scripts/android-dev-up.mjs --id <name>` / `android-dev-down.mjs` | The same session plus its own Android emulator with the debug app. Flags: `--bundled`, `--headless`, `--loggedout`, `--grant-permissions`, `--fresh`, `--verbose`, `--api <level>`, `--device <id>`. See [local-development.md](../guides/local-development.md#android-emulator-sessions). |
| `node scripts/android-dev.mjs --id <name> <command>` | Helpers for a running Android session: `screenshot [file.png]`, `logcat [-d]`, `offline`, `online`. |
| `node scripts/build-apk.mjs [--release]` | Builds an installable APK (debug by default). |
| `pnpm icons:gen` | `node scripts/gen-icons.mjs`: regenerates every raster icon and splash image from the SVG masters in `packages/client/public/icons/`. Run it after changing a master. |
| `node scripts/build-german-states.mjs [--tolerance <m>] [--zip <file>]` | Maintainer tool, run by hand and rarely: rebuilds `packages/shared/src/map/germanyStates.json` (state borders for the orthophoto tile choice) from the BKG data. Never runs at build or at runtime. |
| `bash scripts/ci-docker-rehearsal.sh` | Not for a dev machine. Run by the Docker CI jobs against a started compose stack: checks the first seed, then backup and restore with the commands from the deployment guide. It replaces that stack's database. |
| `node scripts/ensure-images.ts`, `scripts/seed-mock-data.ts`, `scripts/changelog-section.mjs` | Called by other tools (`dev-up.mjs` on a seed-cache hit, `dev-up.mjs` for the seed). Do not run them by hand. `changelog-section.mjs <version>` is the exception: it has no caller, run it to preview a release body. |

## Build

| Command | What it does |
|---|---|
| `pnpm build` | Builds every package under `packages/*` (`pnpm -r --filter=./packages/* build`). Reach for this before a production deploy, or to sanity-check the whole workspace compiles as a unit. |
| `pnpm --filter @liftr/client build` | `vue-tsc -b && vite build`: typechecks (project-referenced build mode) then bundles the PWA to `packages/client/dist`. This is what `LIFTR_CLIENT_DIST` on the server points at in production. |
| `pnpm --filter @liftr/server build` | `tsc -p tsconfig.build.json`: compiles `src/` to `dist/`, consumed by `pnpm --filter @liftr/server start` (`node dist/index.js`). |
| `pnpm --filter @liftr/db build` | `tsc -p tsconfig.build.json`. |
| `pnpm --filter @liftr/ingest build` | `tsc -p tsconfig.build.json`. |
| `pnpm --filter @liftr/shared build` | `tsc -p tsconfig.json`. |
| `pnpm --filter @liftr/server start` | `node dist/index.js`: runs the *built* server (not `tsx`). Requires `pnpm --filter @liftr/server build` to have run first. This is the production start command. |

## Test

| Command | What it does |
|---|---|
| `pnpm test` | `vitest run`: the full suite, once, across every package (tests live under `tests/`, mirroring `packages/<pkg>/src/...`; see [`tests/README.md`](../../tests/README.md)). Reach for this before committing/pushing. |
| `pnpm test:watch` | `vitest` in watch mode: reach for this while actively writing/fixing a test or the code it covers. |

## Lint / typecheck

| Command | What it does |
|---|---|
| `pnpm lint` | `eslint .` over the whole repo. |
| `pnpm docs:check` | `node scripts/check-doc-links.mjs`: checks relative links, heading anchors, backticked repo paths, the documented `/api/health` shape and route counts in the docs; warns about env name gaps. Runs in CI; see [releasing.md](../guides/releasing.md#2-run-the-gates). |
| `pnpm i18n:check` | `node scripts/i18n-check.mjs`: verifies `en.yaml` has exactly the same keys as `de.yaml` (the source of truth) with matching `{placeholder}` names, plus the same check for the generated `exercises.{de,en}.json` pair. Run this after touching any UI copy or locale file; see [`docs/guides/adding-a-language.md`](../guides/adding-a-language.md). |
| `pnpm typecheck` | The full typecheck chain: each package's own `typecheck` script (`pnpm -r --filter=./packages/* run typecheck`), then `pnpm typecheck:tests`, then `pnpm typecheck:scripts`. Reach for this as the final check before considering a change done: it's the closest single command to "does everything still typecheck." |
| `pnpm typecheck:tests` | Typechecks the `tests/` tree itself, per package, since test files aren't covered by any individual package's own `typecheck` script (which only points at that package's `src/`). Runs, in order: `tsc --noEmit -p packages/shared/tsconfig.test.json`, `tsc --noEmit -p packages/db/tsconfig.test.json`, `tsc --noEmit -p packages/ingest/tsconfig.test.json`, `tsc --noEmit -p packages/server/tsconfig.test.json`, then `pnpm --filter @liftr/client exec vue-tsc --noEmit -p tsconfig.test.json` for the client tests (needs `vue-tsc`, not plain `tsc`, because client tests import `.vue` components). Each `tsconfig.test.json` is a package-scoped config that adds `tests/<pkg>/**` to the include set and wires up the `~server`/`~client`/`~ingest` path aliases described in `tests/README.md`, without changing what that package's own `src/`-only `tsconfig.json` covers. Reach for this specifically when you've changed test code (not app code) and want a fast typecheck without running the whole `pnpm typecheck` chain: or when `pnpm typecheck` fails and you need to know whether the failure is in `src/` or in `tests/`. |
| `pnpm typecheck:scripts` | `tsc --noEmit -p scripts/tsconfig.json`: typechecks the `.ts` files under `scripts/` (`seed-mock-data.ts`, `ensure-images.ts`, `lib/*.ts`). |
| `pnpm --filter @liftr/client typecheck` | `vue-tsc --noEmit`: client `src/` only, not tests. |
| `pnpm --filter @liftr/server typecheck` | `tsc --noEmit`: server `src/` only, not tests. |
| `pnpm --filter @liftr/db typecheck` | `tsc --noEmit`. |
| `pnpm --filter @liftr/ingest typecheck` | `tsc --noEmit`. |
| `pnpm --filter @liftr/shared typecheck` | `tsc --noEmit`. |

## Release

A maintainer cuts a release with `node scripts/bump-version.mjs <version|major|minor|patch>`. The
whole procedure, the flags (`--dry-run`, `--tag`, `--push`, `--yes`, `--short-notes`, and
`--keep-unreleased-details`, which does nothing now) and what the release workflow does are in
[the releasing guide](../guides/releasing.md). By default a release keeps every changelog entry
whole. The files the script changes are listed in the header comment of
[`scripts/bump-version.mjs`](../../scripts/bump-version.mjs). With `--push` it pushes the commit
and the `v<version>` tag, which starts [`release.yml`](../../.github/workflows/release.yml). That
workflow reuses the CI result of the commit or runs [`ci.yml`](../../.github/workflows/ci.yml),
rehearses the Docker image (`scripts/ci-docker-rehearsal.sh`: first seed, backup and restore),
builds the signed Android APK and creates the GitHub Release with the version's `CHANGELOG.md`
section as its body (through the shared workflow in LetsGaming/workflows).

[`docker.yml`](../../.github/workflows/docker.yml) builds the image on pushes and pull requests
that touch the Dockerfile or the dependencies, so a broken build shows up before the tag.

## Database

| Command | What it does |
|---|---|
| `pnpm db:generate` | `pnpm --filter @liftr/db generate` → `drizzle-kit generate`. Reach for this after changing a Drizzle schema (`packages/db/src/schema.ts`) to generate the corresponding SQL migration file. |
| `pnpm db:migrate` | `pnpm --filter @liftr/db migrate` → `tsx src/migrate.ts`. Applies pending migrations to the database at `LIFTR_DB_PATH`. Reach for this after pulling changes that include a new migration, or after `db:generate`. |

## Ingest

| Command | What it does |
|---|---|
| `pnpm ingest` | `pnpm --filter @liftr/ingest start` → `tsx src/index.ts`. Runs the exercise-catalog ingest (and, with `--images`, mirrors demo photos into `LIFTR_IMAGES_DIR`: see that route's notes in [http-api.md](./http-api.md#exercises-exercisests); and, with `--run-standards`, (re)writes the whole `run_standards` table so running rank/PR recompute has thresholds to resolve against). Reach for this after editing the catalog source data, or on a fresh checkout before the exercise list will show anything. |
| `pnpm bootstrap` | `pnpm --filter @liftr/ingest bootstrap` → `tsx src/bootstrap.ts`. First-run seed: also invoked automatically as the first step of `pnpm dev`, so you don't normally need to run it by hand. |

## Other

| Command | What it does |
|---|---|
| `pnpm --filter @liftr/server backup [target.db]` | `tsx src/backup.ts`. Writes a consistent copy of the database at `LIFTR_DB_PATH` with SQLite `VACUUM INTO`, also while the server runs. Without a target it writes `backups/liftr-<timestamp>.db` next to the database. It refuses to overwrite a file. A relative target resolves against `packages/server`. In a deployed container use `node packages/server/dist/backup.js`: see [docker-deployment.md](../operations/docker-deployment.md#3-back-up-your-data). |
| `pnpm reset-password` | `pnpm --filter @liftr/server reset-password` → `tsx src/resetPassword.ts`. Sets a new password for a user (and ends that user's sessions). In a Docker install see [the runbook](../operations/runbook.md#reset-a-password). |
| `pnpm recompute` | `pnpm --filter @liftr/server recompute` → `tsx src/recompute.ts`. Recomputes ranks/XP from scratch against existing logged data: reach for this after a change to the rank engine or XP formula that should retroactively apply to history, not just new activity. |