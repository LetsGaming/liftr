# Releasing

How a maintainer cuts a release, from the changelog entry to the GitHub Release. The script is
[`scripts/bump-version.mjs`](../../scripts/bump-version.mjs) and the pipeline is
[`release.yml`](../../.github/workflows/release.yml). When this guide and those files disagree,
the files are right.

## 1. Prerequisites and the changelog

Before you start, check this list:

- The four signing secrets exist in the GitHub repository: `ANDROID_KEYSTORE_BASE64`,
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. The release workflow
  fails when one is missing. See [android-release-signing.md](../operations/android-release-signing.md).
- CI is green on the commit that you release (step 3).
- The working tree is clean. `--tag` stops on other uncommitted files.
- `docs/audits` and `docs/plans` are listed in `.git/info/exclude`, so they cannot reach a commit.
- Release 1.11.0 is a minor release (`minor`). Its changelog entries start with "Breaking:" where an
  operator or a phone must act, so keep those markers.

The order is fixed: push the branch without a tag, wait for CI, run the release workflow by hand as
a rehearsal (step 4), then tag (step 6).

### Write the changelog

The release script moves everything under `## [Unreleased]` into the new version's section, and
the GitHub Release body is that section. So the text you write now is the text users read.

- Every user-facing change has its entry under `### Added`, `### Changed`, `### Fixed` or
  `### Removed`. See the rules in the project's `CLAUDE.md`.
- Keep each entry short and user-facing, about 60 words. Put the key fact first, so that the entry
  still reads well when someone only skims it. Leave out file paths and internal terms: the
  details belong in the docs and the ADRs.
- The release keeps every entry whole, nested bullets included, so the page is exactly what you
  wrote.
- An empty `[Unreleased]` makes a release with the one line "Internal updates and minor
  improvements.".

## 2. Run the gates

From a clean working tree on `master` (or `main`), with everything committed:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm i18n:check
pnpm docs:check
pnpm -r --filter=./packages/* build
```

[`ci.yml`](../../.github/workflows/ci.yml) runs the same checks, plus a smoke test of the compiled
server and a debug Android build.

`pnpm docs:check` ([`scripts/check-doc-links.mjs`](../../scripts/check-doc-links.mjs)) fails on a broken
relative link, a heading anchor that does not exist, a backticked repo path (`packages/...`,
`scripts/...`, `docs/...`, `tests/...`) that does not exist, a documented `/api/health` shape that
differs from the route, and a route count in prose that differs from `router.ts`. A link into
`docs/audits`, `docs/plans` or `.superpowers` also fails, because those folders are not tracked.
It only warns about environment variable names that the docs and the sources do not agree on.
Write a path with a placeholder such as `<name>` when it is only an example.

## 3. Push and wait for CI

Push `master` (or `main`) without a tag. The `CI` workflow runs on that push. Wait until its `check` job is green. The release
workflow looks for exactly that result on the commit that you tag, and it only repeats the test
suite when it cannot find one.

[`docker.yml`](../../.github/workflows/docker.yml) builds the image when the Dockerfile or the
dependencies change. It does not rehearse backup and restore. That rehearsal runs in the release
workflow.

## 4. Rehearse the release without a tag

In GitHub, open Actions, choose `Release` and use "Run workflow" on `master` (or `main`). The run does
everything except the GitHub Release: the CI gate, the Docker build with the backup and restore
rehearsal (`scripts/ci-docker-rehearsal.sh`) and the Android release build. It uploads the APK as
a workflow artifact named `liftr-0.0.0-dev.apk`. A step fails the run when a signing secret is
missing, so the rehearsal shows the problem before a tag does. See
[android-release-signing.md](../operations/android-release-signing.md).

## 5. Look at what the script would write

```bash
node scripts/bump-version.mjs <version|major|minor|patch> --dry-run
```

A dry run writes nothing and creates no tag. It lists the files it would change and prints the
section that it would put into `CHANGELOG.md`. Read that section. It must be the text you wrote.
The script stops, before it writes anything, when a released database migration changed (see
[`CONTRIBUTING.md`](../CONTRIBUTING.md)).

The script changes these files:

- the root `package.json` and every `packages/*/package.json` (the version);
- `CHANGELOG.md`: `[Unreleased]` becomes `## [<version>] - <today>` and a new empty `[Unreleased]`
  opens above it. If the changelog already has a section for that version, it is left alone;
- `tests/db/fixtures/released-migrations.json` and `tests/db/fixtures/releases.json`, when there
  is something new to record.

| Flag | Effect |
|---|---|
| `--dry-run` | Prints the plan and the changelog section. Writes nothing, tags nothing. |
| `--tag` | Commits the changed files as `chore: release v<version>` and creates the annotated tag `v<version>`. Stops when the tag exists or when other files are uncommitted. If the files are already committed, it only creates the tag. |
| `--push` | Implies `--tag`. Pushes the current branch and then the tag. |
| `--yes` | Skips the confirmation prompt. |
| `--short-notes` | Writes only the first sentence of each entry into the release. Off by default. Use it only when you want short release notes, and read the dry run first. |
| `--keep-unreleased-details` | Does nothing. Whole entries are the default now. The flag stays so that older release instructions keep working. |

Without `--tag`, the script only writes the files. You commit them yourself, and then run it again
with `--tag`.

## 6. Cut the release

```bash
node scripts/bump-version.mjs <version|major|minor|patch> --tag --push
```

For 1.11.0 that is `node scripts/bump-version.mjs minor --tag --push`. Run it only after the
rehearsal in step 4 was green.

The script asks for confirmation, then commits, tags and pushes. The `v*.*.*` tag starts
`release.yml`. To redo a release before anyone used it, the script prints the commands that delete
the tag locally and on the remote. Deleting a published tag is a decision for the maintainer, not
a routine step.

## 7. What the release workflow does

1. `check-ci` waits up to 30 minutes for the `check` result of the tagged commit.
2. `test` runs the CI suite again, but only when that result is not green.
3. `docker-build` starts the compose stack from `.env.example`, then runs
   `scripts/ci-docker-rehearsal.sh`: first seed, backup and restore with the commands from the
   [deployment guide](../operations/docker-deployment.md).
4. `build-apk` builds and signs the release APK. The version name comes from the tag. The version
   code is the run number.
5. `release` calls the shared workflow in
   [LetsGaming/workflows](https://github.com/LetsGaming/workflows). It takes this version's section
   from `CHANGELOG.md` and creates the GitHub Release with the APK and that section as the body. If
   it finds no section, GitHub generates the body.

The workflow does not publish a Docker image. Operators build from the tagged source.

## 8. Check the result

- The `Release` run is green in all five jobs.
- The release page for `v<version>` has the file `liftr-<version>.apk`, and the body is the
  changelog section. To compare, run `node scripts/changelog-section.mjs <version>`.
- The "Require the signing secrets" step passed.
- The release asset has a digest: `gh api repos/LetsGaming/liftr/releases/latest --jq '.assets[] | {name, size, digest}'`
  prints `sha256:<64 hex>` for `liftr-<version>.apk`. GitHub adds it to every release asset by
  itself. The in-app update refuses a release without it ("This release has no checksum"), because
  the app installs only a file whose SHA-256 it can compare. If an asset has no digest, do not
  announce the release: delete the asset and upload it again (or cut a new patch release), then
  check again. The file name must stay `liftr-<X.Y.Z>.apk`, and the release must be on
  `github.com/LetsGaming/liftr`: the app accepts no other address (ADR 0016).
- The APK is signed with the release key. The app installs an update only when its signing key
  equals the installed app's. A release signed with another key cannot be installed by the in-app
  update, and the person has to install it by hand.
- `git ls-remote --tags origin v<version>` shows the tag.
- Install the APK on a phone and open Profile, Version. It shows the new version, and the update
  check of an older install offers it.
- Tell operators to follow [the upgrade steps in the runbook](../operations/runbook.md#upgrade).

## 9. Bump a pinned action

Every `uses:` line in `.github/workflows/` names a full 40-character commit and the version in a
trailing comment, for example `actions/checkout@<sha> # v7.0.1`. A tag can move. A commit cannot.
Each job also lists its own `permissions:`, and the top level of each workflow is `contents: read`.

To move an action to a newer release:

1. Find the commit of the new tag. For an annotated tag, the first call returns a `tag` object and
   you must read its `object.sha` with the second call.
   ```bash
   gh api repos/<owner>/<repo>/git/ref/tags/<tag> --jq '.object.type + " " + .object.sha'
   gh api repos/<owner>/<repo>/git/tags/<sha> --jq .object.sha
   ```
2. Replace the SHA and the comment in every workflow that uses the action. Search with
   `grep -rn "<owner>/<repo>@" .github/workflows`.
3. Read the release notes of the action for changed inputs or permissions.
4. Rehearse with "Run workflow" on `Release` (see step 4) before you tag.

## 10. Dependency policy and held versions

Checked on 2026-12-06. pnpm applies its release age rule when it resolves a version, so a package
younger than the configured age is not installed. Never add an exclusion to get around it. Run
`pnpm outdated` and `pnpm audit` before each release. A held major version below has a reason and an
unblock condition; remove the entry when the hold ends.

| Package | Held at | Latest | Why | Unblocked when |
| --- | --- | --- | --- | --- |
| `typescript` | 5.9.x | 7.x | `typescript-eslint` 8.74 (`@typescript-eslint/parser` and `eslint-plugin`) declare the peer range `typescript >=4.8.4 <6.1.0`. TypeScript 7 is the native port: the `typescript` package ships `tsc` only, and `vue-tsc` and the Vue language tooling need the JavaScript compiler API. | `typescript-eslint` and `vue-tsc` support TypeScript 7, and `pnpm typecheck`, `pnpm lint` and `pnpm build` pass with it. |
| `jsdom` | 30.x | 31.x | 31 needs Node 22.22.2 or later 22, 24.15 or later 24, or Node 26 and later. The repo allows Node `>=22.22.2`, so a contributor on 24.14 would get a broken test environment. CI uses Node 26. | The `engines` floor in `package.json` rises to a Node version that jsdom 31 supports. |

`vitest` is on 5.x. Version 5 clears mock call history before each test (`clearMocks` defaults to
`true`), and `environmentMatchGlobs` is gone: `vitest.config.ts` uses a `node` and a `jsdom` project instead.