import {
  bestLoadRatio,
  computeConsistencyBonus,
  computeStreak,
  computeVarietyBonus,
  computeWorkoutPlausibility,
  creditedDay,
  MAX_PLAUSIBLE_REPS,
  MAX_PLAUSIBLE_WEIGHT_KG,
  SYNC_MAX_WORKOUT_SPAN_MS,
  type PlausibilityInput,
  type Tier,
} from "@liftr/shared";
import type { LiftrDb } from "@liftr/db";
import type { FastifyBaseLogger } from "fastify";
import { deleteSetById, findSetByClientId, insertSet, isSetDeleted, markSetDeleted } from "../repositories/setRepository.js";
import type { DbClient } from "../repositories/dbClient.js";
import {
  findExerciseById,
  findRankByExerciseId,
  findRankEventsByExerciseId,
  findStandardsForExercise,
} from "../repositories/rankRepository.js";
import { findAllRanks } from "../repositories/rankRepository.js";
import { findAllSetsForXp } from "../repositories/xpRepository.js";
import { creditStreak, findAllStreakDates } from "../repositories/streakRepository.js";
import { findRoutineById } from "../repositories/routineRepository.js";
import { readJsonSetting } from "../repositories/settingsRepository.js";
import { advanceMesocycleInTransaction } from "./mesocycleService.js";
import type { Profile } from "../routes/settings.js";
import {
  findPreviousFinishedWorkout,
  findPrimaryMuscleSlugsForWorkout,
  findTouchedExerciseIds,
  findWorkoutById,
  findWorkoutWithExercises,
  findWorkoutWithExercisesAndSets,
  insertWorkout,
  insertWorkoutExercise,
  insertWorkoutExercises,
  findWorkoutExerciseById,
  patchWorkout,
} from "../repositories/workoutRepository.js";
import { bandOn, PR_ELIGIBILITY_FLOOR } from "./rankAlgorithm.js";
import { workoutSetXp } from "./xpService.js";
import {
  getCurrentBodyweightKg,
  getUserSex,
  rebuildExerciseInTransaction,
  recomputeRankInTransaction,
} from "./rankService.js";

/**
 * The heart of offline support. The client queues mutations locally while offline, each
 * stamped with a `clientId` generated on-device, and flushes them here in a batch once
 * connectivity returns. Every mutation type below is upserted keyed on `clientId`, so replaying
 * the same batch twice (e.g. a retry after a flaky connection) is always a no-op the second time
 *: never a duplicate set, workout, or run.
 *
 * start_workout, log_set and finish_workout can write several rows, and their replay check reads
 * what they wrote. Each runs in one transaction, so a failed attempt leaves nothing that the retry
 * would take for done.
 */

export interface StartWorkoutItem {
  clientId: string;
  type: "start_workout";
  payload: {
    id: string;
    routineId?: string | null;
    startedAt: Date;
    exercises: { id: string; exerciseId: string; orderIndex: number }[];
  };
}

export interface LogSetItem {
  clientId: string;
  type: "log_set";
  payload: {
    workoutExerciseId: string;
    setIndex: number;
    weightKg: number | null;
    reps: number;
    rpe?: number | null;
    kind: "normal" | "warmup" | "failure" | "dropset";
    notes?: string | null;
    loggedAt: Date;
  };
}

export interface FinishWorkoutItem {
  clientId: string;
  type: "finish_workout";
  payload: { workoutId: string; endedAt: Date; pausedSeconds: number; notes?: string | null; localDate?: string };
}

export interface AddExerciseItem {
  clientId: string;
  type: "add_exercise";
  payload: { id: string; workoutId: string; exerciseId: string; orderIndex: number };
}

export interface DeleteSetItem {
  clientId: string;
  type: "delete_set";
  payload: { workoutId: string; setClientId: string };
}

export type SyncItem = StartWorkoutItem | LogSetItem | FinishWorkoutItem | AddExerciseItem | DeleteSetItem;

export interface RankVerdict {
  exerciseId: string;
  rankedUp: boolean;
  newPr: { kind: string; value: number } | null;
  tier: string;
  division: number;
  lp: number;
  prevLp: number;
  /** Set when this workout's plausibility gate discounted the recompute that produced this
   *  verdict, null when the workout was fully plausible. */
  plausibilityReason: "pace" | "improbable_jump" | "exceeds_ceiling" | null;
}

export interface SyncResult {
  clientId: string;
  status: "created" | "already_synced" | "error";
  serverId?: string;
  error?: string;
  /** Set only on finish_workout results: rank recompute runs per-workout rather than per-set: a
   *  session with many sets on the same exercise would otherwise pay a recompute after every one
   *  of them, and rank-ups would fire mid-set instead of reading as one end-of-workout moment.
   *  One verdict per exercise that had at least one non-warmup set logged in this workout. */
  ranks?: RankVerdict[];
  /** Set only on finish_workout results: the two session-level XP bonuses frozen onto this
   *  workout's row, plus which muscles actually earned the variety bonus so the client's Finish
   *  Sequence can name them (e.g. "Schultern zum ersten Mal seit letztem Training") instead of
   *  showing a bare count. */
  consistencyBonusXp?: number;
  varietyBonusXp?: number;
  /** Whole XP of this workout's sets, from the same function as the history list and the summary
   *  (repeat decay over the full history, current rank tiers). */
  setXp?: number;
  /** Primary-role muscle slugs trained this session that were NOT trained in the immediately-
   *  preceding finished session (or, for a user's first-ever finished session, all of this
   *  session's own primary muscles). Length always matches the muscle count that fed
   *  `computeVarietyBonus` before the per-session cap: the cap only bounds the XP magnitude, not
   *  this list, so the client can still name every newly-trained muscle even past the cap. */
  newMuscleSlugs?: string[];
}

/** Runs inside a transaction: an error result commits, so return one only before the first write. */
function applyStartWorkout(tx: DbClient, userId: string, item: StartWorkoutItem): SyncResult {
  const { id } = item.payload;
  const existing = findWorkoutWithExercises(tx, userId, id).sync();
  // A stored workout can lack exercise rows (earlier versions wrote the two separately).
  const storedIds = new Set(existing?.workoutExercises.map((we) => we.id));
  const missing = item.payload.exercises.filter((ex) => !storedIds.has(ex.id));
  if (existing && missing.length === 0) return { clientId: item.clientId, status: "already_synced", serverId: id };

  if (missing.some((ex) => !findExerciseById(tx, ex.exerciseId).sync())) {
    return { clientId: item.clientId, status: "error", error: "unknown_exercise" };
  }

  // A routine that is not this user's (foreign or gone) is dropped, not rejected: a rejected start
  // would strand the workout's queued sets and finish. Both cases act the same, so the answer says
  // nothing about whether the id exists.
  const routineId = item.payload.routineId;
  const ownRoutineId = routineId && findRoutineById(tx, userId, routineId).sync() ? routineId : null;

  if (!existing) {
    insertWorkout(tx, userId, {
      id,
      clientId: item.clientId,
      routineId: ownRoutineId,
      startedAt: item.payload.startedAt,
      pausedSeconds: 0,
    });
  }
  insertWorkoutExercises(
    tx,
    missing.map((ex) => ({ ...ex, workoutId: id })),
  );
  return { clientId: item.clientId, status: "created", serverId: id };
}

/**
 * Plausibility ceiling: without it, rank/XP are computed straight from weightKg/reps with no
 * upper bound otherwise. MAX_PLAUSIBLE_*
 * live in @liftr/shared so the client can clamp its steppers to the same ceiling (a normal UI
 * flow should never actually hit this branch); this check is defense-in-depth against a request
 * that didn't go through the client: direct API use or tampered local data. Checked here rather
 * than in the item schema, whose bounds are only a DoS guard: this gives the caller the specific
 * `implausible_set` error instead of `invalid_item`.
 */
// A set's loggedAt has no upper/lower bound at the schema level (logSetPayload in
// @liftr/shared's sync/contract.ts): it's a client-supplied date used verbatim, so it needs a server-trustworthy
// anchor here instead. rankService.ts's peak-corroboration logic buckets sets by loggedAt's UTC
// calendar day to decide whether a peak was reached on a genuinely separate real training day
// (see its `dailyBest` map); without this bound, a single sync batch could carry two log_set
// items for the SAME workout with loggedAt values fabricated days apart, tricking that bucketing
// into treating them as two real occasions. Anchoring to the workout's own `startedAt` (set once,
// at start_workout time, and immutable afterward) closes that: two log_sets belonging to one
// workout can never straddle more than a bounded window, so they can't fabricate a second
// corroborating day out of one sync transaction. A *legitimate* multi-day offline sync (several
// real past workouts flushed together) is unaffected: each workout has its own startedAt anchor.
// SYNC_MAX_WORKOUT_SPAN_MS is shared with the client, which stops accepting sets at that age;
// LOG_SET_TIME_GRACE_MS absorbs client clock skew.
const LOG_SET_TIME_GRACE_MS = 5 * 60_000;

/** Runs inside a transaction: an error result commits, so return one only before the first write. */
function applyLogSet(tx: DbClient, userId: string, item: LogSetItem): SyncResult {
  const existing = findSetByClientId(tx, userId, item.clientId).sync();
  if (existing) return { clientId: item.clientId, status: "already_synced", serverId: existing.id };
  // Taken back by a delete_set that this log_set did not wait for (a stalled request, an older batch).
  if (isSetDeleted(tx, userId, item.clientId)) return { clientId: item.clientId, status: "already_synced" };

  // guard: the referenced workout_exercise must exist AND belong to this user, or this is a
  // stale/bad queue entry (or another user's id, once accounts exist)
  const parent = findWorkoutExerciseById(tx, userId, item.payload.workoutExerciseId);
  if (!parent) return { clientId: item.clientId, status: "error", error: "unknown_workout_exercise" };

  const workout = findWorkoutById(tx, userId, parent.workoutId).sync();
  if (!workout) return { clientId: item.clientId, status: "error", error: "unknown_workout_exercise" };

  const loggedAtMs = item.payload.loggedAt.getTime();
  const startedAtMs = workout.startedAt.getTime();
  if (
    loggedAtMs < startedAtMs - LOG_SET_TIME_GRACE_MS ||
    loggedAtMs > startedAtMs + SYNC_MAX_WORKOUT_SPAN_MS + LOG_SET_TIME_GRACE_MS
  ) {
    return { clientId: item.clientId, status: "error", error: "implausible_logged_at" };
  }

  if ((item.payload.weightKg ?? 0) > MAX_PLAUSIBLE_WEIGHT_KG || item.payload.reps > MAX_PLAUSIBLE_REPS) {
    return { clientId: item.clientId, status: "error", error: "implausible_set" };
  }

  const row = insertSet(tx, userId, {
    ...item.payload,
    isWarmup: item.payload.kind === "warmup",
    clientId: item.clientId,
  });
  // A running workout gets its rank recompute once, at finish (applyFinishWorkout below). A set
  // that arrives after the finish has no later finish to count it, so it recomputes here, under the
  // plausibility verdict frozen on the workout.
  if (workout.endedAt && item.payload.kind !== "warmup") {
    recomputeRankInTransaction(tx, userId, parent.exerciseId, workout.plausibilityMultiplier ?? 1);
  }
  return { clientId: item.clientId, status: "created", serverId: row.id };
}

/** Runs inside a transaction: an error result commits, so return one only before the first write. */
function applyFinishWorkout(tx: DbClient, userId: string, item: FinishWorkoutItem): SyncResult {
  const existing = findWorkoutById(tx, userId, item.payload.workoutId).sync();
  if (existing?.endedAt) return { clientId: item.clientId, status: "already_synced", serverId: existing.id };
  // Guard against finishing a workout whose start_workout item hasn't applied yet (e.g. an
  // out-of-order flush): without this, patchWorkout below silently no-ops on a nonexistent row
  // and this function would still fall through and report "created" for an item that touched
  // nothing. Leave it queued for retry, same as applyAddExercise's unknown_workout guard.
  if (!existing) return { clientId: item.clientId, status: "error", error: "unknown_workout" };

  patchWorkout(tx, userId, item.payload.workoutId, {
    endedAt: item.payload.endedAt,
    pausedSeconds: item.payload.pausedSeconds,
    notes: item.payload.notes ?? null,
  }).run();

  // Streak credit: the day the workout finished counts, which is what matters for
  // "did you train today", not when the sync happened to reach the server.
  const dateStr = creditedDay(item.payload.localDate, item.payload.endedAt);
  creditStreak(tx, userId, dateStr, "workout").run();

  // Consistency bonus: `creditStreak` above already
  // recorded today's date, so `computeStreak` here already reflects this session: do NOT add +1
  // or credit again. Uses the finished day (not the current one, unlike the live GET /api/streak
  // route) as "today" so a delayed/replayed sync flush computes the same streak the user actually
  // earned on the day they finished, not whatever day the batch happens to reach the server.
  const streakDates = findAllStreakDates(tx, userId);
  const profile = readJsonSetting<Profile>(tx, userId, "profile");
  const streakDays = computeStreak(streakDates, new Date(`${dateStr}T12:00:00Z`), profile?.workoutsPerWeek).streak;
  const consistencyBonusXp = computeConsistencyBonus(streakDays);

  if (existing.routineId) advanceMesocycleInTransaction(tx, userId, existing.routineId);

  // Variety bonus: a plain factual diff between this session's own primary-muscle set
  // and that of the session that ended before this one, never a recovery/readiness model.
  // `findPrimaryMuscleSlugsForWorkout` naturally returns [] for a workout with zero logged sets
  // (no sets to join against), so the zero-sets edge case falls out of this without a special case:
  // newMuscleSlugs ends up [] and varietyBonusXp ends up 0.
  const thisSessionMuscles = findPrimaryMuscleSlugsForWorkout(tx, item.payload.workoutId).all();
  const thisSessionSlugs = thisSessionMuscles.map((m) => m.muscleSlug);
  const previousWorkout = findPreviousFinishedWorkout(tx, userId, item.payload.endedAt);
  let newMuscleSlugs: string[];
  if (!previousWorkout) {
    // First-ever finished session: nothing to compare against, so every muscle trained today
    // counts as "new": intentional; a brand-new user gets the full variety bonus on day one.
    newMuscleSlugs = thisSessionSlugs;
  } else {
    const previousMuscles = findPrimaryMuscleSlugsForWorkout(tx, previousWorkout.id).all();
    const previousSlugSet = new Set(previousMuscles.map((m) => m.muscleSlug));
    newMuscleSlugs = thisSessionSlugs.filter((slug) => !previousSlugSet.has(slug));
  }
  const varietyBonusXp = computeVarietyBonus(newMuscleSlugs.length);

  const touched = findTouchedExerciseIds(tx, userId, item.payload.workoutId).all();

  // Plausibility gate: computed once per finished workout, before the
  // per-exercise recompute loop, from the full set of sets just logged in this session. The
  // jump/ceiling checks need a load-ratio value in the same units as `apexThreshold`/
  // `storedPeakRatio` (both load-ratio = e1RM/bodyweight): using raw weight-kg directly (ignoring
  // reps entirely, and ignoring bodyweight+leverage for bodyweight exercises) would compare the
  // wrong units. `sessionBestRatio` is computed via `bestLoadRatio` (shared/math/e1rm.ts), which
  // mirrors rankService.ts's own per-set e1RM/bodyweight-leverage loop, so the two never drift.
  // Note that `ranks.peakE1rm` is stored as a raw e1RM value (see rankService.ts's `bestE1rm`),
  // not a ratio, so it must also be divided by bodyweight here before comparison.
  const workoutWithSets = findWorkoutWithExercisesAndSets(tx, userId, item.payload.workoutId).sync();

  let plausibility: { multiplier: number; reason: "pace" | "improbable_jump" | "exceeds_ceiling" | null } = {
    multiplier: 1,
    reason: null,
  };
  if (workoutWithSets) {
    const allSets = workoutWithSets.workoutExercises.flatMap((we) => we.sets);
    // Floored at 1s, not 0: plausibility.ts's paceSeverity treats a duration <= 0 as "no signal"
    // and skips the pace check entirely, so clamping to exactly 0 would still silently disable it.
    // A 1s floor keeps the check live and drives it straight to max severity (correctly, since a
    // non-positive raw duration: from any input combination, not just an unbounded pausedSeconds:
    // is itself implausible), instead of trusting endedAt/startedAt/pausedSeconds to always compose
    // into something positive.
    const effectiveDurationSeconds = Math.max(
      1,
      (item.payload.endedAt.getTime() - workoutWithSets.startedAt.getTime()) / 1000 - item.payload.pausedSeconds,
    );
    const bodyweightKg = getCurrentBodyweightKg(tx, userId);
    const sex = getUserSex(tx, userId);

    const exerciseInputs: PlausibilityInput["exercises"] = [];
    for (const { exerciseId } of touched) {
      const rank = findRankByExerciseId(tx, userId, exerciseId).sync();
      const exerciseSets = workoutWithSets.workoutExercises
        .filter((we) => we.exerciseId === exerciseId)
        .flatMap((we) => we.sets)
        .filter((s) => !s.isWarmup);
      const standards = findStandardsForExercise(tx, exerciseId, sex).sync();
      const apexThreshold = standards.find((s) => s.tier === "apex")?.threshold ?? null;
      // `metric === "reps"` exercises store a rep count in `peakE1rm`, not an e1RM: there is no
      // load-ratio concept for them, so they can't share the load-ratio math (`bestLoadRatio`)
      // with `metric === "load_ratio"` exercises, and a prior version of this function passed
      // null for all three fields here for that reason. But the jump/ceiling heuristics in
      // plausibility.ts are unit-agnostic ratio comparisons: they only ever compare a session
      // value against the *same exercise's own* stored peak / apex threshold, so a rep count
      // compared against a rep-count peak and a rep-count apex threshold is just as valid an
      // input as a load ratio compared against a load-ratio peak/threshold. This closes the gap
      // where a rep-based exercise, e.g. pull-ups/push-ups, would otherwise have zero
      // jump/ceiling protection: a single suspiciously large rep count would sail through
      // undetected as long as the rest of the session's pace looked normal. The pace check is
      // metric-agnostic either way and always runs regardless.
      const metric = standards[0]?.metric;
      let sessionBestRatio: number | null = null;
      if (metric === "load_ratio") {
        const exercise = findExerciseById(tx, exerciseId).sync();
        sessionBestRatio = bestLoadRatio(
          exerciseSets,
          bodyweightKg,
          exercise ? { isBodyweight: exercise.isBodyweight, leverageFactor: exercise.bodyweightLeverage ?? 1 } : null,
        );
      } else if (metric === "reps") {
        sessionBestRatio = exerciseSets.length > 0 ? Math.max(...exerciseSets.map((s) => s.reps)) : null;
      }
      const storedPeakRatio =
        metric === "load_ratio"
          ? rank?.peakE1rm != null
            ? rank.peakE1rm / bodyweightKg
            : null
          : metric === "reps"
            ? (rank?.peakE1rm ?? null) // rep count, not divided by bodyweight: see comment above
            : null;
      exerciseInputs.push({
        exerciseId,
        sessionBestRatio,
        storedPeakRatio,
        apexThreshold: metric === "load_ratio" || metric === "reps" ? apexThreshold : null,
      });
    }

    plausibility = computeWorkoutPlausibility({
      totalSetCount: allSets.filter((s) => !s.isWarmup).length,
      effectiveDurationSeconds,
      exercises: exerciseInputs,
    });
  }

  // Single write for every value this handler computes at finish-time (plausibility multiplier +
  // the two session-level XP bonuses): freezes each value once at finish-time rather than
  // re-deriving it on every read. `plausibilityMultiplier` is only set when `workoutWithSets` was
  // found (the pre-existing guard); the two bonuses are always set, including the zero-sets edge
  // case.
  patchWorkout(tx, userId, item.payload.workoutId, {
    ...(workoutWithSets ? { plausibilityMultiplier: plausibility.multiplier } : {}),
    consistencyBonusXp,
    varietyBonusXp,
  }).run();

  // Rank/PR recompute now runs once per finished workout, not once per set: every exercise that
  // had a non-warmup set logged in this session gets recomputed exactly once here, and the
  // verdicts come back together so the client can build a single end-of-workout reward beat
  // instead of one popping mid-set.
  const ranks: RankVerdict[] = [];
  const eventIds = (exerciseId: string) =>
    new Set(
      findRankEventsByExerciseId(tx, userId, exerciseId)
        .sync()
        .map((e) => e.id),
    );
  for (const { exerciseId } of touched) {
    const eventsBefore = eventIds(exerciseId);
    const result = recomputeRankInTransaction(tx, userId, exerciseId, plausibility.multiplier, plausibility.reason);
    if (!result) continue;
    // Another finish may have counted these sets while this workout was open and not yet judged.
    if (plausibility.multiplier < PR_ELIGIBILITY_FLOOR) {
      const added = [...eventIds(exerciseId)].filter((id) => !eventsBefore.has(id));
      rebuildExerciseInTransaction(tx, userId, exerciseId);
      const kept = eventIds(exerciseId);
      const { tier, division, lp } = bandOn(findRankByExerciseId(tx, userId, exerciseId).sync()!, new Date());
      Object.assign(result, { tier, division, lp, rankedUp: result.rankedUp && added.some((id) => kept.has(id)) });
    }
    ranks.push({ exerciseId, ...result, plausibilityReason: plausibility.reason });
  }

  // After the rank loop: per-set XP reads the exercises' current tiers.
  const tierByExercise = new Map(findAllRanks(tx, userId).sync().map((r) => [r.exerciseId, r.tier as Tier]));
  const setXp = workoutSetXp(findAllSetsForXp(tx, userId).all(), tierByExercise).get(item.payload.workoutId) ?? 0;

  return {
    clientId: item.clientId,
    status: "created",
    serverId: item.payload.workoutId,
    ranks,
    setXp,
    consistencyBonusXp,
    varietyBonusXp,
    newMuscleSlugs,
  };
}

/**
 * Runs inside a transaction. The set's client id is marked as deleted even when the set is not
 * stored (yet), so a log_set that arrives later cannot bring it back (applyLogSet). A workout that
 * is not the user's gets no mark and no change. Warm-up sets never counted toward a rank. Every
 * other set can: also a set of an open workout, because a later finished workout's recompute counts
 * the open workout's sets (findLoggedSetsForExercise), so the exercise is rebuilt from the sets that
 * remain, which removes the ranks, PRs and rank events that only this set caused.
 */
function applyDeleteSet(tx: DbClient, userId: string, item: DeleteSetItem): SyncResult {
  const gone: SyncResult = { clientId: item.clientId, status: "already_synced" };
  const { workoutId, setClientId } = item.payload;
  if (!findWorkoutById(tx, userId, workoutId).sync()) return gone;

  const set = findSetByClientId(tx, userId, setClientId).sync();
  const parent = set ? findWorkoutExerciseById(tx, userId, set.workoutExerciseId) : null;
  if (set && parent?.workoutId !== workoutId) return gone;

  markSetDeleted(tx, userId, workoutId, setClientId).run();
  if (!set || !parent) return gone;

  deleteSetById(tx, userId, set.id).run();
  if (!set.isWarmup) rebuildExerciseInTransaction(tx, userId, parent.exerciseId);
  return { clientId: item.clientId, status: "created", serverId: set.id };
}

async function applyAddExercise(db: LiftrDb, userId: string, item: AddExerciseItem): Promise<SyncResult> {
  const existing = findWorkoutExerciseById(db, userId, item.payload.id);
  if (existing) return { clientId: item.clientId, status: "already_synced", serverId: existing.id };

  // Ownership guard: the workout this exercise would attach to must belong to this user, or a
  // (guessed, replayed, or cross-user) workoutId could otherwise attach an exercise to someone
  // else's session.
  const parentWorkout = await findWorkoutById(db, userId, item.payload.workoutId);
  if (!parentWorkout) return { clientId: item.clientId, status: "error", error: "unknown_workout" };

  const row = await insertWorkoutExercise(db, {
    id: item.payload.id,
    workoutId: item.payload.workoutId,
    exerciseId: item.payload.exerciseId,
    orderIndex: item.payload.orderIndex,
  });
  return { clientId: item.clientId, status: "created", serverId: row.id };
}

/** Applies one queued mutation and returns its result: never throws for an *expected* failure
 *  (those are `status: "error"` results, retried by the client next flush); an unexpected
 *  exception here is caught by the route and turned into an `"error"` result for that one item
 *  only, so one bad item in a batch doesn't fail its siblings. */
export async function applySyncItem(db: LiftrDb, userId: string, item: SyncItem): Promise<SyncResult> {
  switch (item.type) {
    case "start_workout":
      return db.transaction((tx) => applyStartWorkout(tx, userId, item), { behavior: "immediate" });
    case "log_set":
      return db.transaction((tx) => applyLogSet(tx, userId, item), { behavior: "immediate" });
    case "finish_workout":
      return db.transaction((tx) => applyFinishWorkout(tx, userId, item), { behavior: "immediate" });
    case "add_exercise":
      return applyAddExercise(db, userId, item);
    case "delete_set":
      return db.transaction((tx) => applyDeleteSet(tx, userId, item), { behavior: "immediate" });
  }
}

export async function applySyncBatch(
  db: LiftrDb,
  userId: string,
  items: SyncItem[],
  logger?: Pick<FastifyBaseLogger, "error">,
): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  for (const item of items) {
    try {
      results.push(await applySyncItem(db, userId, item));
    } catch (err) {
      logger?.error(err, "applySyncBatch: unexpected error applying sync item");
      results.push({ clientId: item.clientId, status: "error", error: "internal_error" });
    }
  }
  return results;
}

