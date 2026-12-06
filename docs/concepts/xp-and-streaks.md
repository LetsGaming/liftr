# XP, levels, and streaks

Rank ([rank-engine.md](./rank-engine.md)) is the primary reward in Liftr. XP and levels are
**flavour on top of it, never a gate or a replacement**: the audit is explicit about this: "no
new reward currencies... don't add a third, fourth, fifth thing to track, deepen what exists."
Everything in this document computes client-side too (all of it lives in
`packages/shared/src/math/xp.ts` and `packages/shared/src/streak/streak.ts`, pure functions with
no DB access), specifically so it works with no round trip while offline.

## Per-set XP

`computeSetXp(weightKg, reps, tier, repeatOccurrence, plausibilityMultiplier)` in `xp.ts` computes
one set's XP. Three things worth knowing that aren't obvious from the signature:

**It no longer scales with the weight you typed.** Every set uses a nominal
`BODYWEIGHT_NOMINAL_LOAD_KG` as its base load, regardless of what you actually lifted. XP
magnitude comes from `reps × tier multiplier × repeat-decay × plausibility`, not from load. The
`weightKg` parameter is still there and still matters, but only indirectly: see the anti-cheat
note below.

**It scales with the exercise's current rank tier** (`TIER_XP_MULTIPLIER`, 0.9× at Initiate up to
1.75× at Apex), so grinding light accessory work forever doesn't out-earn a lifter actually
climbing a demanding lift's tiers.

**It decays toward a floor, not to zero, on repetition.** `repeatSetMultiplier(occurrence)`
computes `1 / (1 + REPEAT_XP_DECAY_STEP * (occurrence - 1))`, floored at
`REPEAT_XP_FLOOR_MULTIPLIER` (0.5). Doing the exact same exercise/weight/reps combo repeatedly
still earns *something*, just progressively less, which nudges a lifter toward more weight or
more reps rather than punishing them for training the same exercise at all.

### The load-bucket anti-cheat

Since XP magnitude no longer depends on typed weight, a naive implementation would let someone
dodge `repeatSetMultiplier`'s decay forever by nudging the typed weight by a fraction of a kg
between otherwise-identical sets: each "new" weight would look like a first-ever occurrence.
`quantizeLoadForDecay` closes this by bucketing weight in **log space** (fixed-width bands in
`ln(weightKg)`, not a naive `weightKg / step`, which is a no-op; see the function's own comment
for why the naive version always collapses to the same constant). This gives a genuinely
load-proportional bucket width: 0.5kg is a big jump on a 10kg lift but negligible on a 200kg one.
The bucket only feeds the repeat-decay *occurrence key* in `computePerSetXp`, never the XP
magnitude itself.

### Per-set XP over a history: `computePerSetXp`

`computePerSetXp(sets)` is the **single source of truth** for what each set earned: it sorts the
sets chronologically, tracks per-`exerciseId|loadBucket|reps` occurrence counts, and applies
`computeSetXp` with the right occurrence number. It returns a map from set id to XP. A warm-up
set gets 0 and does not count as an occurrence. `computeTotalXp` is the sum of that map.

The XP summary, the history list and the finish screen all read this one map, over the whole set
history, because a set's XP depends on the sets before it. A workout's XP is its set XP, its
consistency bonus and its variety bonus, each rounded to whole XP with `roundXp`, then added. So
the XP of the workouts in the history list adds up to the total in the summary, and a figure shown
to the user is always a whole number. Do not re-sum `computeSetXp` anywhere, or the repeat-decay
silently stops applying.

## Cardio XP

`computeRunXp(runs)` in `packages/shared/src/math/runXp.ts` is the cardio-side sibling of
`computeTotalXp` above: same anti-grinding philosophy (decay toward a floor on repetition, never
to zero), adapted for the fact that, unlike a repeated identical set, two different distances
genuinely are different activities. Covers all four activity types (run, walk, hike, other):

- **Linear in distance (run/walk/hike), linear in duration (other).** A single activity's base XP
  is `(distanceM / 1000) * cardioXpPerKm(activityType)` for run/walk/hike: unlike `computeSetXp`,
  which deliberately flattens out the weight typed, an activity's raw magnitude legitimately
  scales with how far it covered. `"other"` (cycling, rowing, ...) pays by time instead
  (`(durationS / 60) * OTHER_XP_PER_MINUTE`), since distance isn't comparable across those
  activity types. Each activity has its own per-km/per-minute rate, declared on its registry entry
  in `cardioActivities.ts`: running pays the most, walking the least of the distance-based three,
  hiking in between. The anti-grinding protection lives entirely in the decay term below, not in
  the base formula.
- **Repeat-distance decay keys on a rounded distance *bucket*, namespaced by activity type.**
  Runs/walks/hikes are quantized to the nearest 500m (`quantizeDistanceForDecay`) before being
  tracked as an "occurrence" of that bucket; `"other"` quantizes on a 10-minute duration bucket
  instead. The occurrence key (`runDecayKey`) is prefixed by activity type
  (e.g. `"run:10"` vs. `"walk:10"`), so a daily walk can't burn down the decay counter for the
  user's runs of the same distance, or vice versa: each activity type gets its own independent
  occurrence sequence. The decay curve itself (`repeatRunMultiplier`) reuses the exact same shape
  and constants as `repeatSetMultiplier`.
- **Manual entries are XP-only, always at full multiplier.** `plausibilityMultiplier` on
  `RunXpInput` defaults to 1: the cardio-specific plausibility gate
  ([rank-engine.md](./rank-engine.md#cardio-ranks-running-walking-hiking)) never runs against a
  manual entry, since there are no `run_points` to independently check `distanceM` against. A
  GPS-tracked activity's XP is discounted by that same multiplier the same way its rank
  contribution is (for run/walk/hike: `"other"` never earns rank at all, see rank-engine.md).
- **A source bonus for Health Connect imports.** An activity imported from Android Health Connect
  gets an 8% XP bonus over a GPX-imported or manually-logged one
  (`HEALTHCONNECT_XP_BONUS_MULTIPLIER = 1.08`), applied unconditionally on top of the plausibility
  multiplier and the repeat-distance decay above, for every activity type alike: the bonus
  rewards corroboration fidelity (watch-derived GPS+HR vs. phone-only), not the activity's
  modality:

  ```
  total += baseCardioXp(activityType, distanceM, durationS) * repeatRunMultiplier(occurrence) * plausibilityMultiplier * sourceBonus
  ```

  where `sourceBonus` is `1.08` iff `run.source === "healthconnect"`, else `1`.
- **Pure, no persistence.** `computeRunXp` sums a full cardio history fresh on every read (called
  by `getRunXpSummary`, the server-side summary), matching the "no XP ledger table" invariant
  `computeTotalXp` already established for strength.

### One level, three disciplines

Cardio and strength XP are **not** tracked as separate totals feeding separate level curves.
Whatever `computeRunXp` returns (across running, walking, hiking, and other cardio alike) is added
straight into the same total that `computeTotalXp` feeds, and that combined total is what
`computeLevel` converts into a level: there's exactly one global level, the same "no new reward
currencies" principle the rest of this document already commits to. A lifter who never does cardio
and a runner who never lifts climb the same curve; someone who does both just gets there from two
directions at once.

## Session-level bonuses

Two bonuses fire **once per finished workout**, computed in `syncService.ts`'s
`applyFinishWorkout` and frozen onto the `workouts` row (`consistencyBonusXp`/`varietyBonusXp`):
same "freeze a derived value once at finish-time" convention `plausibilityMultiplier` already
established, rather than re-deriving it on every later read.

### Consistency bonus

`computeConsistencyBonus(streakDays)` = `CONSISTENCY_BASE + CONSISTENCY_SCALE * sqrt(min(streakDays,
CONSISTENCY_STREAK_CAP))`. `Math.sqrt` of a capped streak length is deliberate: it rises fast
early (day 1 already feels like a real reward) and flattens smoothly, **never dips**, and has no
threshold to "reset and re-farm": this is what guarantees maintaining a streak is always at
least as good as breaking and rebuilding one. The cap (`CONSISTENCY_STREAK_CAP`, ~75 days) keeps
the term visibly climbing through a beginner's entire early habit-forming period rather than
plateauing over years.

Structurally un-fabricable by construction: it requires genuine, calendar-spread finished
workouts via the same `computeStreak` mechanism described below: there's no
separate "consistency counter" to fake independently of actually training.

### Variety bonus

`computeVarietyBonus(newMuscleCount)` = `VARIETY_PER_MUSCLE × min(newMuscleCount,
VARIETY_MAX_MUSCLES_PER_SESSION)`. `newMuscleCount` is a plain factual diff: primary-role muscles
trained *this* session that weren't trained in the session that ended before this one
(computed in `syncService.ts` via `findPrimaryMuscleSlugsForWorkout`, comparing against
`findPreviousFinishedWorkout`). A user's first-ever finished session counts every trained muscle
as "new" since there's nothing to compare against yet.

This is additive-only by construction (`newMuscleCount` can never be negative), so it never reads
as a penalty, and it's a diff against the user's *own* prior session, never a full-body checklist
it never punishes specialization. `syncService.ts` also returns the actual `newMuscleSlugs` list
(not just the count) so the client's finish sequence can name them ("Schultern zum ersten Mal seit
letztem Training") rather than showing a bare number.

### Deleting a workout or run

XP is summed from what exists, so a delete takes away the XP of the deleted sets or run, and with a
workout also its own two frozen bonuses. The bonuses of other workouts stay as they were frozen,
even where the deleted workout fed their streak length or muscle comparison. The XP of remaining
sets can change in both directions, because it depends on the current rank tier of the exercise and
on the repeat count. A delete does not remove the day from the streak.

## Level curve

`computeLevel(totalXp)` in `xp.ts`: `level = floor((totalXp / LEVEL_XP_SCALE) ^
LEVEL_CURVE_EXPONENT)`. This replaced an older `floor(sqrt(totalXp / 100))` curve, and the reason
why is a good illustration of how these systems can silently drift out of calibration: the old
curve was calibrated back when total XP was *only* the per-set sum. The 2026-09-04 streak/XP
redesign then stacked the two session-level bonuses above it (up to ~4000 XP combined per
session) **without rescaling the curve**, so a single first session (a few thousand XP) blew straight past
level 6's threshold, and the curve ran away to level 69 by month 6.

`LEVEL_XP_SCALE` is sized to roughly one first session's total XP, which is what pins day 1
to exactly level 1. `LEVEL_CURVE_EXPONENT` (0.8) sits between 1.0 (a pure "one level per session"
line that never decelerates) and the old curve's implicit deceleration: early sessions still
grant close to a level each, then growth visibly slows. `xpAtLevel(level)` is the exact inverse,
exported as the single source of truth for "how much XP does level N require" rather than
re-deriving it at each call site. `computeLevel` re-establishes the defining invariant
(`xpAtLevel(level) <= xp < xpAtLevel(level + 1)`) via small correction loops after the initial
`Math.pow`-based guess, guarding against a floating-point round-trip landing a hair under an
integer level boundary. See the worked sizing table at the bottom of `xp.ts` for the full pacing
comparison against the old curve.

## Streaks and the weekly rest allowance

`computeStreak(activityDates, now, workoutsPerWeek)` in `packages/shared/src/streak/streak.ts` is
computed **fresh from a set of activity dates on every read**, not incrementally maintained, so it
is always consistent with what is logged. A workout and a run both make their day active.

The streak is a number of **active days**. Rest days never add to it. It goes back to zero when one
week has too many of them.

### The rules

1. A week is an ISO week, Monday to Sunday.
2. Each week allows `7 - workoutsPerWeek` rest days (the training-profile answer). Without an
   answer, `workoutsPerWeek` counts as 3, so a week allows 4. From 7 per week on, it allows none.
   The allowance is new each Monday. Unused rest days do not carry over.
3. The rest day after the last allowed one ends the streak. The next active day starts a new one.
4. Rest days count only while a streak runs. In the week of the first activity, and in the week of
   a restart, the days before it cost nothing, and that week still has the full allowance.
5. Today is not over, so it is never a rest day. The current week counts only the days before
   today: it keeps the streak until those rest days are more than the allowance.
6. The result's `tokensRemaining` is the number of rest days that the current week still allows. It
   is never more than the days that the week has left: today until it is active, and the days after
   it. A Sunday with activity gives 0.

The streak has no stored state. Every read applies the current allowance to the whole history, so a
change of the workouts per week judges all past weeks again: a higher number can end a streak at
once, and a lower number can make an earlier, longer streak count again. Activity that arrives late
(a queued workout, an imported file) can also close a gap that had ended a streak. Stored
consistency bonuses do not change.

The allowance is per week, not per gap. At 3 per week, 4 rest days at the end of one week and 4 at
the start of the next are a gap of 8 days that keeps the streak. A week without any activity always
ends it.

| Plan at 3 per week | Streak |
|---|---|
| Monday, Wednesday and Friday for 12 weeks | 36 |
| Two such weeks, one empty week, one such week | 3 |
| Last week Monday, Wednesday and Friday, nothing yet this week, today is Friday | 3 |
| The same, today is Saturday | 0 |

### Which day an activity counts for

Activity counts for the **local day of the device**. A workout counts for the day it ended, a run
for the day it started.

| Request | What the client states |
|---|---|
| `finish_workout` sync item | `localDate` of `endedAt` |
| `POST /api/runs` (manual) | `localDate` of `startedAt` |
| `POST /api/runs/healthconnect` | `localDate` of the first route point, else of `startedAt` |
| `POST /api/runs/import` (files and live runs) | `timeZone`: the client does not read the file, so the server finds the day of the start time in that zone |
| `PUT /api/settings/profile` with a weight | `localDate` of today, for the bodyweight entry |
| `GET /api/streak?date=` | today |

`creditedDay` in `packages/shared/src/streak/day.ts` accepts a stated day when it is at most one day
away from the UTC date of the same instant. Without it (older clients and items queued by them), or
with any other value, the UTC date counts. An unusable value never rejects the request.

Without a usable `date`, `GET /api/streak` takes the UTC date as today, or the next day when an
activity already has that date. West of UTC, such an older client can then see a streak as ended
some hours before its local day is over.

Activity stored by earlier versions keeps its UTC date.

## How it all connects at finish time

`syncService.ts`'s `applyFinishWorkout` is where XP, streaks, and rank intersect for a single
finished workout, in this order:

1. `creditStreak` records the day of the finish.
2. `computeStreak` (now reflecting the just-recorded date) feeds `computeConsistencyBonus`: the
   caller does **not** add +1 manually, since the streak function already sees today's credit.
3. `computeVarietyBonus` runs off a plain muscle-slug diff against the prior finished session.
4. The [plausibility gate](./rank-engine.md#the-plausibility-gate) is computed once for the whole
   session and its multiplier is passed into `computeSetXp` as `plausibilityMultiplier`: a
   badly-flagged session's XP is discounted the same way its rank contribution is, never zeroed
   outright (both floor at a nonzero value, `PLAUSIBILITY_FLOOR` in `plausibility.ts`).
5. Rank recompute runs once per exercise touched this session: see
   [rank-engine.md](./rank-engine.md) for what that does.

Notably, `computeStreak` is called with the day of the finish as "today," not the current day:
unlike the live `GET /api/streak` route: so a delayed or replayed sync flush computes the streak
the user actually earned on the day they finished the workout, not whatever day the batch
happened to reach the server.

## Further reading

- The original consistency/variety bonus design doc (2026-09-04) and the level-curve rescale
  rationale/worked before/after table (2026-09-06 xp-rank balancing design, §1) were point-in-time
  planning documents that have since been removed from the repo; this document reflects the
  current implementation directly.
- [rank-engine.md](./rank-engine.md): the tier system that `TIER_XP_MULTIPLIER` reads from, and
  the plausibility gate whose multiplier flows into `computeSetXp`.
- [sync-and-offline.md](./sync-and-offline.md): how a finished workout actually reaches the
  server (and why streak/XP computation happens inside that same sync handler).

## Performance at 10000 sets

Measured with 10008 logged sets for one user (834 workouts, a second user with the same history in
the same database, in-memory SQLite, median of 7 runs on a development laptop):

| Path | Before | After |
| --- | --- | --- |
| Readiness (`/api/readiness`) | 19 ms | 10 ms |
| XP summary | 22 ms | 17 ms (noise, code unchanged) |
| History page | 28 ms | 29 ms (code unchanged) |
| Finish result XP step | 16 ms | 17 ms (code unchanged) |

Readiness now takes the newest set per muscle from SQL (`GROUP BY` with `max`), so it no longer
loads one row per set and muscle. The XP paths still load every finished set of the user and
compute per-set XP in memory, because the repeat decay depends on every earlier set. They stay well
under 50 ms at this size, so there is no cache. A cache would need invalidating on every set
write, set edit, set delete, workout finish, workout delete and rank tier change.
