<img src="docs/assets/banner.svg" alt="Liftr: log a set, watch your rank move" width="100%" />

<p align="center">
  <a href="LICENSE"><img alt="license: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-5ba0ff?style=flat-square" /></a>
  <a href="https://github.com/LetsGaming/liftr/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/LetsGaming/liftr/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://github.com/LetsGaming/liftr/releases/latest"><img alt="latest release" src="https://img.shields.io/github/v/release/LetsGaming/liftr?style=flat-square&color=1e5fd0" /></a>
  <img alt="self-hosted" src="https://img.shields.io/badge/self--hosted-8fb4ff?style=flat-square" />
  <img alt="offline-first PWA" src="https://img.shields.io/badge/offline--first-PWA-1c2233?style=flat-square" />
</p>

# Liftr

**A self-hosted, open-source workout and running tracker that gives every lift a real rank:
so progress is something you can see, not just something you hope is happening.**

Liftr is a strength- and running-tracker PWA you run on your own hardware: log sets and runs from
your phone, get a rank per exercise built on real strength standards (or an honest, clearly-marked
estimate where none exist), and keep every rep in one SQLite file that never leaves your network
unless you say so. No ads, no analytics, no subscription, no cloud account required: install it
to your home screen like a native app and it works even with zero signal in the gym.

<p align="center"><sub>Free. Open source. Runs on hardware you already own.</sub></p>

## See it

<p align="center">
  <img src="docs/assets/screenshots/overview.png" width="23%" alt="Overview: recovery zone, today's routine, overall rank" />
  <img src="docs/assets/screenshots/workout.png" width="23%" alt="Mid-workout: the current set, last time's weight and reps" />
  <img src="docs/assets/screenshots/ranks.png" width="23%" alt="Rank ladder across nine tiers" />
  <img src="docs/assets/screenshots/runs.png" width="23%" alt="Running ranks, based on real pace standards" />
</p>

## Get it running

```bash
cp .env.example .env
docker compose up --build -d
```

Open `http://localhost:3001/`: first visit prompts the owner to set a password and asks for the
setup code, which `docker compose logs liftr` shows. The owner's username is `owner`. No token or extra config is needed. The port
is open only on the machine that runs Docker. From there, invite anyone else in your household via
a time-limited code from the members screen; everyone gets their own login.

**To use Liftr from a phone or another computer you need HTTPS**: put a reverse proxy with a
certificate from a public authority in front of it
([example](docs/operations/docker-deployment.md#behind-a-reverse-proxy)). The Android app does not
connect to an `http://` address, and the web app warns on one and cannot work offline there.

<details>
<summary><b>Running from source instead</b></summary>
<br>

```bash
pnpm install
pnpm dev
```

That starts the Fastify API and the Vue client together against a local SQLite file. See
[`docs/operations/docker-deployment.md`](docs/operations/docker-deployment.md) for the full
production/Docker path (backups, updates, reverse-proxy notes) and
[`docs/guides/local-development.md`](docs/guides/local-development.md) for contributing to the
codebase itself.

</details>

## The core loop

<img src="docs/assets/loop.svg" alt="Log a set, rank moves, recover and repeat" width="100%" />

Open the app mid-workout, not before it. Start a routine and the set you're about to do is already
on screen, last time's weight and reps right next to the input, so you never have to think "what
did I lift last week." Log it in one or two taps.

Every lift has a rank, based on real strength standards where they exist and honest estimates
where they don't (marked with a small `≈`, no pretending). Hit a rank once and it's locked in as
your peak for good, even if your bodyweight shifts. Your current rank can soften if you stop
training a lift for more than three weeks, never below the bottom of your peak's tier. Once you
train it again, it climbs back over the next sessions, faster than the first time.

The Recovery Zone reads your recent training load and tells you plainly if today's a green light
or a rest day. Streaks allow the rest days of your own weekly plan, because the point is
protecting motivation, not punishing a Tuesday.

## What's in it

- <img src="docs/assets/icon-dumbbell.svg" width="16" height="16" align="absmiddle" alt="" /> **A rank for almost every lift**, not just squat/bench/deadlift: nine tiers, real strength standards
- <img src="docs/assets/icon-run.svg" width="16" height="16" align="absmiddle" alt="" /> **Runs, walks, and hikes count too**: import GPX/FIT from any watch or Health Connect, no Strava required, each with its own pace-based rank
- <img src="docs/assets/icon-offline.svg" width="16" height="16" align="absmiddle" alt="" /> **Installable PWA that works offline.** Log a set in a basement gym with zero signal, it syncs later
- <img src="docs/assets/icon-lock.svg" width="16" height="16" align="absmiddle" alt="" /> **Self-hosted, no ads, no analytics**: the whole household can have their own login, and your training data stays on your own server
- <img src="docs/assets/icon-database.svg" width="16" height="16" align="absmiddle" alt="" /> **One SQLite file.** Back it up, move it, own it

## The ladder

| Tier | What it means |
|---|---|
| Initiate | You showed up and logged real numbers. Everyone starts here. |
| Apprentice | Building a real base. |
| Trainee | Training with real weight, momentum building. |
| Athlete | Consistent, solid lifting: the floor most lifters live on. |
| Lifter | Visibly, genuinely strong. |
| Advanced | Strong relative to standard, the tier that starts turning heads. |
| Elite | Rare air. |
| Expert | The standards here assume years of dedicated training. |
| Apex | The top of the curve. One real milestone, not another grind: getting here on even one lift is a genuine feat. |

Nine tiers per exercise, each split into divisions: more of them near the bottom (Initiate has
five) so early rank-ups come often, tapering to a single division at Apex, plus one **Overall
Rank** that rolls your strongest lifts into a single headline number.

## Why it's built this way

Progression only stays motivating if it's honest. A rank that goes up for reasons you don't
understand, or vanishes for reasons outside your control, stops feeling like a game and starts
feeling like noise. Every design call in Liftr (the peak/current split, the trust markers on
estimated numbers, the streak forgiveness) exists to keep the numbers fair.

## Who it's for

You want a **Hevy**, **Strong**, or **Strava**-style tracker, but you'd rather own the database than
trust a company's roadmap with your training history. Liftr trades a polished multi-platform app
store presence for that ownership: it's a single-maintainer project, self-hosted only, with
no companion cloud service and no plans for one. If that trade sounds right, it's built for you.

## Documentation

| | |
|---|---|
| [`docs/README.md`](docs/README.md) | Full documentation map |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | How the app is put together |
| [`docs/reference/http-api.md`](docs/reference/http-api.md) | HTTP API reference |
| [`docs/operations/docker-deployment.md`](docs/operations/docker-deployment.md) | Deploying for real |
| [`docs/operations/runbook.md`](docs/operations/runbook.md) | Password reset, recompute, upgrade, rollback |
| [`docs/guides/local-development.md`](docs/guides/local-development.md) | Local dev setup |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | What's shipped, what's open |

Tests live under `tests/`, mirroring the package layout (`tests/server/services/<name>.test.ts` for
`packages/server/src/services/<name>.ts`, and so on): run them with `pnpm test`; see
`tests/README.md` for the conventions if you're adding to them.

## Contributing

Issues and PRs are welcome: see [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md) for the workflow
this repo actually enforces, and please follow the [Code of Conduct](CODE_OF_CONDUCT.md). Found a
vulnerability? See [`docs/SECURITY.md`](docs/SECURITY.md) for how to report it.

## License

Liftr is licensed under [AGPL-3.0](LICENSE): self-host it freely, fork it, modify it: but if you
run a modified copy of Liftr as a service for other people, you must make your source available to
them too.

Third-party packages keep their own licences: `pnpm licenses list` prints every one. The FIT file parser is [fit-file-parser](https://github.com/jimmykane/fit-parser) (MIT) with its `buffer` dependency (MIT). Liftr used to ship `@garmin/fitsdk` and no longer does, because its licence does not allow redistribution under AGPL-3.0 as far as we can tell.

## Stack

Vue 3 + Ionic/Capacitor (installable PWA) · Fastify + SQLite/Drizzle · TypeScript throughout, in a pnpm monorepo.

## Outbound requests

Your training data stays on your server. The parts of the product that talk to third parties are
listed here, with what the other side learns. Details: [docs/SECURITY.md](docs/SECURITY.md#outbound-requests).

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

The update check and the map tiles can be switched off in Profile, under "Konto & App". Both are on
by default. The switches work offline, take effect at once, and apply to the device and to every
account on it. With tiles off, maps show the route line on a plain background and a short note
says why. Turning tiles off also deletes the tile caches that older versions stored on the device.

---

<p align="center"><sub>One household's home gym, one server, your data stays with you.*</sub> <img src="docs/assets/icon-dumbbell.svg" width="14" height="14" align="absmiddle" alt="" /></p>

<sub>\* Some requests go to third parties: see [Outbound requests](#outbound-requests). You can switch off map tiles
and the update check in Profile. Planned-route road snapping is opt-in and self-hostable via `LIFTR_ORS_BASE_URL`
([ADR 0007](docs/adr/0007-openrouteservice-external-routing-exception.md)).</sub>
