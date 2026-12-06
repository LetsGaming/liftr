import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { computeConsistencyBonus, computeTotalXp, computeVarietyBonus, type Tier } from "@liftr/shared";
import { exerciseMuscles, mesocycles, muscles, OWNER_USER_ID, prs, ranks, routines, standards, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import { applySyncBatch, type SyncItem } from "~server/services/syncService.js";
import { getXpSummary } from "~server/services/xpService.js";
import { createTestDb, insertTestExercise, insertTestUser } from "../helpers/testDb.js";

/** Inserts a muscle row (or reuses one by slug) and links it as a primary-role muscle of the given
 *  exercise: the minimal fixture the variety-bonus tests need, since `insertTestExercise` alone
 *  doesn't seed any `exercise_muscles` rows. */
async function linkPrimaryMuscle(db: LiftrDb, exerciseId: string, slug: string) {
  const [muscle] = await db
    .insert(muscles)
    .values({ slug, svgRegionKey: slug })
    .onConflictDoNothing()
    .returning();
  const muscleId = muscle?.id ?? (await db.query.muscles.findFirst({ where: eq(muscles.slug, slug) }))!.id;
  await db.insert(exerciseMuscles).values({ exerciseId, muscleId, role: "primary" });
}

/** Matches rankService.test.ts's own `seedStandards` helper: a minimal load_ratio standards
 *  ladder so `recomputeRankForExercise` (called internally by finish_workout) actually produces
 *  a verdict instead of bailing out with "no standards modeled". */
async function seedStandards(db: LiftrDb, exerciseId: string) {
  await db.insert(standards).values([
    { exerciseId, sex: "male", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
    { exerciseId, sex: "male", metric: "load_ratio", tier: "apprentice", division: 2, threshold: 0.7, trust: "real" },
    { exerciseId, sex: "male", metric: "load_ratio", tier: "athlete", division: 3, threshold: 1.1, trust: "real" },
  ]);
}

let db: LiftrDb;
let exerciseId: string;

beforeEach(async () => {
  db = createTestDb();
  exerciseId = (await insertTestExercise(db)).id;
});

/** A minimal, valid start_workout item: tests override only what they care about. */
function startWorkoutItem(overrides: Partial<SyncItem & { type: "start_workout" }> = {}): SyncItem {
  return {
    clientId: "client-start-1",
    type: "start_workout",
    payload: {
      id: "workout-1",
      startedAt: new Date("2026-01-01T10:00:00Z"),
      exercises: [{ id: "we-1", exerciseId, orderIndex: 0 }],
    },
    ...overrides,
  } as SyncItem;
}

describe("applySyncBatch: start_workout", () => {
  it("creates a workout and its exercises", async () => {
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    expect(result).toMatchObject({ clientId: "client-start-1", status: "created", serverId: "workout-1" });
  });

  it("is idempotent on the client-generated workout id: replaying the same batch is a no-op", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    expect(result).toMatchObject({ status: "already_synced", serverId: "workout-1" });
  });
});

describe("applySyncBatch: unexpected errors", () => {
  it("does not leak the raw exception message to the client on an unexpected error", async () => {
    const item = startWorkoutItem({
      clientId: "fk-violation",
      payload: {
        id: "workout-fk-violation",
        startedAt: new Date("2026-01-01T10:00:00Z"),
        exercises: [
          { id: "we-dup", exerciseId, orderIndex: 0 },
          { id: "we-dup", exerciseId, orderIndex: 1 },
        ],
      },
    });
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [item]);
    expect(result!.status).toBe("error");
    expect(result!.error).not.toMatch(/SQLITE|FOREIGN KEY|constraint/i);
  });
});

describe("applySyncBatch: log_set", () => {
  async function withStartedWorkout() {
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
  }

  function logSetItem(payloadOverrides: Record<string, unknown> = {}, clientId = "client-set-1"): SyncItem {
    return {
      clientId,
      type: "log_set",
      payload: {
        workoutExerciseId: "we-1",
        setIndex: 0,
        weightKg: 60,
        reps: 8,
        kind: "normal",
        loggedAt: new Date("2026-01-01T10:05:00Z"),
        ...payloadOverrides,
      },
    } as SyncItem;
  }

  it("creates a set for a real workout_exercise", async () => {
    await withStartedWorkout();
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem()]);
    expect(result!.status).toBe("created");
  });

  it("is idempotent on clientId: a retried flush never duplicates a set", async () => {
    await withStartedWorkout();
    await applySyncBatch(db, OWNER_USER_ID, [logSetItem()]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem()]);
    expect(result!.status).toBe("already_synced");
  });

  it("rejects a set referencing a workout_exercise that doesn't exist (stale/bad queue entry)", async () => {
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem({ workoutExerciseId: "no-such-id" })]);
    expect(result).toMatchObject({ status: "error", error: "unknown_workout_exercise" });
  });

  it("rejects an implausible weight (defense-in-depth against a request that skipped the client's own clamp)", async () => {
    await withStartedWorkout();
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem({ weightKg: 5000 })]);
    expect(result).toMatchObject({ status: "error", error: "implausible_set" });
  });

  it("rejects implausible reps the same way", async () => {
    await withStartedWorkout();
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem({ reps: 999 })]);
    expect(result).toMatchObject({ status: "error", error: "implausible_set" });
  });

  it("a rejected item doesn't fail its siblings in the same batch", async () => {
    await withStartedWorkout();
    const results = await applySyncBatch(db, OWNER_USER_ID, [
      logSetItem({ weightKg: 5000 }, "bad"),
      logSetItem({}, "good"),
    ]);
    expect(results.find((r) => r.clientId === "bad")?.status).toBe("error");
    expect(results.find((r) => r.clientId === "good")?.status).toBe("created");
  });

  // Anti-cheat: rankService's peak-corroboration logic buckets sets by loggedAt's UTC calendar
  // day to decide whether a peak was reached on a genuinely separate real training occasion. If
  // loggedAt has no bound relative to the workout it belongs to, a single sync batch can carry
  // two log_set items for the SAME workout with client-supplied loggedAt values days apart,
  // fabricating a "second day" that never happened: see rankService.ts's dailyBest map and its
  // corroboration comment (~line 220).
  it("rejects a loggedAt far outside its own workout's session window (closes the fabricated-corroboration bypass)", async () => {
    await withStartedWorkout(); // workout-1 started 2026-01-01T10:00:00Z
    const weekLater = new Date("2026-01-08T10:05:00Z");
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem({ loggedAt: weekLater })]);
    expect(result).toMatchObject({ status: "error", error: "implausible_logged_at" });
  });

  it("rejects a loggedAt before its own workout even started", async () => {
    await withStartedWorkout(); // workout-1 started 2026-01-01T10:00:00Z
    const beforeStart = new Date("2025-12-30T10:05:00Z");
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem({ loggedAt: beforeStart })]);
    expect(result).toMatchObject({ status: "error", error: "implausible_logged_at" });
  });

  it("accepts a loggedAt within the workout's plausible session window", async () => {
    await withStartedWorkout(); // workout-1 started 2026-01-01T10:00:00Z
    // Several hours into a long session: still well within the 24h bound.
    const sameDayLater = new Date("2026-01-01T20:00:00Z");
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [logSetItem({ loggedAt: sameDayLater })]);
    expect(result!.status).toBe("created");
  });
});

describe("applySyncBatch: log_set peak-corroboration anti-cheat (single-batch exploit)", () => {
  function logSetItemFor(workoutExerciseId: string, loggedAt: Date, clientId: string): SyncItem {
    return {
      clientId,
      type: "log_set",
      payload: { workoutExerciseId, setIndex: 0, weightKg: 60, reps: 8, kind: "normal", loggedAt },
    } as SyncItem;
  }

  it("does not let a single workout's two widely-separated log_set timestamps fabricate a corroborated peak", async () => {
    await seedStandards(db, exerciseId);
    const startedAt = new Date("2026-01-01T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem({ payload: { id: "workout-1", startedAt, exercises: [{ id: "we-1", exerciseId, orderIndex: 0 }] } })]);

    // Same performance logged "twice", loggedAt a week apart, but both items are part of ONE
    // sync batch for the SAME still-open workout: exactly the exploit: fabricating two
    // "distinct calendar days" without any real second training session.
    const dayOne = new Date("2026-01-01T10:05:00Z");
    const weekLater = new Date("2026-01-08T10:05:00Z");
    const setResults = await applySyncBatch(db, OWNER_USER_ID, [
      logSetItemFor("we-1", dayOne, "client-set-day1"),
      logSetItemFor("we-1", weekLater, "client-set-fabricated-day2"),
    ]);
    // The fabricated second "day" must be rejected outright, not silently accepted.
    expect(setResults[0]!.status).toBe("created");
    expect(setResults[1]).toMatchObject({ status: "error", error: "implausible_logged_at" });

    const [finishResult] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "client-finish-1",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: new Date("2026-01-01T11:00:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);
    // Only one real day of data survived, so the peak is NOT corroborated yet: no fabricated
    // rank-up from a single sync batch.
    const verdict = finishResult!.ranks!.find((r) => r.exerciseId === exerciseId);
    expect(verdict!.rankedUp).toBe(false);
  });

  it("still corroborates correctly across a legitimate multi-day offline sync batch (separate real workouts)", async () => {
    await seedStandards(db, exerciseId);
    // Two genuinely separate workouts, each with its own server-anchored startedAt a week apart:
    // a realistic "offline for a week, flush the whole backlog at once" scenario: submitted
    // together in one batch. Each log_set's loggedAt stays within ITS OWN workout's session
    // window, unlike the fabricated-single-workout exploit above.
    const day1Start = new Date("2026-01-01T10:00:00Z");
    const day8Start = new Date("2026-01-08T10:00:00Z");
    const results = await applySyncBatch(db, OWNER_USER_ID, [
      startWorkoutItem({ payload: { id: "workout-day1", startedAt: day1Start, exercises: [{ id: "we-day1", exerciseId, orderIndex: 0 }] } }),
      logSetItemFor("we-day1", new Date("2026-01-01T10:05:00Z"), "client-set-day1"),
      {
        clientId: "client-finish-day1",
        type: "finish_workout",
        payload: { workoutId: "workout-day1", endedAt: new Date("2026-01-01T11:00:00Z"), pausedSeconds: 0 },
      } as SyncItem,
      startWorkoutItem({
        clientId: "client-start-day8",
        payload: { id: "workout-day8", startedAt: day8Start, exercises: [{ id: "we-day8", exerciseId, orderIndex: 0 }] },
      }),
      logSetItemFor("we-day8", new Date("2026-01-08T10:05:00Z"), "client-set-day8"),
      {
        clientId: "client-finish-day8",
        type: "finish_workout",
        payload: { workoutId: "workout-day8", endedAt: new Date("2026-01-08T11:00:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);
    const day8Finish = results.find((r) => r.clientId === "client-finish-day8");
    const verdict = day8Finish!.ranks!.find((r) => r.exerciseId === exerciseId);
    expect(verdict!.rankedUp).toBe(true);
  });
});

describe("applySyncBatch: finish_workout", () => {
  it("marks the workout ended and credits the day's streak", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "client-finish-1",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: new Date("2026-01-01T11:00:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);
    expect(result!.status).toBe("created");
    // no standards seeded for the test exercise, so no rank verdicts: an empty array, not a crash
    expect(result!.ranks).toEqual([]);
  });

  it("rejects finishing a workout whose start_workout hasn't applied yet (out-of-order flush), instead of silently no-op'ing to 'created'", async () => {
    // Deliberately no startWorkoutItem() applied first: mirrors an outbox flushed in
    // clientId (UUID) order instead of queuedAt order, where finish_workout can land before its
    // own start_workout.
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "client-finish-orphan",
        type: "finish_workout",
        payload: { workoutId: "no-such-workout", endedAt: new Date("2026-01-01T11:00:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);
    expect(result).toMatchObject({ status: "error", error: "unknown_workout" });
    // No side effects should have run for a workout that doesn't exist.
    expect(result!.ranks).toBeUndefined();
    const workoutRow = await db.query.workouts.findFirst({ where: eq(workouts.id, "no-such-workout") });
    expect(workoutRow).toBeUndefined();
  });

  it("persists workout-level notes sent in the finish_workout payload (Task 2)", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "client-finish-notes-1",
        type: "finish_workout",
        payload: {
          workoutId: "workout-1",
          endedAt: new Date("2026-01-01T11:00:00Z"),
          pausedSeconds: 0,
          notes: "leg day, felt strong",
        },
      } as SyncItem,
    ]);

    const workoutRow = await db.query.workouts.findFirst({ where: eq(workouts.id, "workout-1") });
    expect(workoutRow!.notes).toBe("leg day, felt strong");
  });

  it("stores notes as null when the finish_workout payload omits it", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "client-finish-notes-2",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: new Date("2026-01-01T11:00:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    const workoutRow = await db.query.workouts.findFirst({ where: eq(workouts.id, "workout-1") });
    expect(workoutRow!.notes).toBeNull();
  });

  it("is idempotent: finishing an already-finished workout returns already_synced", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const finishItem: SyncItem = {
      clientId: "client-finish-1",
      type: "finish_workout",
      payload: { workoutId: "workout-1", endedAt: new Date("2026-01-01T11:00:00Z"), pausedSeconds: 0 },
    } as SyncItem;
    await applySyncBatch(db, OWNER_USER_ID, [finishItem]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [finishItem]);
    expect(result!.status).toBe("already_synced");
  });

  function logSetItemAt(loggedAt: Date, clientId: string): SyncItem {
    return {
      clientId,
      type: "log_set",
      payload: {
        workoutExerciseId: "we-1",
        setIndex: 0,
        weightKg: 60,
        reps: 8,
        kind: "normal",
        loggedAt,
      },
    } as SyncItem;
  }

  it("flags a workout with an unrealistic sets-per-minute pace and discounts its rank verdicts", async () => {
    await seedStandards(db, exerciseId);
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const startedAt = new Date("2026-01-01T10:00:00Z");
    // 20 sets crammed into the ~60-second window between startedAt and endedAt below: no human
    // logs 20 sets a minute apart, so this should trip the pace heuristic (severity maxes out at
    // or below PACE_MAX_SEVERITY_THRESHOLD_S = 6s/set; here it's 3s/set).
    const setItems: SyncItem[] = Array.from({ length: 20 }, (_, i) =>
      logSetItemAt(new Date(startedAt.getTime() + i * 3000), `client-pace-set-${i}`),
    );
    await applySyncBatch(db, OWNER_USER_ID, setItems);

    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-1",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: new Date(startedAt.getTime() + 60_000), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    expect(result!.status).toBe("created");
    expect(result!.ranks?.length).toBeGreaterThan(0);
    expect(result!.ranks?.some((r) => r.plausibilityReason === "pace")).toBe(true);
  });

  it("persists workouts.plausibility_multiplier and getXpSummary reflects a discounted XP total end-to-end", async () => {
    // Full-chain integration test (finding: only pure unit tests + verdict.plausibilityReason
    // coverage existed before this): finish a flagged workout, confirm the multiplier is
    // actually persisted on the `workouts` row (not just returned in the verdict), then confirm
    // getXpSummary actually returns a discounted total for those sets, not the full undiscounted
    // amount a normal, unflagged session of the exact same sets would produce.
    await seedStandards(db, exerciseId);
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const startedAt = new Date("2026-01-01T10:00:00Z");
    const setLoggedAts = Array.from({ length: 20 }, (_, i) => new Date(startedAt.getTime() + i * 3000));
    const setItems: SyncItem[] = setLoggedAts.map((loggedAt, i) => logSetItemAt(loggedAt, `client-xp-set-${i}`));
    await applySyncBatch(db, OWNER_USER_ID, setItems);

    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-xp-1",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: new Date(startedAt.getTime() + 60_000), pausedSeconds: 0 },
      } as SyncItem,
    ]);
    expect(result!.status).toBe("created");
    expect(result!.ranks?.some((r) => r.plausibilityReason === "pace")).toBe(true);

    // 1. The multiplier is actually persisted on the workout row, not just returned in the verdict.
    const workoutRow = await db.query.workouts.findFirst({ where: eq(workouts.id, "workout-1") });
    expect(workoutRow!.plausibilityMultiplier).not.toBeNull();
    expect(workoutRow!.plausibilityMultiplier!).toBeLessThan(1);

    // 2. getXpSummary's total for these sets is measurably lower than what an identical, fully
    // plausible (multiplier 1) session of the same sets would produce: computed directly via
    // the same computeTotalXp @liftr/shared uses internally, forcing plausibilityMultiplier to 1,
    // as the "what an unflagged session would have earned" baseline.
    const rankRow = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) });
    const tier = (rankRow?.tier ?? null) as Tier | null;
    const undiscountedXp = computeTotalXp(
      setLoggedAts.map((loggedAt) => ({
        exerciseId,
        weightKg: 60,
        reps: 8,
        tier,
        loggedAt: loggedAt.getTime(),
        plausibilityMultiplier: 1,
      })),
    );

    const summary = await getXpSummary(db, OWNER_USER_ID);
    expect(summary.totalXp).toBeLessThan(Math.round(undiscountedXp));
  });

  it("does not flag a normally-paced workout", async () => {
    await seedStandards(db, exerciseId);
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const startedAt = new Date("2026-01-01T10:00:00Z");
    // 5 sets spread across 30 minutes: a realistic pace (well above the 15s/set fine threshold).
    const setItems: SyncItem[] = Array.from({ length: 5 }, (_, i) =>
      logSetItemAt(new Date(startedAt.getTime() + i * 6 * 60_000), `client-normal-set-${i}`),
    );
    await applySyncBatch(db, OWNER_USER_ID, setItems);

    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-2",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: new Date(startedAt.getTime() + 30 * 60_000), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    expect(result!.status).toBe("created");
    expect(result!.ranks?.length).toBeGreaterThan(0);
    expect(result!.ranks?.every((r) => r.plausibilityReason == null)).toBe(true);
  });

  it("still flags pace (max severity) when endedAt <= startedAt, instead of silently skipping the check", async () => {
    // endedAt at/before startedAt drives the raw (endedAt - startedAt)/1000 - pausedSeconds
    // duration to <= 0 even with pausedSeconds: 0: the schema's 24h cap on pausedSeconds alone
    // doesn't stop this, since startedAt/endedAt themselves are unbounded client-supplied dates.
    // Without a floor at the computation site, plausibility.ts's paceSeverity treats a <= 0
    // duration as "no signal" and returns severity 0, i.e. the pace check is silently disabled.
    await seedStandards(db, exerciseId);
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const startedAt = new Date("2026-01-01T10:00:00Z");
    const setItems: SyncItem[] = Array.from({ length: 5 }, (_, i) =>
      logSetItemAt(new Date(startedAt.getTime() + i * 1000), `client-nonpositive-set-${i}`),
    );
    await applySyncBatch(db, OWNER_USER_ID, setItems);

    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-nonpositive-1",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: startedAt, pausedSeconds: 0 },
      } as SyncItem,
    ]);

    expect(result!.status).toBe("created");
    expect(result!.ranks?.length).toBeGreaterThan(0);
    expect(result!.ranks?.some((r) => r.plausibilityReason === "pace")).toBe(true);
    const workoutRow = await db.query.workouts.findFirst({ where: eq(workouts.id, "workout-1") });
    // Max severity clamps the multiplier to PLAUSIBILITY_FLOOR (0.05), not just "somewhat below 1".
    expect(workoutRow!.plausibilityMultiplier).toBeCloseTo(0.05, 5);
  });

  it("triggers the improbable_jump flag for a bodyweight exercise using bodyweight-adjusted ratios", async () => {
    // isBodyweight + leverage 1 means the "load" for e1RM purposes is bodyweight + added weight,
    // not just the added weight alone. Fallback bodyweight is 75kg (no bodyweightLogs seeded).
    const bwExerciseId = (await insertTestExercise(db, { slug: "bw-exercise", isBodyweight: true, bodyweightLeverage: 1 })).id;
    await db.insert(standards).values([
      { exerciseId: bwExerciseId, sex: "male", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
      { exerciseId: bwExerciseId, sex: "male", metric: "load_ratio", tier: "apprentice", division: 2, threshold: 0.8, trust: "real" },
      { exerciseId: bwExerciseId, sex: "male", metric: "load_ratio", tier: "athlete", division: 3, threshold: 1.0, trust: "real" },
    ]);

    // Session 1: bodyweight-only set (no added weight) establishes a peak ratio of ~1.167
    // (e1RM(75kg, 5 reps) / 75kg bodyweight).
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-bw-1",
        type: "start_workout",
        payload: { id: "workout-bw-1", startedAt: new Date("2026-01-01T10:00:00Z"), exercises: [{ id: "we-bw-1", exerciseId: bwExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-bw-1",
        type: "log_set",
        payload: { workoutExerciseId: "we-bw-1", setIndex: 0, weightKg: 0, reps: 5, kind: "normal", loggedAt: new Date("2026-01-01T10:05:00Z") },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-bw-1",
        type: "finish_workout",
        payload: { workoutId: "workout-bw-1", endedAt: new Date("2026-01-01T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    // Session 1b: same performance on a distinct day. Peak corroboration (XP/rank balancing
    // redesign §3) requires a second day at/above a result before it's confirmed as the stored
    // peak: without this, session 1 alone would leave `peakE1rm` null, and the improbable-jump
    // check below (which compares against a *stored* peak) could never fire at all.
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-bw-1b",
        type: "start_workout",
        payload: { id: "workout-bw-1b", startedAt: new Date("2026-01-02T10:00:00Z"), exercises: [{ id: "we-bw-1b", exerciseId: bwExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-bw-1b",
        type: "log_set",
        payload: { workoutExerciseId: "we-bw-1b", setIndex: 0, weightKg: 0, reps: 5, kind: "normal", loggedAt: new Date("2026-01-02T10:05:00Z") },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-bw-1b",
        type: "finish_workout",
        payload: { workoutId: "workout-bw-1b", endedAt: new Date("2026-01-02T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    // Session 2: a heavily-weighted set. With bodyweight-adjusted load (75kg body + 100kg added =
    // 175kg), the e1RM-ratio jump is ~1.33x above the stored peak ratio, well past the jump
    // heuristic's severity ceiling. Using raw added weight alone (the pre-fix bug: 100kg / 75kg
    // bodyweight ~= 1.33 vs. peak ratio ~1.167, only a ~0.14 fractional jump) would NOT have
    // tripped this check: the bodyweight-adjusted math is what makes this exercise's real jump
    // detectable at all.
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-bw-2",
        type: "start_workout",
        payload: { id: "workout-bw-2", startedAt: new Date("2026-01-03T10:00:00Z"), exercises: [{ id: "we-bw-2", exerciseId: bwExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-bw-2",
        type: "log_set",
        payload: { workoutExerciseId: "we-bw-2", setIndex: 0, weightKg: 100, reps: 5, kind: "normal", loggedAt: new Date("2026-01-03T10:05:00Z") },
      } as SyncItem,
    ]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-bw-2",
        type: "finish_workout",
        payload: { workoutId: "workout-bw-2", endedAt: new Date("2026-01-03T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    expect(result!.status).toBe("created");
    expect(result!.ranks?.some((r) => r.plausibilityReason === "improbable_jump")).toBe(true);
  });

  it("compares rep counts (not weightKg) for a metric===\"reps\" exercise, so an unrelated weightKg value doesn't false-positive a jump", async () => {
    const repsExerciseId = (await insertTestExercise(db, { slug: "reps-exercise" })).id;
    await db.insert(standards).values([
      { exerciseId: repsExerciseId, sex: "male", metric: "reps", tier: "apprentice", division: 3, threshold: 5, trust: "real" },
      { exerciseId: repsExerciseId, sex: "male", metric: "reps", tier: "athlete", division: 3, threshold: 15, trust: "real" },
    ]);

    // Session 1 establishes a peak: rankService.ts stores the rep count itself (8) as `peakE1rm`
    // for a reps-metric exercise: it is not an e1RM at all.
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-reps-1",
        type: "start_workout",
        payload: { id: "workout-reps-1", startedAt: new Date("2026-01-01T10:00:00Z"), exercises: [{ id: "we-reps-1", exerciseId: repsExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-reps-1",
        type: "log_set",
        payload: { workoutExerciseId: "we-reps-1", setIndex: 0, weightKg: null, reps: 8, kind: "normal", loggedAt: new Date("2026-01-01T10:05:00Z") },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-reps-1",
        type: "finish_workout",
        payload: { workoutId: "workout-reps-1", endedAt: new Date("2026-01-01T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    // Session 2's set happens to carry a large `weightKg` value even though this exercise is
    // reps-metric. An older version of this check would have built `sessionBestRatio` from that
    // raw weight (100 / 75kg bodyweight ~= 1.33) and compared it against peakE1rm/bodyweight
    // (8 / 75 ~= 0.107) as if both were load ratios: a huge, spurious "jump". The engagement-
    // audit-v3 Phase 3 fix instead compares rep count directly (session-best reps vs. stored-peak
    // reps), ignoring `weightKg` for a reps-metric exercise entirely: same rep count (8) both
    // sessions here, so this correctly reports no jump even with a wildly different weightKg.
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-reps-2",
        type: "start_workout",
        payload: { id: "workout-reps-2", startedAt: new Date("2026-01-02T10:00:00Z"), exercises: [{ id: "we-reps-2", exerciseId: repsExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-reps-2",
        type: "log_set",
        payload: { workoutExerciseId: "we-reps-2", setIndex: 0, weightKg: 100, reps: 8, kind: "normal", loggedAt: new Date("2026-01-02T10:05:00Z") },
      } as SyncItem,
    ]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-reps-2",
        type: "finish_workout",
        payload: { workoutId: "workout-reps-2", endedAt: new Date("2026-01-02T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    expect(result!.status).toBe("created");
    expect(result!.ranks?.every((r) => r.plausibilityReason == null)).toBe(true);
  });

  it("flags improbable_jump for a metric===\"reps\" exercise on an implausible rep-count spike (Phase 3 gap fix)", async () => {
    // Before engagement-audit-v3 Phase 3, every reps-metric exercise (pull-ups, push-ups, etc.)
    // was passed null sessionBestRatio/storedPeakRatio/apexThreshold, so the jump/ceiling
    // heuristics never ran for it at all: a single suspiciously large rep count would sail
    // through undetected as long as the rest of the session's pace looked normal. This test
    // exercises the fix: rep counts are compared the same way load ratios are for a load_ratio
    // exercise.
    const repsExerciseId = (await insertTestExercise(db, { slug: "reps-jump-exercise" })).id;
    await db.insert(standards).values([
      { exerciseId: repsExerciseId, sex: "male", metric: "reps", tier: "apprentice", division: 3, threshold: 5, trust: "real" },
      { exerciseId: repsExerciseId, sex: "male", metric: "reps", tier: "athlete", division: 3, threshold: 15, trust: "real" },
      { exerciseId: repsExerciseId, sex: "male", metric: "reps", tier: "apex", division: 1, threshold: 40, trust: "real" },
    ]);

    // Session 1 establishes a candidate of 8 reps.
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-repjump-1",
        type: "start_workout",
        payload: { id: "workout-repjump-1", startedAt: new Date("2026-01-01T10:00:00Z"), exercises: [{ id: "we-repjump-1", exerciseId: repsExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-repjump-1",
        type: "log_set",
        payload: { workoutExerciseId: "we-repjump-1", setIndex: 0, weightKg: null, reps: 8, kind: "normal", loggedAt: new Date("2026-01-01T10:05:00Z") },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-repjump-1",
        type: "finish_workout",
        payload: { workoutId: "workout-repjump-1", endedAt: new Date("2026-01-01T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    // Session 1b: same performance on a distinct day, corroborating it into a confirmed stored
    // peak (XP/rank balancing redesign §3): without this, session 1 alone leaves `peakE1rm`
    // null and the improbable-jump check below (which compares against a *stored* peak) could
    // never fire.
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-repjump-1b",
        type: "start_workout",
        payload: { id: "workout-repjump-1b", startedAt: new Date("2026-01-02T10:00:00Z"), exercises: [{ id: "we-repjump-1b", exerciseId: repsExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-repjump-1b",
        type: "log_set",
        payload: { workoutExerciseId: "we-repjump-1b", setIndex: 0, weightKg: null, reps: 8, kind: "normal", loggedAt: new Date("2026-01-02T10:05:00Z") },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-repjump-1b",
        type: "finish_workout",
        payload: { workoutId: "workout-repjump-1b", endedAt: new Date("2026-01-02T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    // Session 2: a single set at 25 reps: a >200% jump over the 8-rep stored peak, with an
    // otherwise unremarkable single-set session (no pace red flag).
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "start-repjump-2",
        type: "start_workout",
        payload: { id: "workout-repjump-2", startedAt: new Date("2026-01-03T10:00:00Z"), exercises: [{ id: "we-repjump-2", exerciseId: repsExerciseId, orderIndex: 0 }] },
      } as SyncItem,
    ]);
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "set-repjump-2",
        type: "log_set",
        payload: { workoutExerciseId: "we-repjump-2", setIndex: 0, weightKg: null, reps: 25, kind: "normal", loggedAt: new Date("2026-01-03T10:05:00Z") },
      } as SyncItem,
    ]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "finish-repjump-2",
        type: "finish_workout",
        payload: { workoutId: "workout-repjump-2", endedAt: new Date("2026-01-03T10:06:00Z"), pausedSeconds: 0 },
      } as SyncItem,
    ]);

    expect(result!.status).toBe("created");
    expect(result!.ranks?.some((r) => r.plausibilityReason === "improbable_jump")).toBe(true);
  });
});

describe("applySyncBatch: finish_workout consistency/variety bonuses", () => {
  function startItem(id: string, exId: string, startedAt: Date, clientId: string): SyncItem {
    return {
      clientId,
      type: "start_workout",
      payload: { id, startedAt, exercises: [{ id: `${id}-we`, exerciseId: exId, orderIndex: 0 }] },
    } as SyncItem;
  }

  function setItem(workoutExerciseId: string, loggedAt: Date, clientId: string): SyncItem {
    return {
      clientId,
      type: "log_set",
      payload: { workoutExerciseId, setIndex: 0, weightKg: 60, reps: 8, kind: "normal", loggedAt },
    } as SyncItem;
  }

  function finishItem(workoutId: string, endedAt: Date, clientId: string): SyncItem {
    return { clientId, type: "finish_workout", payload: { workoutId, endedAt, pausedSeconds: 0 } } as SyncItem;
  }

  it("a first-ever session gets the full variety bonus (all its own muscles are 'new') and a non-zero consistency bonus", async () => {
    await linkPrimaryMuscle(db, exerciseId, "shoulders");
    const day1 = new Date("2026-01-01T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startItem("workout-1", exerciseId, day1, "s1")]);
    await applySyncBatch(db, OWNER_USER_ID, [setItem("workout-1-we", day1, "set1")]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [finishItem("workout-1", new Date("2026-01-01T11:00:00Z"), "f1")]);

    expect(result!.status).toBe("created");
    expect(result!.newMuscleSlugs).toEqual(["shoulders"]);
    expect(result!.varietyBonusXp).toBe(computeVarietyBonus(1));
    expect(result!.consistencyBonusXp).toBe(computeConsistencyBonus(1));
    expect(result!.consistencyBonusXp).toBeGreaterThan(0);
  });

  it("a session whose muscles fully overlap the immediately-preceding session scores 0 variety, without affecting its own consistency bonus", async () => {
    await linkPrimaryMuscle(db, exerciseId, "shoulders");
    const day1 = new Date("2026-01-01T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startItem("workout-1", exerciseId, day1, "s1")]);
    await applySyncBatch(db, OWNER_USER_ID, [setItem("workout-1-we", day1, "set1")]);
    await applySyncBatch(db, OWNER_USER_ID, [finishItem("workout-1", new Date("2026-01-01T11:00:00Z"), "f1")]);

    const day2 = new Date("2026-01-02T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startItem("workout-2", exerciseId, day2, "s2")]);
    await applySyncBatch(db, OWNER_USER_ID, [setItem("workout-2-we", day2, "set2")]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [finishItem("workout-2", new Date("2026-01-02T11:00:00Z"), "f2")]);

    expect(result!.status).toBe("created");
    expect(result!.newMuscleSlugs).toEqual([]);
    expect(result!.varietyBonusXp).toBe(computeVarietyBonus(0));
    expect(result!.varietyBonusXp).toBe(0);
    // Additive-only: the second session's own consistency bonus (now streakDays=2) is unaffected
    // by scoring 0 on variety: it's strictly larger than day 1's, never penalized.
    expect(result!.consistencyBonusXp).toBe(computeConsistencyBonus(2));
    expect(result!.consistencyBonusXp!).toBeGreaterThan(computeConsistencyBonus(1));
  });

  it("a session training a genuinely new muscle gets a proportional variety bonus and names the muscle", async () => {
    const otherExerciseId = (await insertTestExercise(db, { slug: "other-exercise" })).id;
    await linkPrimaryMuscle(db, exerciseId, "shoulders");
    await linkPrimaryMuscle(db, otherExerciseId, "chest");

    const day1 = new Date("2026-01-01T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startItem("workout-1", exerciseId, day1, "s1")]);
    await applySyncBatch(db, OWNER_USER_ID, [setItem("workout-1-we", day1, "set1")]);
    await applySyncBatch(db, OWNER_USER_ID, [finishItem("workout-1", new Date("2026-01-01T11:00:00Z"), "f1")]);

    const day2 = new Date("2026-01-02T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startItem("workout-2", otherExerciseId, day2, "s2")]);
    await applySyncBatch(db, OWNER_USER_ID, [setItem("workout-2-we", day2, "set2")]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [finishItem("workout-2", new Date("2026-01-02T11:00:00Z"), "f2")]);

    expect(result!.status).toBe("created");
    expect(result!.newMuscleSlugs).toEqual(["chest"]);
    expect(result!.varietyBonusXp).toBe(computeVarietyBonus(1));
  });

  it("persists consistencyBonusXp and varietyBonusXp on the workouts row, not just in the returned result", async () => {
    await linkPrimaryMuscle(db, exerciseId, "shoulders");
    const day1 = new Date("2026-01-01T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startItem("workout-1", exerciseId, day1, "s1")]);
    await applySyncBatch(db, OWNER_USER_ID, [setItem("workout-1-we", day1, "set1")]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [finishItem("workout-1", new Date("2026-01-01T11:00:00Z"), "f1")]);

    const workoutRow = await db.query.workouts.findFirst({ where: eq(workouts.id, "workout-1") });
    expect(workoutRow!.consistencyBonusXp).toBe(result!.consistencyBonusXp);
    expect(workoutRow!.varietyBonusXp).toBe(result!.varietyBonusXp);
    expect(workoutRow!.consistencyBonusXp).not.toBeNull();
    expect(workoutRow!.varietyBonusXp).not.toBeNull();
  });

  it("a workout with zero logged sets finishes without throwing and produces zero bonuses", async () => {
    const day1 = new Date("2026-01-01T10:00:00Z");
    await applySyncBatch(db, OWNER_USER_ID, [startItem("workout-1", exerciseId, day1, "s1")]);
    // No log_set items at all.
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [finishItem("workout-1", new Date("2026-01-01T11:00:00Z"), "f1")]);

    expect(result!.status).toBe("created");
    expect(result!.newMuscleSlugs).toEqual([]);
    expect(result!.varietyBonusXp).toBe(0);
    // Consistency bonus is still earned for showing up, even with zero sets logged.
    expect(result!.consistencyBonusXp).toBe(computeConsistencyBonus(1));

    const workoutRow = await db.query.workouts.findFirst({ where: eq(workouts.id, "workout-1") });
    expect(workoutRow!.varietyBonusXp).toBe(0);
  });
});

describe("applySyncBatch: add_exercise", () => {
  it("creates a mid-session workout_exercise and is idempotent on its id", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    const item: SyncItem = {
      clientId: "client-add-1",
      type: "add_exercise",
      payload: { id: "we-2", workoutId: "workout-1", exerciseId, orderIndex: 1 },
    } as SyncItem;
    const [first] = await applySyncBatch(db, OWNER_USER_ID, [item]);
    expect(first!.status).toBe("created");
    const [second] = await applySyncBatch(db, OWNER_USER_ID, [item]);
    expect(second!.status).toBe("already_synced");
  });
});

describe("applySyncBatch: start_workout and finish_workout apply all at once", () => {
  /** Makes the next insert into `table` throw, to stop a handler halfway. */
  function failInsertsInto(table: string) {
    db.$client.exec(`create trigger boom before insert on ${table} begin select raise(abort, 'boom'); end`);
  }
  function stopFailing() {
    db.$client.exec("drop trigger boom");
  }

  const logItem: SyncItem = {
    clientId: "client-set-1",
    type: "log_set",
    payload: {
      workoutExerciseId: "we-1",
      setIndex: 0,
      weightKg: 100,
      reps: 5,
      kind: "normal",
      loggedAt: new Date("2026-01-01T10:05:00Z"),
    },
  };
  const finishItem: SyncItem = {
    clientId: "client-finish-1",
    type: "finish_workout",
    payload: { workoutId: "workout-1", endedAt: new Date("2026-01-01T11:00:00Z"), pausedSeconds: 0 },
  };

  const storedExerciseRowIds = async () => (await db.query.workoutExercises.findMany()).map((r) => r.id).sort();

  function twoExerciseStart(secondExerciseId: string): SyncItem {
    return startWorkoutItem({
      payload: {
        id: "workout-1",
        startedAt: new Date("2026-01-01T10:00:00Z"),
        exercises: [
          { id: "we-1", exerciseId, orderIndex: 0 },
          { id: "we-2", exerciseId: secondExerciseId, orderIndex: 1 },
        ],
      },
    });
  }

  it("a failed start leaves no workout row and the retry creates it complete", async () => {
    failInsertsInto("workout_exercises");
    const [failed] = await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    expect(failed).toMatchObject({ status: "error", error: "internal_error" });
    expect(await db.query.workouts.findMany()).toEqual([]);

    stopFailing();
    const [retried] = await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem()]);
    expect(retried!.status).toBe("created");
    expect(await db.query.workouts.findMany()).toHaveLength(1);
    expect(await storedExerciseRowIds()).toEqual(["we-1"]);
  });

  it("a failed finish leaves endedAt null and the retry computes streak, bonuses, ranks", async () => {
    await seedStandards(db, exerciseId);
    await linkPrimaryMuscle(db, exerciseId, "chest");
    await applySyncBatch(db, OWNER_USER_ID, [startWorkoutItem(), logItem]);

    // The PR row is the last thing a finish writes, so every earlier write has happened by then.
    failInsertsInto("prs");
    const [failed] = await applySyncBatch(db, OWNER_USER_ID, [finishItem]);
    expect(failed).toMatchObject({ status: "error", error: "internal_error" });
    expect(await db.query.workouts.findFirst()).toMatchObject({
      endedAt: null,
      consistencyBonusXp: null,
      varietyBonusXp: null,
    });
    expect(await db.query.streaks.findMany()).toEqual([]);
    expect(await db.query.ranks.findMany()).toEqual([]);
    expect(await db.query.rankEvents.findMany()).toEqual([]);

    stopFailing();
    const [retried] = await applySyncBatch(db, OWNER_USER_ID, [finishItem]);
    expect(retried).toMatchObject({ status: "created", newMuscleSlugs: ["chest"] });
    expect(retried!.ranks).toEqual([expect.objectContaining({ exerciseId })]);
    expect(await db.query.workouts.findFirst()).toMatchObject({
      endedAt: new Date("2026-01-01T11:00:00Z"),
      consistencyBonusXp: retried!.consistencyBonusXp,
      varietyBonusXp: computeVarietyBonus(1),
    });
    expect(await db.query.streaks.findMany()).toHaveLength(1);
    expect(await db.query.ranks.findMany()).toHaveLength(1);
    expect(await db.query.prs.findMany()).toHaveLength(1);
  });

  it("unknown exercise id returns error unknown_exercise", async () => {
    const item = twoExerciseStart("no-such-exercise");
    for (let attempt = 0; attempt < 2; attempt++) {
      const [result] = await applySyncBatch(db, OWNER_USER_ID, [item]);
      expect(result).toMatchObject({ status: "error", error: "unknown_exercise" });
    }
    expect(await db.query.workouts.findMany()).toEqual([]);
  });

  it.each([
    ["no exercise rows", []],
    ["some exercise rows", ["we-1"]],
  ])("a start for a stored workout with %s inserts the missing rows", async (_label, storedIds) => {
    const second = (await insertTestExercise(db)).id;
    await db
      .insert(workouts)
      .values({ id: "workout-1", userId: OWNER_USER_ID, clientId: "client-start-1", startedAt: new Date("2026-01-01T10:00:00Z") });
    for (const id of storedIds) {
      await db.insert(workoutExercises).values({ id, workoutId: "workout-1", exerciseId, orderIndex: 0 });
    }

    const [repaired] = await applySyncBatch(db, OWNER_USER_ID, [twoExerciseStart(second)]);
    expect(repaired).toMatchObject({ status: "created", serverId: "workout-1" });
    expect(await storedExerciseRowIds()).toEqual(["we-1", "we-2"]);

    const [replayed] = await applySyncBatch(db, OWNER_USER_ID, [twoExerciseStart(second)]);
    expect(replayed).toMatchObject({ status: "already_synced", serverId: "workout-1" });
  });
});

describe("applySyncBatch: late and out-of-order data", () => {
  function startItem(id: string, startedAt: string, extra: { exerciseId?: string; routineId?: string } = {}): SyncItem {
    return {
      clientId: `start-${id}`,
      type: "start_workout",
      payload: {
        id,
        routineId: extra.routineId,
        startedAt: new Date(startedAt),
        exercises: [{ id: `${id}-we`, exerciseId: extra.exerciseId ?? exerciseId, orderIndex: 0 }],
      },
    };
  }
  function setItem(workoutId: string, clientId: string, loggedAt: string, weightKg: number): SyncItem {
    return {
      clientId,
      type: "log_set",
      payload: { workoutExerciseId: `${workoutId}-we`, setIndex: 0, weightKg, reps: 5, kind: "normal", loggedAt: new Date(loggedAt) },
    };
  }
  function finishItem(workoutId: string, endedAt: string): SyncItem {
    return { clientId: `finish-${workoutId}`, type: "finish_workout", payload: { workoutId, endedAt: new Date(endedAt), pausedSeconds: 0 } };
  }

  it("a set applied after finish updates rank and PR", async () => {
    await seedStandards(db, exerciseId);
    await applySyncBatch(db, OWNER_USER_ID, [
      startItem("w1", "2026-01-01T10:00:00Z"),
      setItem("w1", "set-early", "2026-01-01T10:05:00Z", 40),
      finishItem("w1", "2026-01-01T11:00:00Z"),
    ]);
    const before = await db.query.workouts.findFirst({ where: eq(workouts.id, "w1") });

    const [late] = await applySyncBatch(db, OWNER_USER_ID, [setItem("w1", "set-late", "2026-01-01T10:10:00Z", 80)]);

    expect(late!.status).toBe("created");
    const rank = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) });
    expect(rank!.e1rm).toBeGreaterThan(80);
    const best = Math.max(...(await db.query.prs.findMany({ where: eq(prs.exerciseId, exerciseId) })).map((p) => p.value));
    expect(best).toBe(rank!.e1rm);
    expect(await db.query.workouts.findFirst({ where: eq(workouts.id, "w1") })).toEqual(before);
  });

  it("variety bonus compares with the workout that ended before this one", async () => {
    const shoulderExercise = (await insertTestExercise(db)).id;
    await linkPrimaryMuscle(db, exerciseId, "chest");
    await linkPrimaryMuscle(db, shoulderExercise, "shoulders");
    const session = (id: string, day: string, exId = exerciseId) => [
      startItem(id, `${day}T10:00:00Z`, { exerciseId: exId }),
      setItem(id, `set-${id}`, `${day}T10:05:00Z`, 60),
      finishItem(id, `${day}T11:00:00Z`),
    ];
    await applySyncBatch(db, OWNER_USER_ID, session("first", "2026-01-01"));
    await applySyncBatch(db, OWNER_USER_ID, session("third", "2026-01-03", shoulderExercise));

    const results = await applySyncBatch(db, OWNER_USER_ID, session("second", "2026-01-02"));

    expect(results[2]!.newMuscleSlugs).toEqual([]);
  });

  async function insertRoutineWithCycle(userId: string) {
    const [routine] = await db.insert(routines).values({ userId, name: "Push", orderIndex: 0 }).returning();
    await db.insert(mesocycles).values({ routineId: routine!.id, totalWeeks: 3, currentWeek: 1, weekPercents: "[100,105,60]" });
    return routine!.id;
  }
  const currentWeek = async (routineId: string) =>
    (await db.query.mesocycles.findFirst({ where: eq(mesocycles.routineId, routineId) }))!.currentWeek;

  it("finish advances the mesocycle exactly once, also on replay", async () => {
    const routineId = await insertRoutineWithCycle(OWNER_USER_ID);
    await applySyncBatch(db, OWNER_USER_ID, [startItem("w1", "2026-01-01T10:00:00Z", { routineId })]);
    expect(await currentWeek(routineId)).toBe(1);

    await applySyncBatch(db, OWNER_USER_ID, [finishItem("w1", "2026-01-01T11:00:00Z")]);
    expect(await currentWeek(routineId)).toBe(2);

    const [replay] = await applySyncBatch(db, OWNER_USER_ID, [finishItem("w1", "2026-01-01T11:00:00Z")]);
    expect(replay!.status).toBe("already_synced");
    expect(await currentWeek(routineId)).toBe(2);
  });

  it("finish does not advance past the last week", async () => {
    const routineId = await insertRoutineWithCycle(OWNER_USER_ID);
    for (const [i, id] of ["w1", "w2", "w3"].entries()) {
      await applySyncBatch(db, OWNER_USER_ID, [
        startItem(id, `2026-01-0${i + 1}T10:00:00Z`, { routineId }),
        finishItem(id, `2026-01-0${i + 1}T11:00:00Z`),
      ]);
    }
    expect(await currentWeek(routineId)).toBe(3);
  });

  it("a foreign routine id starts the workout without a routine and its mesocycle stays alone", async () => {
    const other = await insertTestUser(db);
    const routineId = await insertRoutineWithCycle(other.id);

    const results = await applySyncBatch(db, OWNER_USER_ID, [
      startItem("w1", "2026-01-01T10:00:00Z", { routineId }),
      finishItem("w1", "2026-01-01T11:00:00Z"),
    ]);

    expect(results.map((r) => r.status)).toEqual(["created", "created"]);
    expect((await db.query.workouts.findFirst({ where: eq(workouts.id, "w1") }))?.routineId).toBeNull();
    expect(await currentWeek(routineId)).toBe(1);

    const unknown = await applySyncBatch(db, OWNER_USER_ID, [
      startItem("w2", "2026-01-02T10:00:00Z", { routineId: "no-such-routine" }),
    ]);
    expect(unknown[0]!.status).toBe("created");
    expect((await db.query.workouts.findFirst({ where: eq(workouts.id, "w2") }))?.routineId).toBeNull();
  });
});

describe("applySyncBatch: the day a finish counts for", () => {
  async function finishAt(endedAt: string, localDate?: string) {
    const results = await applySyncBatch(db, OWNER_USER_ID, [
      startWorkoutItem({
        payload: { id: "workout-1", startedAt: new Date(endedAt), exercises: [{ id: "we-1", exerciseId, orderIndex: 0 }] },
      }),
      {
        clientId: "client-finish-1",
        type: "finish_workout",
        payload: { workoutId: "workout-1", endedAt: new Date(endedAt), pausedSeconds: 0, localDate },
      },
    ]);
    expect(results[1]!.status).toBe("created");
    const rows = await db.query.streaks.findMany();
    return { days: rows.map((r) => r.date), bonus: results[1]!.consistencyBonusXp };
  }

  it("a finish at 00:30 Europe/Berlin counts for that local day", async () => {
    const { days, bonus } = await finishAt("2026-03-09T23:30:00Z", "2026-03-10");

    expect(days).toEqual(["2026-03-10"]);
    expect(bonus).toBe(computeConsistencyBonus(1));
  });

  it("uses the UTC day for an item without localDate", async () => {
    expect((await finishAt("2026-03-09T23:30:00Z")).days).toEqual(["2026-03-09"]);
  });

  it("uses the UTC day when localDate is far from the finish time", async () => {
    expect((await finishAt("2026-03-09T23:30:00Z", "2026-03-20")).days).toEqual(["2026-03-09"]);
  });
});

describe("applySyncBatch: delete_set", () => {
  const start = (id: string, startedAt = "2026-01-01T10:00:00Z"): SyncItem => ({
    clientId: `start-${id}`,
    type: "start_workout",
    payload: { id, startedAt: new Date(startedAt), exercises: [{ id: `${id}-we`, exerciseId, orderIndex: 0 }] },
  });
  const logSet = (workoutId: string, clientId: string, loggedAt: string, weightKg: number): SyncItem => ({
    clientId,
    type: "log_set",
    payload: { workoutExerciseId: `${workoutId}-we`, setIndex: 0, weightKg, reps: 5, kind: "normal", loggedAt: new Date(loggedAt) },
  });
  const finish = (workoutId: string, endedAt: string): SyncItem => ({
    clientId: `finish-${workoutId}`,
    type: "finish_workout",
    payload: { workoutId, endedAt: new Date(endedAt), pausedSeconds: 0 },
  });
  const del = (workoutId: string, setClientId: string, clientId = `del-${setClientId}`): SyncItem => ({
    clientId,
    type: "delete_set",
    payload: { workoutId, setClientId },
  });
  const setRows = () => db.query.sets.findMany();

  it("undo removes the last set on the server", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [start("w1"), logSet("w1", "s1", "2026-01-01T10:05:00Z", 60)]);
    expect(await setRows()).toHaveLength(1);

    const [result] = await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s1")]);

    expect(result).toMatchObject({ clientId: "del-s1", status: "created" });
    expect(await setRows()).toHaveLength(0);
  });

  it("delete_set replay is harmless", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [start("w1"), logSet("w1", "s1", "2026-01-01T10:05:00Z", 60), logSet("w1", "s2", "2026-01-01T10:06:00Z", 62)]);
    await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s1")]);

    const [again] = await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s1")]);

    expect(again!.status).toBe("already_synced");
    expect((await setRows()).map((s) => s.clientId)).toEqual(["s2"]);
  });

  it("a set that never existed is not an error", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [start("w1")]);
    const [result] = await applySyncBatch(db, OWNER_USER_ID, [del("w1", "never-logged")]);
    expect(result!.status).toBe("already_synced");
  });

  it("never touches a set of another user or of another workout", async () => {
    const other = await insertTestUser(db);
    await applySyncBatch(db, other.id, [start("w-other"), logSet("w-other", "s-other", "2026-01-01T10:05:00Z", 60)]);
    await applySyncBatch(db, OWNER_USER_ID, [start("w1"), start("w2"), logSet("w2", "s-w2", "2026-01-01T10:05:00Z", 60)]);

    const results = await applySyncBatch(db, OWNER_USER_ID, [del("w-other", "s-other", "d1"), del("w1", "s-w2", "d2")]);

    expect(results.map((r) => r.status)).toEqual(["already_synced", "already_synced"]);
    expect((await setRows()).map((s) => s.clientId).sort()).toEqual(["s-other", "s-w2"]);
  });

  it("rebuilds rank and PR after the undo of a PR set in a finished workout", async () => {
    await seedStandards(db, exerciseId);
    await applySyncBatch(db, OWNER_USER_ID, [
      start("w1"),
      logSet("w1", "s-light", "2026-01-01T10:05:00Z", 40),
      logSet("w1", "s-heavy", "2026-01-01T10:10:00Z", 100),
      finish("w1", "2026-01-01T11:00:00Z"),
    ]);
    const heavyRank = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) });
    expect(heavyRank!.e1rm).toBeGreaterThan(100);

    await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s-heavy")]);

    const rank = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) });
    expect(rank!.e1rm).toBeLessThan(heavyRank!.e1rm!);
    const best = Math.max(...(await db.query.prs.findMany({ where: eq(prs.exerciseId, exerciseId) })).map((p) => p.value));
    expect(best).toBe(rank!.e1rm);
  });

  it("removes the rank row when the last counted set of an exercise is undone", async () => {
    await seedStandards(db, exerciseId);
    await applySyncBatch(db, OWNER_USER_ID, [start("w1"), logSet("w1", "s1", "2026-01-01T10:05:00Z", 80), finish("w1", "2026-01-01T11:00:00Z")]);
    expect(await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) })).toBeDefined();

    await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s1")]);

    expect(await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) })).toBeUndefined();
    expect(await db.query.prs.findMany({ where: eq(prs.exerciseId, exerciseId) })).toHaveLength(0);
  });

  it("does not change the rank of another user", async () => {
    await seedStandards(db, exerciseId);
    const other = await insertTestUser(db);
    await applySyncBatch(db, other.id, [start("w-o"), logSet("w-o", "s-o", "2026-01-01T10:05:00Z", 80), finish("w-o", "2026-01-01T11:00:00Z")]);
    await applySyncBatch(db, OWNER_USER_ID, [start("w1"), logSet("w1", "s1", "2026-01-01T10:05:00Z", 80), finish("w1", "2026-01-01T11:00:00Z")]);

    await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s1")]);

    const otherRank = await db.query.ranks.findFirst({ where: and(eq(ranks.userId, other.id), eq(ranks.exerciseId, exerciseId)) });
    expect(otherRank!.e1rm).toBeGreaterThan(80);
  });

  it("undo removes the last set locally and on the server", async () => {
    await applySyncBatch(db, OWNER_USER_ID, [start("w1"), logSet("w1", "s1", "2026-01-01T10:05:00Z", 60), logSet("w1", "s2", "2026-01-01T10:06:00Z", 62)]);

    await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s2")]);

    expect((await setRows()).map((s) => s.clientId)).toEqual(["s1"]);
  });

  describe("a stalled log_set that arrives after the delete_set", () => {
    it("does not bring the set back", async () => {
      await applySyncBatch(db, OWNER_USER_ID, [start("w1"), logSet("w1", "s1", "2026-01-01T10:05:00Z", 60)]);
      await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s1")]);

      const [late] = await applySyncBatch(db, OWNER_USER_ID, [logSet("w1", "s1", "2026-01-01T10:05:00Z", 60)]);

      expect(late!.status).toBe("already_synced");
      expect(await setRows()).toHaveLength(0);
    });

    it("also holds when the delete_set arrived before the log_set ever did", async () => {
      await applySyncBatch(db, OWNER_USER_ID, [start("w1")]);
      await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s1")]);

      const [late] = await applySyncBatch(db, OWNER_USER_ID, [logSet("w1", "s1", "2026-01-01T10:05:00Z", 60)]);

      expect(late!.status).toBe("already_synced");
      expect(await setRows()).toHaveLength(0);
    });

    it("keeps the rank of a finished workout when the stalled set arrives", async () => {
      await seedStandards(db, exerciseId);
      await applySyncBatch(db, OWNER_USER_ID, [start("w1"), logSet("w1", "s-heavy", "2026-01-01T10:05:00Z", 100), finish("w1", "2026-01-01T11:00:00Z")]);
      await applySyncBatch(db, OWNER_USER_ID, [del("w1", "s-heavy")]);

      await applySyncBatch(db, OWNER_USER_ID, [logSet("w1", "s-heavy", "2026-01-01T10:05:00Z", 100)]);

      expect(await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) })).toBeUndefined();
    });

    it("replaying both items is harmless", async () => {
      const batch = [start("w1"), logSet("w1", "s1", "2026-01-01T10:05:00Z", 60), del("w1", "s1")];
      await applySyncBatch(db, OWNER_USER_ID, batch);

      const again = await applySyncBatch(db, OWNER_USER_ID, batch);

      expect(again.map((r) => r.status)).toEqual(["already_synced", "already_synced", "already_synced"]);
      expect(await setRows()).toHaveLength(0);
    });

    it("is kept per user: another user can log the same client id", async () => {
      const other = await insertTestUser(db);
      await applySyncBatch(db, OWNER_USER_ID, [start("w1"), del("w1", "shared-id")]);
      await applySyncBatch(db, other.id, [start("w-o")]);

      const [result] = await applySyncBatch(db, other.id, [logSet("w-o", "shared-id", "2026-01-01T10:05:00Z", 60)]);

      expect(result!.status).toBe("created");
      expect((await setRows()).map((s) => s.userId)).toEqual([other.id]);
    });

    it("is removed with the workout", async () => {
      await applySyncBatch(db, OWNER_USER_ID, [start("w1"), del("w1", "s1")]);
      expect(await db.query.deletedSets.findMany()).toHaveLength(1);

      await db.delete(workouts).where(eq(workouts.id, "w1"));

      expect(await db.query.deletedSets.findMany()).toHaveLength(0);
    });

    it("is not written for a workout of another user", async () => {
      const other = await insertTestUser(db);
      await applySyncBatch(db, other.id, [start("w-o")]);

      await applySyncBatch(db, OWNER_USER_ID, [del("w-o", "s-x")]);

      expect(await db.query.deletedSets.findMany()).toHaveLength(0);
    });
  });

  describe("undoing a typo set in an open workout", () => {
    it("leaves ranks, PRs, rank events, peaks and XP of the older sessions unchanged", async () => {
      await seedStandards(db, exerciseId);
      await applySyncBatch(db, OWNER_USER_ID, [
        start("w1", "2026-01-01T10:00:00Z"),
        logSet("w1", "s-old-1", "2026-01-01T10:05:00Z", 60),
        finish("w1", "2026-01-01T11:00:00Z"),
        start("w2", "2026-01-08T10:00:00Z"),
        logSet("w2", "s-typo", "2026-01-08T10:05:00Z", 200),
      ]);
      const snapshot = async () => ({
        ranks: await db.query.ranks.findMany(),
        prs: await db.query.prs.findMany(),
        events: await db.query.rankEvents.findMany(),
        xp: await getXpSummary(db, OWNER_USER_ID),
      });
      const before = await snapshot();
      expect(before.ranks).toHaveLength(1);

      await applySyncBatch(db, OWNER_USER_ID, [del("w2", "s-typo")]);

      expect(await snapshot()).toEqual(before);
    });
  });
});
