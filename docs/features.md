# Features

A tour of what Liftr actually does today, organized by area. This is a description of shipped,
built functionality: for planned or in-progress work, see [`ROADMAP.md`](ROADMAP.md).

## Workout logging

The core loop: start a routine (or an empty freeform workout), log sets, finish. Every set input
defaults to your last-time weight/reps or the routine's target, so you're rarely typing a number
from scratch. Reps and weight are one- or two-tap entries via a stepper control, not a form.

- **Set kinds** beyond a plain working set: warm-up sets, drop sets, and other set-kind tagging
  so your history and rank calculations know which sets should count toward strength standards.
- **RPE and notes capture**, off the primary logging path: you can attach perceived-effort and a
  free-text note to a set, but neither is required to log it; "Satz speichern" never blocks on
  them.
- **Rest timer** with multiple states (idle/running/overdue), tuned to stay out of the way between
  sets.
- **A mobile exercise rail** for jumping between exercises mid-workout without leaving the active
  logging screen.
- **Warm-up ramp suggestions** computed from your working weight, so you don't have to plan your
  own warm-up sets by hand.
- **Plate-math calculator** that works out which plates go on the bar for a target weight, given
  your configured bar and available plate sizes.
- **A Finish Sequence** at the end of a workout: a short beat-by-beat reveal of what you earned
  this session: XP, streak/variety bonuses, rank-ups (with a distinct glowing badge ring for a
  genuine rank-up vs. a muted one for a plausibility-discounted session), and new PRs, with a
  direct link into the Records ledger.
- **A non-modal sync indicator** showing pending/offline state without blocking the screen.

## The rank system

Every lift gets a rank: nine tiers from Initiate to Apex, each split into divisions (more near
the bottom for frequent early rank-ups, down to a single division at Apex). Ranks are computed
from real strength standards where they exist (bodyweight-relative ratios for barbell classics)
and honest, clearly-marked estimates where they don't: an estimated number carries a small `≈`
so the app never claims more precision than it has.

- **Peak and current rank are separate.** Peak is a ratchet: once earned, it's never taken back,
  even if your bodyweight shifts or a standard gets recalibrated later. Current rank can soften
  after weeks away from an exercise (a 3-week grace period, then a gradual decay, always floored
  at the bottom of your peak's own tier: never below it), and climbs back with a session-by-
  session buffed recovery gain rather than resetting instantly.
- **Corroboration gate:** a new best result only becomes (or advances) your peak once it's been
  matched or beaten on a second, separate day: so one fluke set can't permanently define your
  rank for an exercise.
- **A plausibility gate** quietly discounts (never discards) a session's XP/rank contribution if
  it looks structurally implausible: an unrealistic sets-per-minute pace, an improbable same-
  session jump versus your stored peak, or a value beyond a sane ceiling. The exact thresholds
  aren't surfaced in the UI, only a general "this looked off" note when it fires.
- **Overall Rank** rolls your strongest, most-trusted lifts into one headline number, weighted
  toward real barbell numbers so a single obscure accessory exercise can't drag it around.
- Rank UI includes a **tier ladder** view (click-to-expand divisions), a **rank distribution
  donut**, a **progress chart**, and a **rank-up calendar** marking when and which rank-ups (and
  flagged/discounted sessions) happened.
- **Personal Records ledger** (`/records`): a dedicated page tracking your best-ever numbers per
  exercise, linked from both the Ranks page and the Finish Sequence.

## XP, levels, and streaks

XP is deliberately "flavour on top" of rank, not a second competing progression system.

- **Levels** from a decelerating curve tuned so a single session can't skip several levels at
  once (day one pins to level 1; XP requirements grow non-linearly from there).
- **Consistency and variety bonuses**: one-time-per-session XP for showing up regularly and for
  training a muscle group you haven't hit recently, on top of per-set XP.
- **Streaks that allow the rest days of your own weekly plan**: each week from Monday to Sunday
  allows 7 minus your workouts per week, so a planned rest day never resets the streak
  ([rules](concepts/xp-and-streaks.md#streaks-and-the-weekly-rest-allowance)).
- A discounted-XP path for plausibility-flagged sessions (see above), so implausible sessions
  still earn *something*, just progressively less, never zero.

## Recovery

The **Recovery Zone** looks at your recent training load and gives a plain green-light/rest-day
read for today: an explicit heuristic, not a claim to know your physiology, surfaced as an
`ErholungszoneCard` on the Overview page.

## Cardio (running, walking, hiking)

Cardio is a first-class second discipline alongside lifting, with no third-party dependency\*:
and, since the run XP/rank parity work, that's true of progression too, not just import/display:
cardio activities earn XP and rank exactly like sets do. Beyond running, Health Connect imports
now recognize walking and hiking as their own activity types (previously either dropped or
scored against the running ladder), plus any other cardio activity as XP/streak-only.

- **GPX/FIT file import** from any watch or app you already own: explicitly chosen over a Strava
  API integration, which was evaluated and rejected to avoid a load-bearing dependency on a
  third party's rate limits, paywalls, or terms.
- **Health Connect import** on Android, checked opportunistically on app resume (no background
  service) via the `capacitor-health` plugin, to remove the manual GPX/FIT export ritual where
  Health Connect is available. A check looks back past the previous one for late watch syncs, and
  retries a failed upload. A workout Health Connect withheld the route for (consent not
  granted for that record, or no route ever recorded) still imports: with XP/streak credit, just
  no rank: instead of silently vanishing. A **Diagnose page** (Profil → Konto & App) shows every
  sync's outcome per workout, including why one was skipped, with a re-scan control to re-check
  the last 30/90 days.
- **Run detail view** with a rendered route map and a **replay** of the run.
- **Live GPS tracking** of a run. The Android app keeps recording with the screen off. A run that
  could not be saved, for example offline or after an app restart, stays on the device until you
  save or discard it.
- **Manual run entry** as a fallback when there's no file/device data, with real inline
  validation errors instead of just disabling the save button.
- A combined **workout/runs switcher** so both disciplines live in one place in the UI.
- **Cardio activities earn XP and rank.** Every logged activity (manual or GPS-tracked) earns XP
  that feeds the same global level as strength XP: see
  [xp-and-streaks.md](concepts/xp-and-streaks.md#cardio-xp). A GPS-tracked run gets ranked into
  one of five distance categories (Mile/5K/10K/Half Marathon/Marathon); a GPS-tracked walk or
  hike gets ranked on its own single speed-based bucket instead (no fixed distances) once it
  clears a minimum distance/duration: each with its own peak/current rank, corroboration, decay,
  and PRs, same mechanics as the strength rank system, run in parallel, not blended into it.
  Walking and hiking don't count toward the dedicated Overall Runner Rank aggregate (only running
  does); the app says so. Any other cardio activity (cycling, rowing, ...) earns XP/streak only,
  never rank: there's no honest standards data to rank it against yet. Manual entries (no GPS
  track to independently verify) are XP-only, never rank-eligible regardless of activity type.
  See [rank-engine.md](concepts/rank-engine.md#cardio-ranks-running-walking-hiking).

\* Map tiles load through your own server (from OpenStreetMap, EOX and the official state orthophoto services) unless you switch them off in Profile. One opt-in exception on the server: planned-route creation can call OpenRouteService for road-snapped
distance/elevation if you set `LIFTR_ORS_API_KEY`: unset by default, gracefully degrades to
straight-line distance, and self-hostable via `LIFTR_ORS_BASE_URL` to remove the third party
entirely. See [SECURITY.md](SECURITY.md#outbound-requests) and
[ADR 0007](adr/0007-openrouteservice-external-routing-exception.md).

## Routines and planning

- **Routine builder wizard** with a guided path (pick exercises, arrange them, review) and a
  faster path for experienced users who don't need the guided flow.
- **Drag-to-reorder** exercises within a routine.
- **Equipment-substitution copy** that names the specific missing equipment rather than a generic
  "can't do this exercise" message, when your configured equipment doesn't cover a routine.
- **Mesocycle planning**: an optional multi-week (2-16 week) structured block you can attach to
  a routine from the not-started routine list, kept off the routine card itself so it doesn't add
  visual weight to the one-tap "start today's workout" path.
- **Custom exercises**: add your own exercise (with muscle tags) alongside the curated catalog,
  with correct name display and slug transliteration (including non-ASCII names). A custom
  exercise is shared: every user of the server sees it, so keep private data out of its name. Names
  are limited to 80 characters, and one user can add 200 custom exercises.
- **Strecken planen**: Wegpunkte auf einer Karte setzen; die App berechnet automatisch Distanz und
  Höhenmeter (via OpenRouteService, optional) und merkt sich die Strecke zum späteren Start. Mit
  „Schleife schließen“ ergänzt die App eine Rückweg-Kurve, die in der Richtung weiterläuft, in der
  du unterwegs warst: die gesetzten Punkte lassen sich danach frei verschieben oder löschen.

## Exercise catalog

A curated set of roughly 94 exercises (not an 800+-exercise dump) biased toward movements with
real or derivable strength standards, each with:

- A demo (photo where sourced, otherwise a graceful icon fallback) and an info panel covering
  target muscles, instructions, and stats.
- Muscle-group tagging feeding an interactive **muscle figure/diagram**.
- Full exercise history per exercise.
- An **attributions page** crediting every third-party photo source (free-exercise-db, wger)
  by license, since the catalog leans on openly-licensed images rather than original photography.

## Profile and settings

- **Onboarding**: a skippable, staged first-run flow covering welcome, experience level,
  training frequency, equipment (including bodyweight and dumbbell-handle weight), and available
  plates, so rank/warm-up/plate-math all have real numbers to work from from day one.
- **Bodyweight tracking** with a trend chart.
- **Account settings**: change your username, password, or display name from your own profile.
- **Session management**: list your active sessions (multi-device) and revoke any of them; a
  member (not the owner) can also delete their own account. Owners additionally get an invite-code
  flow for adding new members and can list/remove member accounts. See
  [`docs/SECURITY.md`](SECURITY.md#auth-model) and [ADR 0006](adr/0006-multi-user-hardening.md) for the
  underlying model.
- **Data export** as one ZIP (JSON, GPX tracks for runs, CSV), so your data is genuinely yours to take with you. It is an export, not a backup: the app cannot restore from it.
- **Light/dark theme**, defaulting from first-launch preference (no OS-preference auto-switching
  beyond that initial default).
- **Share cards**: a generated image summarizing a workout (muscle groups worked, exercises,
  tier badge) suitable for sharing outside the app.

## PWA / offline

- **Installable PWA**: "Add to Home Screen," no app store required, on top of a Vue 3 +
  Ionic/Capacitor client.
- **Offline-first logging.** Every mutation writes to IndexedDB first and queues in an outbox
  that flushes opportunistically (network reconnect, app focus/resume): see
  `docs/adr/0003-offline-first-outbox-sync.md`. Logging a set never blocks on the network.
  Service-worker caching keeps the app shell, exercise catalog/images, and other API reads
  available offline too.
- **Self-hosted, real accounts.** Runs on your own server, data lives in one SQLite file you can
  back up or move; the owner and any invited members log in with their own username/password, but
  there's no third-party cloud account and no analytics. A few requests do go to third parties (map tiles, the update check, optional routing): see the table in [SECURITY.md](SECURITY.md#outbound-requests)\*\*.

\*\* With one opt-in exception: planned-route creation can call OpenRouteService for road-snapped
distance/elevation if you set `LIFTR_ORS_API_KEY`: unset by default, gracefully degrades to
straight-line distance, and self-hostable via `LIFTR_ORS_BASE_URL` to remove the third party
entirely. See [SECURITY.md](SECURITY.md#outbound-requests) and
[ADR 0007](adr/0007-openrouteservice-external-routing-exception.md).

## Stack, for reference

Vue 3 + Ionic/Capacitor (client) · Fastify + SQLite/Drizzle (server) · TypeScript throughout in a
pnpm monorepo, with a shared, framework-free `@liftr/shared` package holding all the pure rank/
XP/recovery/plate math so client and server compute identical results.
