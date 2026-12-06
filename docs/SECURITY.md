# Security

Liftr's security posture is scoped to what it actually is today: a self-hosted tracker meant to
sit behind your own reverse proxy on your own network, with real per-person accounts (an owner
plus any invited members) rather than one shared identity. This document describes what's
actually implemented, not an aspirational threat model. (The 2026-09-14 pentest audit and its
hardening implementation plan that this posture was originally verified against have since been
removed from the repo; this document reflects the current, post-hardening state directly.)

## Auth model

Every `/api/*` request except the public routes below carries a session bearer token, checked
against the `sessions` table (`registerAuthGate` in `packages/server/src/auth.ts` calls
`requireAuth`, and decides on the matched route, not on the raw URL), resolving to a real per-person `userId`/`role` set on
`request.userId`/`request.role` for the rest of the request to use (this used to live in a
separate `userContext.ts` module; it's since been merged into `auth.ts`'s `requireAuth`: see
[ADR 0006](adr/0006-multi-user-hardening.md) for the schema/scoping groundwork this login system
was built on).

- **Routes without a bearer token** (`PUBLIC_API_ROUTES` in `auth.ts`), each with its own check:
  `GET /api/auth/status` (none, it only says whether setup is done); `POST /api/auth/setup` (the
  setup code, and a limit of 10 tries per 15 minutes per client address); `POST /api/auth/login`
  (the password, with the three login limits below); `POST /api/auth/register` (a valid invite code,
  10 tries per 15 minutes per client address); `GET /api/health` (none, it returns only `ok`, the service
  name and version); `GET /api/tiles/:provider/:z/:x/:y` (a signed, one-hour tile token in the query
  that `GET /api/tiles/token` issues to a signed-in user, see
  [Outbound requests](#outbound-requests)). Owner-only routes (`/api/members/*`,
  `/api/diagnostics/*`) need a session and then answer `403 owner_only` to a member. The
  limits per route are in [http-api.md](reference/http-api.md#limits-and-refusals-per-route).
- **First-run setup**: `POST /api/auth/setup` sets the owner's password once
  (`GET /api/auth/status` reports `needsSetup` so the client knows whether to show setup or login).
  It requires a setup code (`packages/server/src/lib/setupCode.ts`), so that reaching the server
  first is not enough to claim it: the caller must also read the server log. While no owner password
  exists, each start logs the code; `LIFTR_SETUP_CODE` presets it. It is held in memory only. The
  password is written only while none is set, so two concurrent setups give one success. A second
  attempt after setup is done returns `409`.
- **Invite-based onboarding**: the owner generates a time-limited (24h) invite code
  (`POST /api/members/invite`, owner-only), which a new person redeems via
  `POST /api/auth/register` to create a `member`-role account. Redemption is a conditional DB
  update, safe under concurrent registration attempts against the same code
  (`packages/server/src/repositories/authRepository.ts`'s `redeemInviteCode`).
- **Passwords**: hashed with scrypt (`packages/server/src/lib/passwords.ts`), stored as
  `scrypt:N:r:p:salt:hash`, never plaintext. Minimum 8 characters, plus a small embedded
  common-password blocklist (`packages/server/src/lib/commonPasswords.ts`) rejecting trivially
  guessable passwords like `password1` or `aaaaaaaa` even when they meet the length floor.
- **Sessions**: a login/setup/register success issues a 32-byte random session token
  (Node's CSPRNG); only its SHA-256 hash is stored server-side (`packages/server/src/lib/
  sessionTokens.ts`), so reading the database doesn't hand out usable tokens. Logging out, or an
  owner removing a member, invalidates the token immediately: no stale-session window.
- **Session lifetime: idle window + absolute cap**: every session row carries two independent
  expiries (`packages/db/src/schema.ts`'s `sessions.expiresAt`/`absoluteExpiresAt`). `expiresAt` is
  a 30-day idle window that slides forward on every authenticated request
  (`authRepository.ts`'s `touchSession`), so a session in regular use never hits it.
  `absoluteExpiresAt` is a 90-day hard ceiling set once at creation and never renewed:
  `touchSession` clamps the sliding window so it can never push a session past this cap. This
  bounds how long a *stolen* token stays valid even under continuous active use by whoever stole
  it, which a purely-sliding expiry (the pre-hardening design) could not.
- **Session visibility and revocation**: `GET /api/auth/sessions` lists every active session for
  the current user (a coarse device label derived from the session's stored `User-Agent`: display
  only, never compared during auth, since a UA string is trivially spoofed by whoever already has
  the token), with `DELETE /api/auth/sessions/:id` (scoped to the caller's own sessions: another
  user's session id 404s) and `DELETE /api/auth/sessions` (revoke everything but the current
  session) alongside it. This is the "see and sign out other devices" UI a Discord/WhatsApp user
  would expect, and the previously-missing half of session hardening: revocation existed (logout,
  member removal) but nothing let a user see or kill a *specific other* session.
- **Credential changes auto-revoke other sessions**: `PATCH /api/auth/me/password` and
  `PATCH /api/auth/me/username` both call `deleteOtherSessionsForUser` on success, signing out
  every session but the one that made the change. A stolen token can therefore be evicted by
  changing the password/username from any still-trusted device, without needing to enumerate or
  individually revoke the attacker's session.
- **Rate limiting**: the unauthenticated routes that accept a credential are limited per 15
  minutes with `@fastify/rate-limit`. `login` first allows 60 tries per client address, whatever
  the username; a try it refuses counts nowhere else and starts no password hash. Then it allows 10
  tries per client address and username, so
  bad tries from one address do not lock that user elsewhere. A looser limit of 50 tries per
  username, from all addresses together, bounds guessing from many addresses; a try that the first
  limit refuses does not count toward it. Existing and unknown usernames have the same limits and
  answers, but separate counters: each store keeps its last 5000 keys, and in one store a flood of
  made-up names would reset the counters of a real account. `setup` and `register` allow 10 tries per client address
  (a username in the key would let an invite-code guesser pick a new one on each try). An IPv6
  client is counted by its /64 network. The two password-gated PATCH routes above allow 10 tries per
  authenticated `userId` (`lib/rateLimit.ts`'s `userRateLimit`). The counters are in memory, so a
  restart clears them.
- **The client address behind a proxy**: without `LIFTR_TRUST_PROXY`, every client behind a reverse
  proxy has the proxy's address, and the per-address limits act on all of them together: the whole
  household shares the cap of 60 login tries, successful ones included. Set it as
  described in [docker-deployment.md](operations/docker-deployment.md#behind-a-reverse-proxy).
  Whoever can connect from a trusted address can claim any client address.
- **Password hashing load**: one scrypt run holds about 128 MiB. At most two run at once and a
  short queue waits (`packages/server/src/lib/passwords.ts`); beyond that the server answers `429`
  (`{ "error": "server_busy" }`), so parallel logins cannot exceed the container's memory limit.
- **Username enumeration resistance**: a nonexistent username still pays the full scrypt cost
  against a dummy hash before returning `401`, so a wrong-password check and an unknown-username
  check take statistically indistinguishable time (`routes/auth.ts`'s `dummyPasswordHashPromise`).
  The credential-change routes don't need this: the caller is already authenticated, so there's no
  username to enumerate. The login limits leave one gap: a flood of more than 5000 made-up names can
  push out the counters of an unknown name but not those of an existing one, so someone who locks a
  name, floods, and tries it again can learn whether it exists. With the cap of 60 tries per client
  address, the flood needs more than 80 client addresses (IPv6: /64 networks) within 15 minutes.
- This is still deliberately minimal for a homelab-scale app: the design bet is that the reverse
  proxy in front of Liftr is the outer perimeter, real per-person login is the inner gate, and
  neither replaces the other. If you're exposing Liftr beyond your own trusted network, put real
  auth (e.g. your reverse proxy's own access control, a VPN) in front of it too rather than relying
  on the login system alone.
- **Forgotten-password recovery**: there is still no email/SMTP anywhere in this app, so recovery
  is a host-side CLI, `pnpm reset-password -- --user <username> --password '<new password>'`
  (`packages/server/src/resetPassword.ts`), which hashes the new password and signs the user out
  everywhere. In a Docker install, use the command in the
  [operator runbook](operations/runbook.md#reset-a-password) instead. Host filesystem access to the server's SQLite file is the root of trust here: the
  same bargain as any other self-hosted admin task (`pnpm db:migrate`, editing `.env`). The owner
  account is deliberately excluded from both self-deletion routes (`DELETE /api/auth/me` and
  `DELETE /api/members/:id`): this is unchanged by the CLI, which only ever resets a password,
  never deletes an account.

## Transport and stored data

HTTPS is required. The server itself speaks plain HTTP, so a reverse proxy ends TLS
([example](operations/docker-deployment.md#behind-a-reverse-proxy)); passwords and session tokens
cross the network unencrypted without it.

- **Android app**: the
  [network security config](../packages/client/android/app/src/main/res/xml/network_security_config.xml)
  allows cleartext only to `localhost` and `127.0.0.1`, and the app refuses another `http://` server
  address. Certificates are checked against Android's system authorities only, so self-signed and
  user-added authorities do not work.
- **Web app**: where the browser reports no secure context (plain `http://` to another machine), it
  warns on the login screens and at the top of the profile page. It does not block: the server cannot
  know whether a proxy in front of it ends TLS.
- **Backups**: the app sets `android:allowBackup="false"`, and its
  [data extraction rules](../packages/client/android/app/src/main/res/xml/data_extraction_rules.xml)
  exclude all of its data (session token, unsent entries) from cloud backups and from device-to-device
  transfers on Android 12 and newer. No transfer between real phones was tested.

## CORS

`packages/server/src/app.ts` registers `@fastify/cors` with `origin: corsOrigin(env.allowedOrigins)`.
Unset (`LIFTR_ALLOWED_ORIGINS`, the default), CORS reflects any origin. `env.ts`'s own comment
explains why that's an acceptable default rather than an oversight: auth here is a session bearer
token sent in a header, not a cookie, so a malicious page gaining CORS "permission" to call the API
still can't read the token out of another origin's `localStorage`: cookie-based auth would make
an open CORS policy a real CSRF risk, but a header-based token doesn't have that failure mode the
same way. This calculus is re-flagged (not changed) in the pentest audit as a "should the default
flip to fail-closed now" product decision, since real per-person passwords raise the stakes of a
leaked token compared to the original single shared `LIFTR_TOKEN`: `LIFTR_ALLOWED_ORIGINS`
already exists and works when set.

Set `LIFTR_ALLOWED_ORIGINS` (a comma-separated allow-list, e.g. `https://liftr.example.com`) once
the server is reachable beyond the reverse proxy's own trusted network, to lock CORS down to known
origins for real. `corsOrigin` always appends the native app's own WebView origins
(`NATIVE_APP_ORIGINS` in `app.ts`: `https://localhost` and `capacitor://localhost`) on top of
whatever you list: those are the Capacitor app itself, not your deployment domain, so don't add
them by hand and don't worry that a locked-down allow-list will lock the app out.

## File upload handling

Run imports (GPX/FIT) come in via `@fastify/multipart`, registered in `app.ts` with
`MULTIPART_LIMITS`: 10 MiB per file, one file, and 10 fields of 1024 bytes per request. A file over
the size limit gets a `413`, and a further file or field is ignored. The parsers stop at
`RUN_LIMITS.pointsMax` (100000) track points.

Each file is parsed in a child process (`packages/server/src/lib/parseRunFile.ts`) with the heap and
time limits in `PARSE_LIMITS`. A file over a limit gets `400`, and only that child ends. One child
runs at a time and a few requests wait; further ones get `429 server_busy`. The child gets the file
over the process channel, writes no file, and does not get the server's environment, so it holds none
of its secrets in memory. It runs as the same user, so this is a resource limit and not a sandbox.
On Linux the child asks the kernel to end it first when memory runs out, and it ends itself when the
server is gone.

A client error (any `4xx`, also from a plugin) is answered with its status and logged as a warning.
It is not written to the error log or the Diagnostics page.

Format validation (`packages/server/src/services/runImportService.ts`, `importRunFile`) is by
filename extension (`.gpx` / `.fit`): anything else is rejected as
`UnsupportedFileFormatError` before parsing. The actual GPX/FIT parsers
(`packages/server/src/gpx.ts`, `packages/server/src/fit.ts`) are the real content-validation
boundary: malformed content throws `RunParseError`, which the route handler
(`packages/server/src/routes/runs.ts`) maps to a `400` rather than a `500` or an unhandled crash.
There's no separate magic-byte/MIME sniff ahead of the parser: the parser itself is what decides
whether the bytes are a valid file. Every member of the instance can upload, so the parsers treat
each file as untrusted input.

The `/api/export.zip` route (`packages/server/src/routes/export.ts`) is a read-only data
export (not a backup), not an upload path: see `packages/server/src/services/exportService.ts` for what it
includes. It holds only the signed-in user's data and never password hashes, sessions or invite codes. Its CSV output (`packages/server/src/csv.ts`) escapes a leading `=`, `+`, `-`, or `@`
with a `'` prefix to prevent formula/DDE injection when a note field is opened in a spreadsheet
app.

## Request limits and error handling

- `Fastify({ bodyLimit: 1_048_576, ... })` caps every request body at 1MB (Fastify's own default,
  made explicit); free-text fields (`routine.name`, `workouts.notes`, `sets.notes`) additionally
  cap at 500 characters via their Zod schemas, so an oversized request cleanly `400`s/`413`s
  instead of surfacing as a bare `500`. `POST /api/runs/healthconnect` alone allows 10 MiB for
  long GPS routes. The auth check runs before the body is read.
- Every response carries security headers via `@fastify/helmet` (`X-Content-Type-Options`,
  `X-Frame-Options`, `Strict-Transport-Security` over HTTPS): `contentSecurityPolicy` is left
  off since this server also serves the client PWA as static files and a hand-tuned CSP for that
  bundle is a separate, larger task.
- `/api/sync`'s per-item error handling logs unexpected exceptions server-side and returns a fixed
  `internal_error` string to the client, rather than the raw driver/constraint message: the same
  posture every other route's central error handler already had (see
  [http-api.md](reference/http-api.md#error-shapes)).

## Shared custom exercises and caching

- A custom exercise is a shared addition to the exercise list. Every user of the server sees its
  name, movement pattern, equipment and muscle tags. It holds no other personal data, and the
  creator id is never sent to a client. A custom exercise without a creator stays usable by all.
  Do not type private data into an exercise name.
- Creating one is limited: field lengths, 30 muscle entries, 200 custom exercises per user and 30
  creations per hour per user (see [http-api.md](reference/http-api.md#limits-and-refusals-per-route)).
- Every `/api/` answer carries `Cache-Control: no-store`, so no browser or shared cache keeps user
  data. The one exception is a map tile (`200` only): `private, max-age=...`. The static catalog
  images under `/images/` and the client files hold no user data and carry the static default
  (`public, max-age=0`).

## Outbound requests

Every request that Liftr sends to a third party is in this table. The same table is in the
[README](../README.md#outbound-requests).

| Sent by | To | Why | What the other side learns | When | Switch |
| --- | --- | --- | --- | --- | --- |
| Browser or phone app | Your Liftr server | Map tiles, the release check, a short-lived tile token | Your IP address, which tiles you open (roughly where you look), that you check for updates | Whenever a map is on screen, and for the release check at app launch, when you open Profile and when you tap "Check for updates" | Profile, "Load map tiles" and "Check for app updates" (per device) |
| Server | `tile.openstreetmap.org` (OpenStreetMap) | Standard map tiles, cached on the server for at least 7 days | The server's IP address, the server's User-Agent with the operator contact, tile numbers (zoom, x, y: roughly where someone looks). Not your device | Only for a tile a signed-in user asks for and the server does not have fresh | Profile, "Load map tiles" (per device: with tiles off the phone sends no tile request) |
| Server | `tiles.maps.eox.at` (EOX) | Satellite overview tiles worldwide, and wherever no state service answers (Sentinel-2 cloudless 2017, 10 m) | Same as above | Same, after someone picks the satellite view | Same |
| Server | The official orthophoto services of the states: `www.wmts.nrw.de`, `wmtsod1.bayernwolke.de`, `www.gds-srv.hessen.de`, `geo4.service24.rlp.de`, `opendata.lgln.niedersachsen.de`, `geodienste.hamburg.de`, `dienste.gdi-sh.de`, `geodienste.bremen.de`, `gdi.berlin.de`, `isk.geobasis-bb.de`, `www.geodaten-mv.de`, `geodienste.sachsen.de`, `www.geoproxy.geoportal-th.de`, `geoportal.saarland.de` | Satellite tiles from zoom 15 inside Germany, one service per state (not Baden-Württemberg and Sachsen-Anhalt: their services were not usable on 2026-12-06) | Same as above | Same, for tiles inside that state. A tile near a state border can ask the neighbour state too | Same |
| Server | `api.github.com` | Latest release, cached for 3 hours, so the app can offer an update | The server's IP address, the server's User-Agent. Not your device | At most about every 3 hours, when a signed-in device asks | Profile, "Check for app updates" (per device: with the check off the phone sends no request) |
| Phone app (Android only) | `github.com`, then `release-assets.githubusercontent.com` | The update itself | IP address, user agent, the file you download | Only when you tap "Update now" in the update sheet (or "Try again" after a lost connection) | Do not tap it, or switch the update check off |
| Server | OpenRouteService (`LIFTR_ORS_BASE_URL`, default `api.openrouteservice.org`) | Road-snapped distance and elevation for planned routes | Every waypoint coordinate of the route, your API key, the server's IP address | When you create, update or preview a planned route, and only with `LIFTR_ORS_API_KEY` set | Leave the key unset, or self-host ORS |
| Server (catalog bootstrap before the server starts) | `wger.de` | Equipment data, exercise photos | The server's IP address, the exercise IDs it asks for | First start, first start of a new catalog version, and while an earlier download is incomplete | None. No user data is sent |
| Server (catalog bootstrap) | `raw.githubusercontent.com` | free-exercise-db exercise data and photos, wger muscle figures | The server's IP address | Same as above | None. No user data is sent |

Border data: © GeoBasis-DE / BKG (2026), dl-de/by-2-0, vereinfacht (state borders that choose the satellite service for a tile).

Everything else stays on your own server. These are the answers for the rest of the product,
found by searching the client, server and ingest code, the Dockerfile and entrypoint, and the
Android project:

- No analytics, crash reporting or telemetry: none in the client, the server or the Android
  build.
- No scripts, fonts or styles from third parties. The app loads them from your server.
- Health Connect runs on the device. The app reads it and sends the result only to your server.
- The Android build has no Firebase SDK and no `google-services.json`. Its location plugin uses
  Google Play services location (`play-services-location`) on the device to read the GPS position.
  That is an operating system service, not a request that Liftr sends.
- Android WebView Safe Browsing is on by default in every app and would check the URLs the WebView
  opens with Google. The Android build switches it off (`android.webkit.WebView.EnableSafeBrowsing`
  is `false` in the manifest, the documented opt-out for all WebViews of an app), and it opts out of
  the optional WebView diagnostic upload (`android.webkit.WebView.MetricsOptOut`). A phone can
  still send data to its vendor through the system, outside Liftr's control.
- Web location: the run recorder in a browser asks the browser for a position. Some browsers
  answer that through a network location service of their vendor (Wi-Fi and cell data go to that
  vendor). That is the browser's behavior, not a request from Liftr, and it only happens when you
  allow location for the site.
- Map tiles and the release check go through your server: the phone or browser never contacts the
  tile providers or GitHub for them. Your server still sees the request, with your IP address.

The update check and the map tiles can be switched off in Profile, under "Konto & App". Both are
on by default. The switches work offline and take effect at once. They are stored on the device,
not on the server, so they apply to the device and to every account on it. With tiles off, maps show
the route line on a plain background and a short note says why, and the app sends no tile request
and no token request.

### Map tiles and the release check through the server

The reasons, the provider licences read on 2026-12-06 and what was rejected are in
[ADR 0015](adr/0015-tile-and-release-relay.md). The rules in force
(`packages/server/src/routes/externalProxy.ts`, `lib/upstreamFetch.ts`, `lib/tileCache.ts`,
`lib/tileToken.ts`):

- **Token.** `GET /api/tiles/token` (bearer auth) returns a token for one hour:
  `<expiry>.<user id>.<signature>`, an HMAC-SHA256 with a 32 byte secret that the server creates
  once in `app_meta` (`tileTokenSecret`). The secret is in the database and in its backups, like
  password hashes. It is never in git, logs, errors or answers. Tiles carry the token as `?t=`
  because an image tag cannot send headers. The tile route checks it with a constant-time compare
  and rejects a missing, malformed, expired, tampered or deleted-user token with 401. A token grants
  map tiles only and is not revoked by logging out.
- **No open relay.** The upstream URL is built from a fixed table of hosts (OpenStreetMap, EOX, the official
  state orthophoto services listed in the outbound table) and `api.github.com`; nothing from the request goes into a host or a path except integers checked
  against the zoom (provider `osm` 0 to 19, `satellite` 0 to 18). https only, redirects refused,
  5 second timeout, 200 KB cap (512 KB for a transparent PNG of a border tile) that also holds when upstream hides the length, content type
  `image/png` or `image/jpeg` and bytes that match it.
- **Nothing of the user goes upstream.** No cookie, bearer token, client address or Referer. The
  User-Agent is `Liftr/<version> (+<project URL>; contact: <LIFTR_OPERATOR_CONTACT>)`. The contact
  must be printable ASCII of up to 200 characters, otherwise the project URL is used, so it cannot
  add a header line.
- **Cache.** `<data>/tile-cache/<provider>/<z>/<x>_<y>.tile`, so one provider's tile never answers
  for another and no request text reaches a path. It is capped at `LIFTR_TILE_CACHE_MB` (default
  500) and drops the oldest tiles first. A tile stays fresh for the upstream lifetime, at least
  7 days, and is served stale when upstream fails. Only the tile a user asked for is fetched: the
  server never prefetches.
- **Limits.** 600 tiles per minute per user (by the user in the token), 20 release requests and
  120 token requests per minute per user. Tiles that are not in the cache cost an upstream fetch and
  have their own budget: 120 per minute per user and 300 per minute for all users. When a budget is
  spent, or a request waits more than 8 seconds for one of the 6 upstream slots, the server serves
  the stale copy if it has one and otherwise answers 503 with `Retry-After`. The queue serves the
  user who was served longest ago first. One upstream request per tile runs at a time.
- **Logs.** The token in `?t=` is a credential for an hour, so no log line and no stored error carries
  the raw tile url: the query is replaced by `t=redacted`.
- **Satellite source per tile.** From zoom 15 the server looks up the state of the tile centre in a
  small committed table of simplified state borders (`packages/shared/src/map/germanyStates.json`,
  built by `scripts/build-german-states.mjs` from BKG VG2500, never downloaded at runtime) and asks that
  state's official orthophoto service. Below zoom 15, abroad and for a switched-off state, EOX answers. A
  tile near a border is asked as a transparent PNG: an empty, partly empty or colour-filled answer is not
  a tile, the neighbour state is asked (up to three services), then EOX. A WMS exception document, a
  non-image, a tiny blank image and a transparent PNG are never stored as a tile. A tile that a state
  answered with nothing usable keeps its EOX stand-in for 24 hours; a failure keeps it for 10 minutes. Only an
  unreachable service (timeout, network error, 5xx, 429) makes the server skip that state for one
  minute: one bad answer affects one tile only. Each state service has its own cap, 3 requests at once
  and 120 a minute, so one state cannot be hammered (a WMS renders every tile at the state); beyond it
  EOX answers. One tile uses one unit of the fetch budget but can cause up to four upstream requests
  (three states and EOX). NRW answers JPEG for covered ground and PNG for none. Bayern is not asked for
  border tiles (it paints outside ground white). To switch a state on or off, see ADR 0015.
- **Service worker.** It stores no tiles. Old tile caches are deleted when the new service worker
  activates and when tiles are switched off.
- **Release check.** `GET /api/app-release` returns the latest release of the project (tag,
  notes, APK link on `github.com/LetsGaming/liftr/releases/download/` only, SHA-256 digest when
  GitHub gives one). The server asks GitHub at most every 3 hours with ETag revalidation and serves
  the last answer when GitHub fails, answers 403 or 429.
- **In-app update (Android).** The app downloads the APK itself from the address of that release
  (`https://github.com/LetsGaming/liftr/releases/download/v<X.Y.Z>/liftr-<X.Y.Z>.apk`, redirects only
  to `release-assets.githubusercontent.com`) and installs it through `PackageInstaller`. Java
  checks the address, every redirect, the SHA-256 digest of the release, the package name, a higher
  version code and equal signing certificates before it asks to install, and hashes the bytes again
  while it writes them into the install session. A release without a digest is refused. The digest
  comes through your Liftr server, so a hostile server could name another file with its digest. Android
  still refuses an update that is not signed with the same key as the installed app, and that key is
  the real protection. The app asks for "Install unknown apps" once (permission
  `REQUEST_INSTALL_PACKAGES`). `LIFTR_DEV_RELEASE_FILE` (a test release file for the update check)
  is honoured only when `NODE_ENV` is exactly `development` or `test` (the Docker image sets `production`). Details: [ADR 0016](adr/0016-in-app-android-update.md).

### OpenRouteService

With `LIFTR_ORS_API_KEY` configured, planned-route creation/update/preview
(`packages/server/src/routes/plannedRoutes.ts`) sends every waypoint coordinate set to
OpenRouteService (`LIFTR_ORS_BASE_URL`, default `https://api.openrouteservice.org`): or to a
self-hosted ORS instance, if `LIFTR_ORS_BASE_URL` points there instead: to resolve road-snapped
distance and elevation. It is the only request the running server sends with the content of a user's action. Tile and
release requests (above) carry no user data: only tile numbers and a User-Agent.

The key is opt-in: unset by default, and unset is a fully supported state (straight-line distance,
no elevation), not a degraded error path. Self-hosting your own ORS instance and pointing
`LIFTR_ORS_BASE_URL` at it removes the third party from this feature entirely. See
[ADR 0007](adr/0007-openrouteservice-external-routing-exception.md) for the full reasoning, and
[environment-variables.md](reference/environment-variables.md) for all three `LIFTR_ORS_*`
variables.

### Catalog and image downloads

The bootstrap step that runs before the server sends requests to wger (`wger.de`) and GitHub
(`raw.githubusercontent.com`) for exercise data, photos and muscle figures. It does so on a first
start, on the first start of a new catalog version, and while an earlier download is not
complete. These requests carry no user data, but both hosts see the server's address.

## Where secrets live

- Per-person passwords and session tokens (see [Auth model](#auth-model) above): stored hashed in
  the SQLite database itself, not as environment/config secrets. There's no `LIFTR_TOKEN` or
  similar shared secret to manage anymore.
- `LIFTR_ORS_API_KEY`: the OpenRouteService API key (see above), if configured. Environment
  variable only, never committed.
- Android release-signing secrets (the release keystore and its passwords, used by
  `.github/workflows/release.yml`): see
  [`docs/operations/android-release-signing.md`](operations/android-release-signing.md) for how
  those are generated, stored as GitHub Actions repo secrets, and rotated. Not duplicated here.

## Reporting a security issue

Liftr is a personal, self-hosted, single-maintainer project: there's no formal disclosure
program, bug bounty, or CVE process, and setting one up wouldn't match the size or shape of the
project. If you find a security issue, the practical options are:

- Open a GitHub issue (fine for anything that isn't immediately exploitable against a live
  deployment other than your own: since each install is self-hosted, most findings only affect
  the reporter's own instance).
- Or contact the maintainer directly if you'd rather not post details publicly first.

Either way is genuinely fine for a project this size: don't hold back a report waiting for a
process that doesn't exist here.
