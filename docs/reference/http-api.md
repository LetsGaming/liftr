# HTTP API Reference

Lookup reference for every endpoint the server exposes. Generated from the actual route
registrations, not from a spec. If this drifts from the code, the code wins. Source of truth for
each entry is linked inline; when in doubt, open the linked file.

## How to read this document

- **Base**: all endpoints below are mounted under `/api/*` except the static file servers
  (`/images/*`, and the client SPA at `/`) registered in
  [`packages/server/src/app.ts`](../../packages/server/src/app.ts).
- **Auth**: every `/api/*` route (other than the public auth routes and `/api/health`) sits
  behind a session bearer-token gate (see [Auth](#auth) below). It is not repeated per-endpoint.
- **Validation**: request bodies/params/query are Zod schemas registered via
  `fastify-type-provider-zod` directly on the route (`{ schema: { body, params, querystring,
  response } }`). A schema mismatch never reaches route code: it's rejected by the validator
  before the handler runs.
- **Errors**: see [Error shapes](#error-shapes) below. Every non-2xx response documented here
  follows one of those shapes, produced by the single `setErrorHandler` in `app.ts`, not by
  individual routes.
- Response shapes are the route's registered Zod `response` schema where one exists. A few routes
  (noted inline) have no response schema; the shape shown there is the object the handler
  literally returns/throws, read from the code.

## Auth

Source: [`packages/server/src/auth.ts`](../../packages/server/src/auth.ts),
wired up in `app.ts`'s `onRequest` hook for every request whose URL starts with `/api/`, except
`/api/auth/{status,setup,login,register}` (how a token is obtained in the first place),
`/api/health` and the tile route `/api/tiles/:provider/:z/:x/:y`, which checks its own signed token
(see [Map tiles](#map-tiles-and-release-check-externalproxyts)).

- Session bearer token: `Authorization: Bearer <token>`, checked against the `sessions` table by
  its SHA-256 hash (only the hash is stored; see [SECURITY.md](../SECURITY.md#auth-model)).
- A token is issued by `POST /api/auth/setup` (first-run owner setup), `POST /api/auth/login`, or
  `POST /api/auth/register` (invite-code redemption); see [Auth routes](#auth-authts) below.
- On failure: `401 { "error": "unauthorized" }`.
- This resolves a real per-person `userId`/`role` (inline in `auth.ts`'s `requireAuth`), not a
  single shared identity: every per-user table/route is scoped by that resolved `userId` (see
  [ADR 0006](../adr/0006-multi-user-hardening.md) for the schema groundwork this was built on).
- Rate limits, per 15 minutes: `login` 60 per client address, then 10 per client address and
  username, then 50 per username from all addresses; `setup` and `register` 10 per client address. The client address is the
  connecting address, or the `X-Forwarded-For` one behind a proxy named in `LIFTR_TRUST_PROXY`.
  Behind a proxy without `LIFTR_TRUST_PROXY`, all clients share the proxy's address, so the whole
  household shares the 60 login tries. See [SECURITY.md](../SECURITY.md#auth-model).
- Every route that hashes or checks a password (setup, login, register, the two credential
  changes) can also answer `429 { "error": "server_busy" }` when too many password hashes are
  already in progress. Such a request still counts toward its rate limit.
- A rate-limit refusal is `429 { "error": "rate_limited" }`.

## Auth routes (`auth.ts`)

Source: [`packages/server/src/routes/auth.ts`](../../packages/server/src/routes/auth.ts) ·
Tests: [`tests/server/routes/auth.test.ts`](../../tests/server/routes/auth.test.ts)

### `GET /api/auth/status`
Whether first-run owner setup still needs to happen. Public (no token required).

Response `200`: `{ needsSetup: boolean }`

### `POST /api/auth/setup`
One-time: sets the owner's password. Public. `409 { "error": "already_set_up" }` if setup already
ran, or if another request completed it first. `403 { "error": "invalid_setup_code" }` for a missing
or wrong setup code.

Request body: `{ password: string; setupCode: string }` (`setupCode`: the code from the server log,
or `LIFTR_SETUP_CODE`; case, spaces and hyphens do not matter. `password`: min 8 chars, rejected if it's a common/guessable password;
see [SECURITY.md](../SECURITY.md#auth-model)) · `400 { "error": "password_too_common" }` for that
rejection specifically, distinct from the generic `invalid_request` other validation failures use.

Response `200`: `{ token: string }` (a usable session token, same as login).

### `POST /api/auth/login`
Public.

Request body: `{ username: string; password: string }`

Response `200`: `{ token: string }` · `401 { "error": "invalid_credentials" }` for any wrong
username or password (identical response either way; see [SECURITY.md](../SECURITY.md#auth-model)
on enumeration resistance).

### `POST /api/auth/register`
Redeems an invite code (see [Member routes](#member-routes-membersts) below) to create a
`member`-role account. Public.

Request body: `{ code: string; username: string; password: string }` (`code`: 8 chars; `username`:
3-24 lowercase letters/digits/hyphens; `password`: same rules as setup)

Response `200`: `{ token: string }` · `400 { "error": "invalid_invite_code" }` for an unknown/
expired/already-used code · `400 { "error": "password_too_common" }` for a weak/common password ·
`409 { "error": "username_taken" }`

### `GET /api/auth/me`
The current session's identity. Requires a valid session.

Response `200`: `{ id: string; username: string; name: string; role: "owner" | "member" }`

### `POST /api/auth/logout`
Invalidates the current session token immediately.

Response `200`: `{ ok: true }`

### `DELETE /api/auth/me`
Self-service account deletion. Deletes the current user and, via `ON DELETE CASCADE`, every row
that references them (sessions, workouts, runs, routines, etc.); this is irreversible. The owner cannot
use this route (`400 { "error": "cannot_delete_owner" }`); removing the owner account would leave
no one able to reach the owner-only [member routes](#member-routes-membersts). A member can always
delete their own account this way, without needing the owner to do it via
`DELETE /api/members/:id`.

Response `200`: `{ ok: true }` · `400 { "error": "cannot_delete_owner" }`

### `PATCH /api/auth/me/password`
Changes the current user's password; owner or member, no special-casing. Requires the current
password (rate-limited: 10 attempts / 15 minutes, keyed on the authenticated user). On success,
revokes every *other* session for this user (`deleteOtherSessionsForUser`, the same "sign out
everywhere else" behavior the `reset-password` CLI applies) while keeping the caller's own token
valid.

Request body: `{ currentPassword: string; newPassword: string }` (`newPassword`: same rules as
setup/register: min 8 chars, not a common password)

Response `200`: `{ ok: true }` · `401 { "error": "invalid_credentials" }` for a wrong current
password · `400 { "error": "password_too_common" }` for a weak/common new password · `429` if
rate-limited

### `PATCH /api/auth/me/username`
Changes the current user's username. Requires the current password, same as the password route
above, and also revokes every other session on success. `username` is unchanged from setup's
rules (3-24 lowercase letters/digits/hyphens) and must not collide with an existing user.

Request body: `{ currentPassword: string; username: string }`

Response `200`: `{ id: string; username: string; name: string; role: "owner" | "member" }` ·
`401 { "error": "invalid_credentials" }` · `409 { "error": "username_taken" }` · `429` if
rate-limited

### `PATCH /api/auth/me/name`
Changes the current user's display `name`: the non-credential name shown in the UI (distinct
from `username`, the login handle). No password required, since it isn't a credential; doesn't
revoke any sessions.

Request body: `{ name: string }` (1-40 chars, trimmed)

Response `200`: `{ id: string; username: string; name: string; role: "owner" | "member" }`

### `GET /api/auth/sessions`
Lists every active session for the current user: the "Aktive Sitzungen" list in the Profil page.
`device` is a coarse `{os, browser}` pair derived from the session's stored `User-Agent` (display
only, never used to gate auth; see [SECURITY.md](../SECURITY.md#auth-model)); either field, or the
whole object, is `null` when the User-Agent was missing or unrecognized. The client composes and
translates the display string itself, rather than receiving a finished sentence from the server.
`current` marks the session making this very request.

Response `200`: `Array<{ id: string; createdAt: Date; lastUsedAt: Date; expiresAt: Date;
absoluteExpiresAt: Date; device: { os: string | null; browser: string | null } | null;
current: boolean }>`

### `DELETE /api/auth/sessions/:id`
Revokes one of the current user's own sessions by id. Scoped to `req.userId`: another user's
session id 404s rather than succeeding or leaking whether it exists.

Params: `{ id: string }` · Response `200`: `{ ok: true }` · `404 { "error": "not_found" }`

### `DELETE /api/auth/sessions`
Revokes every session for the current user *except* the one making this request: "alle anderen
Geräte abmelden" in the Profil page.

Response `200`: `{ ok: true }`

---

## Member routes (`members.ts`)

Source: [`packages/server/src/routes/members.ts`](../../packages/server/src/routes/members.ts) ·
Tests: [`tests/server/routes/members.test.ts`](../../tests/server/routes/members.test.ts)

Every route here is owner-only (`requireOwner`, layered on top of the app-wide session check).

### `POST /api/members/invite`
Generates a new invite code, valid for 24 hours.

Response `200`: `{ code: string; expiresAt: string }`

### `GET /api/members`
Lists every account (owner + members).

Response `200`: `Array<{ id: string; username: string; name: string; role: "owner" | "member"; createdAt: Date }>`

### `DELETE /api/members/:id`
Removes an account; its session tokens stop working on the next request. `400
{ "error": "cannot_delete_self" }` or `400 { "error": "cannot_delete_owner" }` if either guard
trips.

Params: `{ id: string }` · Response `200`: `{ ok: true }`

---

## Diagnostics routes (`diagnostics.ts`)

Source: [`packages/server/src/routes/diagnostics.ts`](../../packages/server/src/routes/diagnostics.ts)

Owner-only (`requireOwner`). Backs the Profil page's "Diagnose" panel: see
[`docs/operations/docker-deployment.md`](../operations/docker-deployment.md#diagnosing-problems)
for the durable-file counterpart and the self-hosted-Sentry-later seam
([`lib/errorReporting.ts`](../../packages/server/src/lib/errorReporting.ts)).

### `GET /api/diagnostics/errors`
The last 100 unexpected (500) errors, newest first: a capped ring buffer, not a full audit log.

Response `200`: `Array<{ id: string; occurredAt: Date; method: string; url: string; statusCode: number; message: string; stack: string | null }>`

### `GET /api/diagnostics/health`
Which seed steps are missing. The server does not read the ingest package or the catalog file. It checks the database (rows of both sexes in `standards` and `run_standards`) and the seed marker files in the images folder, and adds the steps that the last bootstrap stored in `app_meta.seedPending` (comma list, rewritten at the end of every start, so it shows the state of the last start). Holds fixed labels only, no paths.

Response `200`: `{ pendingSeedSteps: Array<"catalog" | "standards" | "equipment" | "runStandards" | "images" | "muscles">; catalog: "current" | "outdated" | "unknown"; recalculation: "done" | "pending" }`. No failure status of the recalculation is stored: `pending` covers "not run yet", "failed" and "waiting for the catalog update".

## Map tiles and release check (`externalProxy.ts`)

Source: [`packages/server/src/routes/externalProxy.ts`](../../packages/server/src/routes/externalProxy.ts). Why and under which provider terms: [ADR 0015](../adr/0015-tile-and-release-relay.md).

### `GET /api/tiles/token`
Bearer auth. A signed token for the tile route, valid for one hour, for the signed-in user. Rate limit 120 per minute per user.

Response `200`: `{ token: string; expiresAt: number }` (`expiresAt` in ms since epoch).

### `GET /api/tiles/:provider/:z/:x/:y?t=<token>`
The only `/api/` route without a bearer header: an image tag cannot send one, so the token from `/api/tiles/token` goes in `t`. `provider` is `osm` (zoom 0 to 19) or `satellite` (zoom 0 to 18; from zoom 15 the official orthophoto service of the state of the tile, otherwise EOX Sentinel-2); `z`, `x`, `y` are plain integers with `x, y < 2^z`. Rate limit 600 per minute per user in the token.

Response `200`: the tile (`image/png` or `image/jpeg`, `Cache-Control: private, max-age=<seconds up to one day>`). `400` for an unknown provider or a number out of range, `401` for a missing, malformed, expired or tampered token, `404` when the provider has no such tile, `429` over the limit, `503` with `Retry-After` when the budget for uncached fetches is spent or the upstream queue is too long and no copy is stored, `502` when the provider fails and no copy is stored. Every answer except `200` carries `Cache-Control: no-store`. A stored copy is served when the provider fails.

### `GET /api/app-release`
The latest release of the project, from GitHub, cached on the server for 3 hours (ETag revalidation, stale copy on any error, 403 or 429). Rate limit 20 per minute per user.

Response `200`: `{ tag: string; notes: string; publishedAt: string | null; pageUrl: string; apkUrl: string | null; apkDigest: string | null }`. `apkUrl` points to the project's GitHub release download; `apkDigest` is `sha256:<hex>` when GitHub reports one. `404` `{ error: "no_release" }` when no release exists, `502` when nothing is known yet.

## Error shapes

Source: `configureApp()`'s `setErrorHandler` in
[`packages/server/src/app.ts`](../../packages/server/src/app.ts), and the typed errors in
[`packages/server/src/lib/errors.ts`](../../packages/server/src/lib/errors.ts).

| Status | Body | When |
|---|---|---|
| `400` | `{ "error": "invalid_request", "detail": string }` | Zod schema validation failed (body/params/querystring don't match) |
| `401` | `{ "error": "unauthorized" }` | Missing/wrong bearer token (see [Auth](#auth)) |
| `403` | `{ "error": "owner_only" }` or `{ "error": "invalid_setup_code" }` | A member calls an owner-only route (members, diagnostics), or `POST /api/auth/setup` got a missing or wrong setup code |
| `404` | `{ "error": "not_found" }` | Route throws `NotFoundError`: entity looked up by id doesn't exist |
| `409` | `{ "error": "conflict", "detail": string }` | Route throws `ConflictError`: action conflicts with current state |
| `413` | `{ "error": "payload_too_large" }` | Body or uploaded file over its limit |
| `429` | `{ "error": "rate_limited" }` or `{ "error": "server_busy" }` | Too many requests, or too many password checks at once |
| other `4xx` | `{ "error": "bad_request" }` | Fastify or a plugin refuses the request (malformed path, broken JSON, wrong content type) |
| `500` | `{ "error": "internal_error" }` | Anything else (unexpected exception); real error is logged server-side only, never leaked to the client |

A few routes without a Zod `body` schema (multipart upload endpoints) do inline validation and
return their own 400 body shapes instead of `invalid_request`; this is called out under
[Runs](#runs-runsts) below.

### Limits and refusals per route

Limits that a client can hit. A rate limit is per user unless it says otherwise; every refusal is
`429 { "error": "rate_limited" }`. The numbers live next to each route (`config`/`userRateLimit`
in the linked route files); open the file when this table and the code disagree.

| Route | Rate limit | Body or input limit | Other refusals |
|---|---|---|---|
| any route with a JSON body | none | 1 MiB (`bodyLimit` in `buildApp`), else `413 payload_too_large` | |
| `POST /api/auth/setup`, `/register` | 10 per 15 minutes per client address | password 8 to 128 characters | `setup`: `403 invalid_setup_code`, `409 already_set_up` |
| `POST /api/auth/login` | 60 per address, 10 per address and username, 50 per username, per 15 minutes | | `401 invalid_credentials` |
| `PATCH /api/auth/me/password`, `/me/username` | 10 per 15 minutes | | `server_busy` when too many hashes run |
| `POST /api/exercises` | 30 per hour | name 80, slug 80, equipment 40, movement pattern 40 characters; 30 muscle entries; 200 custom exercises per user | `400 unknown_muscle`, `409 custom_exercise_limit` |
| `POST /api/routines/suggest` | none | 30 muscle slugs, each 40 characters; repeats count once | `400 invalid_request` |
| `POST /api/sync` | 60 per minute | 200 items per batch | `400 invalid_request` over the cap |
| `POST /api/runs/import` | 20 per minute | 10 MiB file, one file, 100000 track points | `413`, `400 parse_failed`, `429 server_busy` |
| `POST /api/runs/healthconnect` | 20 per minute | 10 MiB body, 100000 points | `413 payload_too_large` |
| `POST /api/runs` | 20 per minute | | |
| `POST /api/planned-routes`, `/preview`, `PATCH /api/planned-routes/:id` | 30 per minute | 2 to 50 waypoints | |
| `GET /api/export.zip` | 3 per minute | 65535 files, 4 GiB | `409 export_in_progress`, `413 export_too_large` |
| `GET /api/tiles/token` | 120 per minute | | |
| `GET /api/tiles/:provider/:z/:x/:y` | 600 per minute (per user in the token) | | `503`, `502` (see its entry) |
| `GET /api/app-release` | 20 per minute | | `404 no_release`, `502` |
| `GET /api/history` | none | `limit` is cut to 50 | |
| `GET /api/runs` | none | without `limit` and `cursor`: the newest 50 runs; with them: `limit` 1 to 100, 50 by default | `400 invalid_request` for a bad `limit` or `cursor` |
| `GET /api/bodyweight` | none | the answer holds the newest 60 entries | |
| `/api/members/*`, `/api/diagnostics/*` | none | owner only | `403 owner_only` |

---

## Bodyweight (`bodyweight.ts`)

Source: [`packages/server/src/routes/bodyweight.ts`](../../packages/server/src/routes/bodyweight.ts) ·
Tests: [`tests/server/routes/bodyweight.test.ts`](../../tests/server/routes/bodyweight.test.ts)

Feeds `rankEngine.ts`'s load_ratio rank calculation, which otherwise falls back to a hardcoded
75kg guess.

### `GET /api/bodyweight`
Returns the 60 most recent bodyweight log entries (`findRecentBodyweightLogs`), most-recent-date
first. Older entries are not returned and the route has no paging. This is a limit on purpose: the
client uses the list for the trend chart and the latest weight (the first entry), and rank scoring
reads the full log on the server (`findLatestBodyweightLog`, `findAllBodyweightLogs`), not this list.

Response `200`:
```ts
Array<{ id: string; date: string; weightKg: number }>
```

### `POST /api/bodyweight`
Upserts by `date` (YYYY-MM-DD); logging twice for the same date overwrites, never duplicates.

Request body:
```ts
{ date: string; weightKg: number } // date: /^\d{4}-\d{2}-\d{2}$/, weightKg: >0, <=400
```

Response `201`: same shape as the GET item (`{ id, date, weightKg }`).

Notable statuses: `400` for a malformed date or a weight outside `(0, 400]`.

---

## Exercises (`exercises.ts`)

Source: [`packages/server/src/routes/exercises.ts`](../../packages/server/src/routes/exercises.ts) ·
Tests: [`tests/server/routes/exercises.test.ts`](../../tests/server/routes/exercises.test.ts)

### `GET /api/exercises`
Full catalog + muscle tags, including custom exercises. Like every `/api/` answer, it carries
`Cache-Control: no-store`.

Response `200`:
```ts
Array<{
  id: string;
  slug: string;
  name: string | null;          // set for custom exercises; null for catalog ones (resolved client-side via i18n on `slug`)
  equipment: string | null;
  requiredEquipment: Array<{ item: string; tier: "required" | "recommended" | "optional" }>;
  movementPattern: string;
  isBodyweight: boolean;
  isCustom: boolean;
  demoStartImage: string | null;
  demoEndImage: string | null;
  howToKey: string | null;
  hasImage: boolean;            // live existsSync() check against the mirrored images dir, not a stored column
  muscles: Array<{ slug: string; role: "primary" | "secondary" }>;
}>
```

### `POST /api/exercises`
Creates a custom (user-added) exercise.

Request body:
```ts
{
  slug: string;              // must match EXERCISE_SLUG_PATTERN (@liftr/shared): lowercase, alphanumeric, hyphen-separated; at most 80 characters
  name: string;               // 1 to 80 characters
  equipment?: string;         // at most 40 characters
  movementPattern: string;    // 1 to 40 characters
  isBodyweight?: boolean;     // default false
  muscleSlugs?: Array<{ slug: string; role: "primary" | "secondary" }>;  // at most 30 entries, each slug at most 40 characters; a repeated slug counts once (the first wins)
}
```

Response `201`: the same shape as one `GET /api/exercises` item (the route's `exerciseResponse`
schema), with `isCustom: true`. Internal columns such as the creator id are not part of it.

Notable statuses: `400` for a slug that doesn't match the required pattern (rejects spaces/
uppercase), or a missing `name`/`movementPattern`. `409 { error: "exercise_exists" }` when an
exercise already has the slug. A slug is unique across the catalog and all users, so this covers
a catalog slug too. The catalog entry is never changed or shadowed. A field over its limit gets
`400 invalid_request`. A muscle slug that does not exist gets `400 { error: "unknown_muscle" }` and
nothing is stored. A user who already holds 200 custom exercises gets
`409 { error: "custom_exercise_limit" }`. More than 30 creations per hour per user get
`429 { error: "rate_limited" }`. The limits live in `CUSTOM_EXERCISE_LIMITS`
([`packages/shared/src/catalog/slug.ts`](../../packages/shared/src/catalog/slug.ts)).

A custom exercise is a shared addition to the exercise list: every user of the server sees it
(name and tags only), and one without a creator stays usable by all. There is no update or delete
route for exercises.

---

## Export (`export.ts`)

Source: [`packages/server/src/routes/export.ts`](../../packages/server/src/routes/export.ts) ·
Tests: [`tests/server/routes/export.test.ts`](../../tests/server/routes/export.test.ts)

### `GET /api/export.zip`
Export of the signed-in user's training data as a zip. It is an export, not a backup: the app
cannot restore from it. **No Zod response schema**: this returns binary, not JSON. The zip is
deflated and streamed (no `Content-Length`), so server memory does not grow with the history
(measured: 576 MiB of data in 109 s with a heap of 121 MiB). The URL keeps its old name for older
clients. The README inside the zip lists the order of each file.

Limits: 3 requests a minute per user (`429 {"error":"rate_limited"}`), one export at a time per
user (`409 {"error":"export_in_progress"}`). A history that needs more than 65535 files (one GPX
file per run with a track) answers `413 {"error":"export_too_large"}` before the first byte. The
client holds the whole zip in memory as one blob, so a very large zip can fail on a phone with
little memory; the app then shows "incomplete" (the download broke off, or the file is too large
for this device). The server limit of 4 GiB for the zip (no ZIP64) aborts the stream, which the
app shows the same way.

The zip holds a `README.md` that describes every file, `format.json` (`formatVersion`, now `1`),
the old CSV files (`workouts.csv`, `sets.csv`, `runs.csv`, `bodyweight.csv`), and:

- `data/*.json`: workouts, workout exercises, sets, runs, body weight, routines (with exercises
  and training cycle), planned routes (with waypoints and geometry), custom exercises, settings
  (profile, owned equipment, gym setup), ranks, run ranks, records, rank events and streak days.
- `runs/<date>-<run id>.gpx`: the GPS track of every run that has one.

It never holds another user's data, password hashes, sessions, invite codes or any settings key
that is not on the list in
[`exportRepository.ts`](../../packages/server/src/repositories/exportRepository.ts). The zip has no
ZIP64 support: more than 65535 files (one GPX per run) or 4 GiB abort the download.
See [`services/exportService.ts`](../../packages/server/src/services/exportService.ts).

Response `200`: binary `application/zip`, with
`Content-Disposition: attachment; filename="liftr-export-<YYYY-MM-DD>.zip"`.

---

## History (`history.ts`)

Source: [`packages/server/src/routes/history.ts`](../../packages/server/src/routes/history.ts) ·
Tests: [`tests/server/routes/history.test.ts`](../../tests/server/routes/history.test.ts)

### `GET /api/history`
Unified, cursor-paginated feed of workouts + runs, newest first.

Query:
```ts
{ cursor?: string; limit?: number } // limit coerced to int, positive; server clamps to min(limit ?? 20, 50)
```

Response `200`:
```ts
{
  items: Array<{
    kind: "workout" | "run";
    id: string;
    at: Date;
    title: string | null;
    meta: Record<string, unknown>; // a workout's meta includes `endedAt`; `at` is its start
  }>;
  nextCursor: string | null;
}
```

### `GET /api/history/weekly-volume`
Volume of the signed-in user's finished workouts in eight rolling 7-day weeks that end now, so the overview does not depend on how many history items the client holds. A workout counts for the week in which it ended. Volume is weight times reps over all sets, with a missing weight counted as 0. Unfinished workouts and other users' workouts are not counted. Old clients do not call it.

Response `200`:
```ts
{
  weeks: Array<{ volumeKg: number; workoutCount: number }>; // always 8 entries, oldest first; the last entry is the last 7 days
}
```

The client keeps an offline copy of this answer. It sits under `/api/history`, so every edit that drops the history copy drops this one too (see `packages/client/src/lib/copyInvalidation.ts`).

### `GET /api/exercises/:id/history`
Per-exercise set history ("last time you did this" reference + chart series).

Params: `{ id: string }`

Response `200`:
```ts
{
  sets: Array<{
    setIndex: number;
    weightKg: number | null;
    reps: number;
    loggedAt: Date;
    isWarmup: boolean;
  }>;
}
```

---

## Mesocycles (`mesocycles.ts`)

Source: [`packages/server/src/routes/mesocycles.ts`](../../packages/server/src/routes/mesocycles.ts) ·
Tests: [`tests/server/routes/mesocycles.test.ts`](../../tests/server/routes/mesocycles.test.ts)

Attach/advance/end a week-by-week periodization curve on a routine.

### `POST /api/routines/:id/mesocycle`
Attach a new cycle, replacing any existing one for this routine.

Params: `{ id: string }` (routine id) · Body: `{ totalWeeks: number }` (int, 1-16)

Response `200`:
```ts
{
  id: string;
  routineId: string;
  totalWeeks: number;
  currentWeek: number;
  weekPercents: number[];
  createdAt: Date;
}
```

### `DELETE /api/routines/:id/mesocycle`
End/detach the cycle: the routine reverts to plain (non-periodized) behavior.

Params: `{ id: string }` · Response `200`: `{ ok: true }`

### `POST /api/routines/:id/mesocycle/advance`
The server advances the cycle itself when it applies a `finish_workout` sync item, so the
current client does not call this route. Advances `currentWeek`, capped at `totalWeeks`
(a finished cycle needs a deliberate restart, it doesn't loop).

Params: `{ id: string }` · Response `200`: same mesocycle shape as the POST above.

---

## Overall rank (`overallRank.ts`)

Source: [`packages/server/src/routes/overallRank.ts`](../../packages/server/src/routes/overallRank.ts) ·
Tests: [`tests/server/routes/overallRank.test.ts`](../../tests/server/routes/overallRank.test.ts)

### `GET /api/overall-rank`
Account-level "how good a lifter am I overall" aggregate. Thin schema wrapper: aggregation
logic lives in `services/overallRankService.ts`. `current` averages the decayed current ranks.

Response `200`:
```ts
{
  current: { tier: Tier; division: number; lp: number } | null;
  peak:    { tier: Tier; division: number; lp: number } | null;
}
```
`Tier` is the shared tier enum (`tierSchema` in
[`packages/server/src/schemas.ts`](../../packages/server/src/schemas.ts), sourced from
`@liftr/shared`'s `TIERS`).

---

## Planned Routes (`plannedRoutes.ts`)

Source: [`packages/server/src/routes/plannedRoutes.ts`](../../packages/server/src/routes/plannedRoutes.ts) ·
Tests: [`tests/server/routes/plannedRoutes.test.ts`](../../tests/server/routes/plannedRoutes.test.ts)

Wegpunkte (waypoints) placed on a map, resolved into a real geometry (road-snapped distance +
elevation via OpenRouteService, or a straight-line fallback) that a run can later be started
against or manually linked to via `plannedRouteId` (see [Runs](#runs-runsts) below). See
[environment-variables.md](./environment-variables.md) for `LIFTR_ORS_API_KEY` and friends, and
[ADR 0007](../adr/0007-openrouteservice-external-routing-exception.md) for why this feature calls
an external service at all.

`POST`/`PATCH /api/planned-routes*` (create, update, and preview) are rate-limited to 30 requests
per minute per user, since these routes can call the paid OpenRouteService API.

Common shapes:
```ts
type Waypoint = { lat: number; lon: number; gen?: boolean }; // gen: placed by the loop generator

// plannedRouteResponse
{
  id: string;
  name: string;
  orderIndex: number;
  waypoints: Waypoint[];
  distanceM: number;
  elevationGainM: number | null;
  geometrySource: "ors" | "straight";  // which path computed distanceM/elevationGainM
  computedAt: Date;
  createdAt: Date;
}

// routePointResponse: one resolved point of the (possibly road-snapped) route line
{ idx: number; lat: number; lon: number; ele: number | null }
```

### `GET /api/planned-routes`
Lists active (non-archived) planned routes. No full `points` array. Each item instead carries
`polyline`: the resolved (road-snapped) route line evenly sampled to at most 80 `{ lat, lon }`
points (the `waypoints` when no points are stored), so a route card can draw its map thumbnail
without a detail request.

Response `200`: `Array<plannedRouteResponse & { polyline: Waypoint[] }>`

### `GET /api/planned-routes/:id`
Full detail including the resolved route line.

Params: `{ id: string }`

Response `200`: `plannedRouteResponse & { points: routePointResponse[] }` · `404` if the route
doesn't exist or belongs to another user.

### `POST /api/planned-routes/preview`
Computes geometry for a waypoint set **without persisting anything**: no id is created or
returned. Runs through the exact same `computeGeometry` path as create/update, so what the map
shows can't drift from what gets saved. The client no longer calls this on every waypoint edit
(see `docs/adr/0009-street-aware-loop-closure-via-avoid-polygons.md`; the wizard renders locally
while editing and only shows the real snapped line after Save); it's currently only called once,
when seeding a brand-new route from an already-recorded run's GPS track.

Request body: `{ waypoints: Waypoint[] }` (2-50 points)

Response `200`: `{ points: routePointResponse[]; distanceM: number; elevationGainM: number | null; geometrySource: "ors" | "straight" }`

### `POST /api/planned-routes`
Creates a route: resolves geometry from `waypoints` (ORS if `LIFTR_ORS_API_KEY` is set and
reachable, straight-line fallback otherwise) and persists it. A waypoint list whose first and last
point coincide (within 25m) is treated as a closed loop: the outbound leg is routed normally, then
the closing leg back to the start is routed against a corridor that avoids the outbound leg's own
snapped streets, so the loop doesn't just retrace itself (two ORS calls instead of one; see
ADR-0009). Waypoints flagged `gen` (the wizard's local return-leg arc) are excluded from what
actually gets routed, but still persisted as-is.

Request body:
```ts
{ name: string; orderIndex?: number; waypoints: Waypoint[] } // waypoints: 2-50 points, default orderIndex 0
```

Response `201`: `plannedRouteResponse & { points: routePointResponse[] }`

### `PATCH /api/planned-routes/:id`
Partial update. Geometry is only recomputed (re-calling ORS/straight-line and rewriting the stored
points) when `waypoints` is present in the body: renaming a route or reordering it doesn't trigger
a wasted recompute/network call. The same closed-loop detection as `POST /api/planned-routes`
applies when it is.

Params: `{ id: string }` · Body:
```ts
{ name?: string; orderIndex?: number; waypoints?: Waypoint[] } // waypoints: 2-50 points if present
```

Response `200`: `{ ok: true }` · `404` if the route doesn't exist or belongs to another user.

### `DELETE /api/planned-routes/:id`
Soft archive: same pattern as routines (`DELETE /api/routines/:id`), not a hard delete, so a run
already linked via `plannedRouteId` keeps a valid reference.

Params: `{ id: string }` · Response `200`: `{ ok: true }` · `404` if the route doesn't exist or
belongs to another user.

---

## PRs (`prs.ts`)

Source: [`packages/server/src/routes/prs.ts`](../../packages/server/src/routes/prs.ts) ·
Tests: [`tests/server/routes/prs.test.ts`](../../tests/server/routes/prs.test.ts)

### `GET /api/prs`
Personal records ledger.

Response `200`:
```ts
Array<{
  id: string;
  exerciseId: string;
  exerciseSlug: string;
  exerciseName: string | null;
  kind: "e1rm" | "weight" | "reps" | "volume";
  value: number;
  achievedAt: string;
  workoutId: string | null;
}>
```

---

## Rank events (`rankEvents.ts`)

Source: [`packages/server/src/routes/rankEvents.ts`](../../packages/server/src/routes/rankEvents.ts) ·
Tests: [`tests/server/routes/rankEvents.test.ts`](../../tests/server/routes/rankEvents.test.ts)

### `GET /api/rank-events`
Rank-ups grouped by weekday over the current rolling week. Feeds the Ränge page's
"Rangaufstiege" calendar strip.

Response `200`:
```ts
Array<{
  weekday: number;      // 0-6
  count: number;         // >= 0
  flaggedCount: number;  // >= 0
}>
```

---

## Ranks (`ranks.ts`)

Source: [`packages/server/src/routes/ranks.ts`](../../packages/server/src/routes/ranks.ts) ·
Tests: [`tests/server/routes/ranks.test.ts`](../../tests/server/routes/ranks.test.ts)

### `GET /api/ranks`
Every exercise with a computed rank, sorted by `lp` descending. `tier`, `division`, `lp` and the
next target are the current rank on the day of the request, with
[decay](../concepts/rank-engine.md#decay-and-the-buffed-climb-back) applied. The peak never decays.

Response `200`:
```ts
Array<{
  exerciseId: string;
  slug: string;
  name: string | null;
  isBodyweight: boolean;
  tier: Tier;
  division: number;
  lp: number;
  e1rm: number;
  trust: "real" | "derived" | "synthetic";
  nextTargetWeightKg: number | null;
  nextTargetReps: number | null;
  // Peak snapshot (rank engine redesign): null only for rows never recomputed since that migration.
  peakTier: Tier | null;
  peakDivision: number | null;
}>
```

---

## Readiness (`readiness.ts`)

Source: [`packages/server/src/routes/readiness.ts`](../../packages/server/src/routes/readiness.ts) ·
Tests: [`tests/server/routes/readiness.test.ts`](../../tests/server/routes/readiness.test.ts)

### `GET /api/readiness`
Last-trained timestamp per muscle, primary vs. secondary role. Feeds the Übersicht
"Erholungszone" hero. The actual 0-1 readiness math runs client-side against these raw
timestamps (`@liftr/shared`'s `computeReadiness`); this endpoint returns facts, not a derived
score.

Response `200`:
```ts
Array<{
  slug: string;
  lastTrainedAt: string | null;
  wasPrimary: boolean;
}>
```

---

## Routines (`routines.ts`)

Source: [`packages/server/src/routes/routines.ts`](../../packages/server/src/routes/routines.ts) ·
Tests: [`tests/server/routes/routines.test.ts`](../../tests/server/routes/routines.test.ts)

### `GET /api/routines`
Lists routines with their exercises and any active mesocycle attached.

Response `200` (no explicit schema; inferred from the handler):
```ts
Array<Routine & { mesocycle: Mesocycle | null }>
```

### `POST /api/routines`
Creates a routine and its exercise list in one call.

Request body:
```ts
{
  name: string;                  // min length 1
  orderIndex?: number;            // int, default 0
  exercises?: Array<{
    exerciseId: string;
    orderIndex?: number;          // int, default 0
    targetSets?: Array<{
      reps: number;               // int, 1 to MAX_PLAUSIBLE_REPS
      weightKg: number | null;    // 0 to MAX_PLAUSIBLE_WEIGHT_KG; null = no weight target (plain bodyweight)
      kind?: "normal" | "warmup" | "failure" | "dropset"; // default "normal"
    }>;                           // min 1 entry, defaults to three {reps: 8, weightKg: null} sets
    supersetGroup?: number | null;
    restBetweenSetsSeconds?: number | null;  // int, >= 0 (0 is a real "no rest" value, not rejected)
    restAfterExerciseSeconds?: number | null; // int, >= 0
  }>;                              // default []
}
```

Response `201`: the created routine row (no response schema declared on this route).

### `PATCH /api/routines/:id`
Edit name/order, or replace the exercise list wholesale (any combination of fields).

Params: `{ id: string }` · Body: `routinePatchInput` (all fields above, all optional; a field
that's omitted is left untouched, not reset to its create-time default; `exercises: []` sent
explicitly still clears the list)

Response `200`: `{ ok: true }`

### `DELETE /api/routines/:id`
Soft delete (archive): past workouts keep a valid `routineId` reference.

Params: `{ id: string }` · Response `200`: `{ ok: true }`

---

## Routine suggestions (`routineSuggestions.ts`)

Source: [`packages/server/src/routes/routineSuggestions.ts`](../../packages/server/src/routes/routineSuggestions.ts) ·
Tests: [`tests/server/routes/routineSuggestions.test.ts`](../../tests/server/routes/routineSuggestions.test.ts)

Route is a thin wrapper: candidate-selection/recommendation logic lives in
`services/routineSuggestionService.ts`.

### `POST /api/routines/suggest`
Suggests exercises for a set of target muscle groups.

Request body:
```ts
{
  muscleSlugs: string[];              // min 1
  exercisesPerMuscle?: number;         // int, 1-5, default 2
  ownedEquipment?: string[];
  experienceLevel?: "beginner" | "intermediate" | "advanced";
}
```

Response `200` (no explicit schema): `{ exercises: [...] }`, shape produced by
`suggestExercisesForMuscles`.

### `POST /api/routines/recommend`
Sets/reps/weight recommendations for exercises the user already picked manually (routine wizard,
Quick Start); reuses the same recommendation engine as `/suggest` instead of a hardcoded
"8 reps, 0 kg" default.

Request body:
```ts
{
  exerciseIds: string[];               // min 1
  experienceLevel?: "beginner" | "intermediate" | "advanced";
}
```

Response `200` (no explicit schema): `{ exercises: [...] }`, shape produced by
`recommendForChosenExercises`.

---

## Run overall rank (`runOverallRank.ts`)

Source: [`packages/server/src/routes/runOverallRank.ts`](../../packages/server/src/routes/runOverallRank.ts)

The running analog of [Overall rank](#overall-rank-overallrankts) above; see
[rank-engine.md](../concepts/rank-engine.md#cardio-ranks-running-walking-hiking) for why this is a
genuinely separate aggregate from Overall Lifter Rank rather than folded into it.

### `GET /api/runs/overall-rank`
Account-level "how good a runner am I overall" aggregate. No query parameters: only activities
whose registry entry sets `countsTowardOverallRunnerRank` feed it (running only, today; walking
and hiking are excluded; see `cardioActivities.ts`). Thin schema wrapper: aggregation logic
lives in `services/overallRunnerRankService.ts`, which reuses the exact same
`computeOverallRank`/`computeOverallPeak` math as the strength version, just averaged over the
counted activities' `runRanks` rows instead of `ranks` (one row per exercise).

Response `200`:
```ts
{
  current: { tier: Tier; division: number; lp: number } | null;
  peak:    { tier: Tier; division: number; lp: number } | null;
}
```

---

## Run PRs (`runPrs.ts`)

Source: [`packages/server/src/routes/runPrs.ts`](../../packages/server/src/routes/runPrs.ts)

The running analog of [PRs](#prs-prsts) above. Unlike `prs.ts`, no service layer/join is needed:
`run_prs` carries `category` directly (no exercise table to join to), so this route reads straight
off the repository.

### `GET /api/runs/prs`
Cardio Personal Records ledger: every ranked activity type (run/walk/hike) together, no filter.

Response `200`:
```ts
Array<{
  id: string;
  activityType: "run" | "walk" | "hike";
  category: RunCategory | "all";  // "all" for a single-speed activity's one bucket (walk/hike)
  kind: "time" | "speed";         // single-speed activities only ever have "speed": no fixed
                                   // category distance to derive a "time" PR from
  value: number;                  // seconds for kind "time", m/s for kind "speed"
  runId: string;                  // links back to the run that set this PR
  achievedAt: string;
}>
```

---

## Run ranks (`runRanks.ts`)

Source: [`packages/server/src/routes/runRanks.ts`](../../packages/server/src/routes/runRanks.ts)

The cardio analog of [Ranks](#ranks-ranksts) above; see
[rank-engine.md](../concepts/rank-engine.md#cardio-ranks-running-walking-hiking) for the two rank
shapes (running's five categories vs. walking/hiking's single bucket), the Riegel-adjustment step,
and why manual runs never appear here (rank recompute only ever runs for GPS-tracked activities).

### `GET /api/runs/ranks`
Every rank bucket with a computed rank for one activity type, sorted by `lp` descending. As in
`GET /api/ranks`, the current rank and next target have decay applied.

Query: `{ activityType?: "run" | "walk" | "hike" }`, defaults to `"run"`. Every rank bucket in
the response belongs to this one activity type; fetch each activity type separately (the client's
`runRankStore` does this and combines the results).

Response `200`:
```ts
Array<{
  activityType: "run" | "walk" | "hike";
  category: RunCategory | "all";  // "all" for a single-speed activity's one bucket (walk/hike)
  tier: Tier;
  division: number;
  lp: number;
  bestSpeedMps: number | null;    // Riegel-adjusted for running; raw average speed for walk/hike
  trust: "real" | "derived" | "synthetic" | null;
  nextTargetSpeedMps: number | null;
  // Peak snapshot: null only for a row never recomputed since peak tracking was added; a normal
  // row always has both set together. Mirrors `routes/ranks.ts`'s own peakTier/peakDivision.
  peakTier: Tier | null;
  peakDivision: number | null;
}>
```

---

## Runs (`runs.ts`)

Source: [`packages/server/src/routes/runs.ts`](../../packages/server/src/routes/runs.ts) ·
Tests: [`tests/server/routes/runs.test.ts`](../../tests/server/routes/runs.test.ts)

Both file-import and manual-entry paths converge on the same `runs`/`run_points` tables; see
`services/runImportService.ts`.

`POST /api/runs/import`, `POST /api/runs/healthconnect`, and `POST /api/runs` are each rate-limited
to 20 requests per minute per user, due to the file-parsing/rank-recompute cost each one triggers.

Common run shape (`runResponse`):
```ts
{
  id: string;
  source: "gpx" | "fit" | "manual" | "healthconnect";
  activityType: "run" | "walk" | "hike" | "other"; // "run"/"walk"/"hike" get a rank ladder;
                                                     // "other" earns XP/streak only
  name: string | null;
  startedAt: Date;
  distanceM: number;
  durationS: number;
  avgPaceSPerKm: number | null;
  avgHr: number | null;
  elevationGainM: number | null;
  plannedRouteId: string | null;
  clientId: string;
}
```

### `GET /api/runs`
Query (both optional): `limit` (1 to 100, default 50) and `cursor` (opaque, from the `nextCursor` of
the page before).

- Without `limit` and `cursor`, the answer is `Array<runResponse>`, the newest 50 runs, most recent
  first. This is the shape that older clients read.
- With either one, the answer is a page: `{ items: Array<runResponse>; nextCursor: string | null }`.
  `nextCursor` is `null` on the last page. Runs are ordered by `startedAt` and then by `id`, both
  descending, so runs with the same start time never repeat or drop out at a page edge.
- A `limit` outside 1 to 100 or a `cursor` that this route did not issue gives `400 invalid_request`.

### `GET /api/runs/:id`
Includes the full GPS point array (route map + replay).

Params: `{ id: string }`

Response `200`: `runResponse & { points: Array<{ runId: string; idx: number; t: Date; lat: number; lon: number; ele: number | null; hr: number | null; cadence: number | null }> }`

Notable statuses: `404 { error: "not_found" }` if the run doesn't exist.

### `POST /api/runs/import`
Multipart GPX/FIT file upload. **No `schema.body`**: this route is multipart, not JSON, so
validation happens inline in the handler rather than via a declared Zod schema.

Request: `multipart/form-data` with a `file` part. The app's live recorder also sends these text
fields, all optional, which must come **before** the file part:

- `clientId` (8 to 64 letters, digits or `-`): the idempotency key. A second upload with the same
  value returns the stored run unchanged.
- `name`: the run's name, cut to 200 characters. An empty value stores no name. Without the field,
  the file name is the name.
- `plannedRouteId`: links the run to a planned route. An unknown or foreign id stores the run
  without a link.
- `timeZone`: the device's IANA time zone, for the
  [day the run counts for](../concepts/xp-and-streaks.md#which-day-an-activity-counts-for). The
  web and Android file import sends it too.

Limits: 10 MiB per file, one file, 10 fields of
1024 bytes, and 100000 track points in the file. The server ignores a second file and any field
over the limit. A very detailed GPX export can reach the size limit after several hours of activity;
a FIT export of the same activity is much smaller.

Response `201`: `runResponse` (source `"gpx"` or `"fit"` depending on the file).

Notable statuses (all inline, not the generic `invalid_request` shape):
- `400 { "error": "no_file" }`: no file part in the multipart body
- `400 { "error": "invalid_request" }`: a malformed `clientId` or an empty `plannedRouteId`
- `413 { "error": "payload_too_large" }`: the file is over 10 MiB
- `406 { "error": "bad_request" }`: the request is not multipart
- `400 { "error": "unsupported_format", "detail": string }`: unrecognized file extension
- `400 { "error": "parse_failed", "detail": string }`: recognized extension, but the file
  couldn't be parsed or holds more than 100000 track points (thrown as `RunParseError`)
- `400 { "error": "parse_failed", "detail": "file_too_complex" }`: reading the file needs more
  memory or time than the parser gets
- `429 { "error": "server_busy" }`: too many files wait to be read

### `POST /api/runs/healthconnect`
Native in-app import via `capacitor-health`. `platformId` (Health Connect's own record id) is the
idempotency key: replaying the same `platformId` returns the same run's `id` instead of
duplicating it. `workoutType` is Health Connect's own raw exercise-type string (e.g. `"RUNNING"`,
`"WALKING"`, `"HIKING"`, `"BIKING"`); classified server-side into an `activityType` via the
registry in `cardioActivities.ts`, so the mapping stays re-classifiable without a client release.

`points` may be empty for a workout Health Connect withheld the route for (consent not granted for
that specific record, or no route ever recorded); in that case `distanceM`/`durationS` (the
watch's own aggregate) are the fallback and `startedAt` is required, since there's no first point
to derive it from. At least one of `points` or `distanceM`+`durationS` must be present; a payload
with neither is rejected. A route-less import still earns XP/streak, but never a rank: no GPS
trace to independently check the claimed distance against.

Request body:
```ts
{
  platformId: string;    // min length 1
  name?: string | null;
  workoutType: string;   // min length 1, Health Connect's raw exercise-type string
  startedAt?: Date;      // coerced; required when points is empty
  distanceM?: number;    // positive; required (with durationS) when points is empty
  durationS?: number;    // positive
  points?: Array<{
    t: Date;               // coerced
    lat: number;
    lon: number;
    ele?: number | null;
    hr?: number | null;
  }>;                     // defaults to []
  localDate?: string;    // "YYYY-MM-DD", the device's day at the run's start
}
```

Response `200` (not 201; this is an idempotent upsert): `runResponse`.

This route accepts a body of up to 10 MiB, because a long route exceeds the app-wide 1 MiB limit
(see `routes/runs.ts`). A larger body gets `413 { "error": "payload_too_large" }`.

Notable statuses: `400 { "error": "parse_failed", "detail": "no_route_or_distance" }`: neither a
usable route nor a distance/duration fallback was present. `detail` is a machine-readable code here
(not prose): the client maps it to a translated message via `lib/errorMessages.ts`'s
`serverErrorMessage()`.

### `DELETE /api/runs/:id`
Cascades to `run_points` via FK. For a GPS-tracked run, the rank, peak, rank events and PRs of its
bucket (see [Run ranks](#run-ranks-runranksts) above) are
[rebuilt from the remaining runs](../concepts/rank-engine.md#rebuild-from-history).
Deliberately leaves that date's streak credit alone even if this was the day's only run.

Params: `{ id: string }` · Response `200`: `{ ok: true }` · `404` if the run doesn't exist.

### `POST /api/runs`
Manual run entry: no file.

Request body:
```ts
{
  name?: string | null;
  startedAt: Date;               // coerced
  distanceM: number;              // positive
  durationS: number;              // positive
  plannedRouteId?: string | null; // links this run back to a planned route (see Planned Routes below)
  elevationGainM?: number | null; // manual entry has no GPS track to derive this from, so it's taken as-is
  activityType?: "run" | "walk" | "hike" | "other"; // defaults to "run"
  localDate?: string;             // "YYYY-MM-DD", the device's day at startedAt
}
```

Response `201`: `runResponse` with `source: "manual"`. Note `runResponse` itself (shared by every
`/api/runs*` endpoint) also carries `plannedRouteId: string | null`, set here, always `null` for
GPX/FIT/Health Connect imports.

---

## Settings (`settings.ts`)

Source: [`packages/server/src/routes/settings.ts`](../../packages/server/src/routes/settings.ts) ·
Tests: [`tests/server/routes/settings.test.ts`](../../tests/server/routes/settings.test.ts)

Every setting here is one k/v row (`readJsonSetting`/`writeJsonSetting`), scoped by `user_id`
alongside the key; resolves to a single owner identity today (see the Auth section above), but
already per-user underneath. `null` distinguishes "never configured" from "configured to an empty
value."

### `GET /api/settings/profile` / `PUT /api/settings/profile`
Onboarding profile: sex, birth year, experience level, workouts/week.

`GET` response `200`:
```ts
Partial<{
  sex: "male" | "female";
  birthYear: number;
  experienceLevel: "beginner" | "intermediate" | "advanced";
  workoutsPerWeek: number;
}> | null   // null until onboarding has been completed once
```

`PUT` request body:
```ts
{
  sex?: "male" | "female";
  birthYear?: number;              // 1900..currentYear
  experienceLevel?: "beginner" | "intermediate" | "advanced";
  workoutsPerWeek?: number;        // int, 1-14
  // Convenience only, not itself part of the stored/returned profile:
  currentWeightKg?: number;        // positive, <=400; also upserts today's bodyweightLogs entry
  localDate?: string;              // "YYYY-MM-DD", the client's today: the date of that entry
}
```
`PUT` **merges** into the existing profile rather than replacing it wholesale. Response `200`:
same shape as the `GET` (without `currentWeightKg`).

### `GET /api/settings/equipment` / `PUT /api/settings/equipment`
Owned-equipment filter, used by routine suggestions.

`GET` response `200`: `{ equipment: string[] | null }` (`null` = never configured, `[]` would
mean "configured to own nothing"; the two are kept distinct).

`PUT` request body: `{ equipment: string[] }` · Response `200`: echoes the same body.

### `GET /api/settings/gym` / `PUT /api/settings/gym`
Bar weights per bar type + owned plate inventory, used to compute "how to load the barbell."

`GET` response `200`:
```ts
{
  barWeights: {
    barbell?: number;    // positive, <=50
    "ez-bar"?: number;    // positive, <=50
    "trap-bar"?: number;  // positive, <=50
    dumbbell?: number;    // positive, <=10 (adjustable-dumbbell handle)
  };
  plates: Array<{ weightKg: number; count: number }>; // weightKg positive, count int >= 0
} | null   // null until gym setup has ever been configured
```

`PUT` request body: same shape (non-nullable) · Response `200`: echoes the same body.

---

## Streak (`streak.ts`)

Source: [`packages/server/src/routes/streak.ts`](../../packages/server/src/routes/streak.ts) ·
Tests: [`tests/server/routes/streak.test.ts`](../../tests/server/routes/streak.test.ts)

### `GET /api/streak`
Query: `date?: string` (`"YYYY-MM-DD"`, the client's local today; ignored when it is more than one
day from the UTC date).

Current streak and the rest days that the current week still allows (`tokensRemaining`). The
allowance comes from the training profile's `workoutsPerWeek`; the rules and the meaning of "today"
are in [xp-and-streaks.md](../concepts/xp-and-streaks.md#streaks-and-the-weekly-rest-allowance).

Response `200`: `{ streak: number; tokensRemaining: number }`

---

## Sync (`sync.ts`)

Source: [`packages/server/src/routes/sync.ts`](../../packages/server/src/routes/sync.ts) ·
Tests: [`tests/server/routes/sync.test.ts`](../../tests/server/routes/sync.test.ts) ·
Item schemas: [`packages/shared/src/sync/contract.ts`](../../packages/shared/src/sync/contract.ts) ·
Service (per-item behavior in full): [`packages/server/src/services/syncService.ts`](../../packages/server/src/services/syncService.ts)

The offline outbox flush endpoint: the heart of Liftr's offline-first design. This route only
validates; per-item idempotency/plausibility/XP decisions live in `syncService.ts`.

`POST /api/sync` is rate-limited to 60 requests per minute per user.

### `POST /api/sync`
Applies a batch of client-generated mutation items in order.

Request body:
```ts
{
  items: Array<
    | { clientId: string; type: "start_workout"; payload: {
        id: string;                    // client-generated (crypto.randomUUID()); server upserts on this id
        routineId?: string | null;
        startedAt: Date;                // coerced
        exercises: Array<{ id: string; exerciseId: string; orderIndex: number }>;
      } }
    | { clientId: string; type: "log_set"; payload: {
        workoutExerciseId: string;
        setIndex: number;               // int, >= 0
        weightKg: number | null;        // >= 0
        reps: number;                    // int, >= 0
        rpe?: number | null;
        kind?: "normal" | "warmup" | "failure" | "dropset"; // default "normal"
        notes?: string | null;
        loggedAt: Date;                  // coerced
      } }
    | { clientId: string; type: "finish_workout"; payload: {
        workoutId: string;
        endedAt: Date;                    // coerced
        pausedSeconds?: number;            // int, default 0; clamped to 0..SYNC_MAX_PAUSED_SECONDS
        notes?: string | null;
        localDate?: string;                // "YYYY-MM-DD", the device's day at endedAt; see
                                           // xp-and-streaks.md for the fallback to the UTC date
      } }
    | { clientId: string; type: "add_exercise"; payload: {
        id: string;                        // client-generated
        workoutId: string;
        exerciseId: string;
        orderIndex: number;
      } }
    | { clientId: string; type: "delete_set"; payload: {
        workoutId: string;
        setClientId: string;               // the clientId of the log_set that created the set
      } }
  >;   // min 1, max 200 items per batch
}
```

Response `200` (no explicit response schema; shape from `SyncResult` in `syncService.ts`):
```ts
{
  results: Array<{
    clientId: string;
    status: "created" | "already_synced" | "error";
    serverId?: string;
    error?: string;              // set when status is "error" (e.g. "unknown_exercise", "unknown_workout_exercise", "implausible_set")
    // finish_workout results only:
    ranks?: Array<{
      exerciseId: string; rankedUp: boolean;
      newPr: { kind: string; value: number } | null;
      tier: string; division: number; lp: number; prevLp: number;
      plausibilityReason: "pace" | "improbable_jump" | "exceeds_ceiling" | null;
    }>;
    consistencyBonusXp?: number;
    varietyBonusXp?: number;
  }>;
}
```

Notable statuses: `400 invalid_request` for an empty `items` array, a missing `items` field, a
batch over the 200-item cap, or an item without a non-empty string `clientId`. Every other
per-item failure is **not** an HTTP error: it's `status: "error"` inside an otherwise-`200`
response, so one bad item in a batch doesn't fail the rest. An item that fails its schema (an
unrecognized `type`, a missing or out-of-range field) gets `error: "invalid_item"`.

`delete_set` removes one logged set and rebuilds that exercise's ranks, PRs and rank events from
the sets that remain. It is idempotent: a set that is already gone, or that belongs to another
workout or user, returns `already_synced` and is not touched. Update the server before the
clients: a server without `delete_set` answers it with `invalid_item`, and the client keeps the
item queued until the server knows it.

---

## Workouts (`workouts.ts`)

Source: [`packages/server/src/routes/workouts.ts`](../../packages/server/src/routes/workouts.ts) ·
Tests: [`tests/server/routes/workouts.test.ts`](../../tests/server/routes/workouts.test.ts)

### `POST /api/workouts`
Starts a session. Idempotent on `clientId`: replaying the same `clientId` returns the existing
workout (status `200`) instead of creating a duplicate (status `201` on first creation).

Request body:
```ts
{
  clientId: string;               // min length 1
  routineId?: string | null;
  startedAt: Date;                 // coerced
  exerciseIds?: string[];          // default []; snapshot of the routine's order at session start
}
```

Response: `201` (created) or `200` (already existed) with the workout row (no explicit response
schema declared).

### `PATCH /api/workouts/:id`
Finish / update paused-seconds / notes.

Params: `{ id: string }` · Body:
```ts
{ endedAt?: Date; pausedSeconds?: number; notes?: string } // pausedSeconds: int, >= 0
```

Response `200`: `{ ok: true }`

Notable statuses: `404` if the workout doesn't exist or belongs to another user.

### `GET /api/workouts/:id`
Full detail for the history detail view and share cards.

Params: `{ id: string }` (no response schema declared)

Response `200`: the workout with `workoutExercises[].sets[]`, each set carrying a computed
`isPr: boolean` (collapsed from a joined `prs` existence check; history/share views previously
hardcoded this to `false`).

Notable statuses: `404 { error: "not_found" }` if the workout doesn't exist.

### `DELETE /api/workouts/:id`
Deletes the workout and cascades to its exercises and sets. The rank, peak, rank events and PRs of
each exercise it counted for are
[rebuilt from the remaining history](../concepts/rank-engine.md#rebuild-from-history): see
[`services/workoutService.ts`](../../packages/server/src/services/workoutService.ts).

Params: `{ id: string }` · Response `200`: `{ ok: true }` · `404` if the workout doesn't exist.

---

## XP (`xp.ts`)

Source: [`packages/server/src/routes/xp.ts`](../../packages/server/src/routes/xp.ts) ·
Tests: [`tests/server/routes/xp.test.ts`](../../tests/server/routes/xp.test.ts)

### `GET /api/xp`
Total XP across every logged non-warmup set + every logged run + the two session-level bonuses +
the resulting level. Strength and running XP converge into this one global total/level; see
[xp-and-streaks.md](../concepts/xp-and-streaks.md#one-level-two-disciplines). Aggregation lives in
`services/xpService.ts`'s `getXpSummary`.

Response `200`:
```ts
{
  totalXp: number;
  level: number;
  xpIntoLevel: number;
  xpForNextLevel: number;
  progressPercent: number;
}
```

---

## Non-`/api` endpoints

Registered directly in `app.ts`, outside the per-file route registrations above:

- `GET /api/health` (the one route here that is under `/api/`): `{ ok: true, service: "liftr", version: <server version> }` (Zod-validated
  response schema). **Public** (no token required), deliberately
  exempted in the auth `onRequest` hook alongside the public auth routes, since liveness checks
  (Docker healthchecks, the CI boot-smoke test, monitoring) need to reach it with no credentials.
  `service`/`version` also let a native client tell a real Liftr instance apart from any other
  server answering on that host/path, and detect a client/server version mismatch; see
  `useServerConnection.ts`'s `checkServerIdentity`/`checkVersionMismatch`.
- `GET /images/*`: static file server rooted at `LIFTR_IMAGES_DIR`, only registered if that
  directory exists on disk at startup.
- `GET /*`: serves the built client SPA from `LIFTR_CLIENT_DIST`, only registered if that
  directory exists on disk at startup (in dev, the client runs on its own Vite dev server instead).
