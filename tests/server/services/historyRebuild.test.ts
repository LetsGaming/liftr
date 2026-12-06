import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  OWNER_USER_ID,
  prs,
  rankEvents,
  ranks,
  runPoints,
  runPrs,
  runRankEvents,
  runRanks,
  runs,
  runStandards,
  sets,
  standards,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";
import { upsertBodyweightLog } from "~server/repositories/bodyweightRepository.js";
import { deleteRunAndRebuild, rebuildRunBucket } from "~server/services/runRankService.js";
import { rebuildExercise, recomputeRankForExercise } from "~server/services/rankService.js";
import { importHealthConnectRun } from "~server/services/runImportService.js";
import { applySyncBatch } from "~server/services/syncService.js";
import { deleteWorkoutAndRecomputeRanks } from "~server/services/workoutService.js";
import { getXpSummary } from "~server/services/xpService.js";
import { createTestDb, insertTestExercise, insertTestUser } from "../helpers/testDb.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let db: LiftrDb;
let exerciseId: string;
let counter = 0;

beforeEach(async () => {
  db = createTestDb();
  exerciseId = (await insertTestExercise(db)).id;
  await db.insert(standards).values([
    { exerciseId, sex: "male", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
    { exerciseId, sex: "male", metric: "load_ratio", tier: "athlete", division: 3, threshold: 1.1, trust: "real" },
    { exerciseId, sex: "male", metric: "load_ratio", tier: "apex", division: 1, threshold: 3, trust: "real" },
  ]);
  await db.insert(runStandards).values([
    { category: "5k", sex: "male", tier: "apprentice", division: 3, threshold: 3.0, trust: "real" },
    { category: "5k", sex: "male", tier: "athlete", division: 3, threshold: 4.5, trust: "real" },
  ]);
});

/** A workout that was never finished: still running, or cancelled. */
async function leaveOpen(weightKg: number, daysBack = 0) {
  const at = daysAgo(daysBack);
  const n = ++counter;
  const [workout] = await db.insert(workouts).values({ userId: OWNER_USER_ID, clientId: `w-${n}`, startedAt: at, pausedSeconds: 0 }).returning();
  const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId, orderIndex: 0 }).returning();
  await db.insert(sets).values({
    userId: OWNER_USER_ID,
    workoutExerciseId: we!.id,
    setIndex: 0,
    weightKg,
    reps: 5,
    kind: "normal",
    isWarmup: false,
    loggedAt: at,
    clientId: `s-${n}`,
  });
  return workout!;
}

const values = (rows: { value: number }[]) => rows.map((r) => Math.round(r.value));

interface WorkoutOptions {
  userId?: string;
  daysAgo?: number;
  multiplier?: number;
  consistencyBonusXp?: number;
}

/** One finished workout with one set, followed by the recompute that a finish runs. */
async function train(weightKg: number, options: WorkoutOptions = {}) {
  const userId = options.userId ?? OWNER_USER_ID;
  const at = daysAgo(options.daysAgo ?? 0);
  const n = ++counter;
  const [workout] = await db
    .insert(workouts)
    .values({
      userId,
      clientId: `w-${n}`,
      startedAt: at,
      endedAt: at,
      pausedSeconds: 0,
      plausibilityMultiplier: options.multiplier ?? 1,
      consistencyBonusXp: options.consistencyBonusXp ?? 0,
    })
    .returning();
  const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId, orderIndex: 0 }).returning();
  await db.insert(sets).values({
    userId,
    workoutExerciseId: we!.id,
    setIndex: 0,
    weightKg,
    reps: 5,
    kind: "normal",
    isWarmup: false,
    loggedAt: at,
    clientId: `s-${n}`,
  });
  await recomputeRankForExercise(db, userId, exerciseId, options.multiplier ?? 1);
  return workout!;
}

async function strengthRows(userId = OWNER_USER_ID) {
  return {
    rank: await db.query.ranks.findFirst({ where: and(eq(ranks.userId, userId), eq(ranks.exerciseId, exerciseId)) }),
    prs: await db.select().from(prs).where(eq(prs.userId, userId)),
    events: await db.select().from(rankEvents).where(eq(rankEvents.userId, userId)),
  };
}

async function runRows(userId = OWNER_USER_ID) {
  return {
    ranks: await db.select().from(runRanks).where(eq(runRanks.userId, userId)),
    prs: await db.select().from(runPrs).where(eq(runPrs.userId, userId)),
    events: await db.select().from(runRankEvents).where(eq(runRankEvents.userId, userId)),
  };
}

async function importRun(daysBack: number, durationS: number, userId = OWNER_USER_ID) {
  const start = daysAgo(daysBack).getTime();
  // About 5 km due north, so that the distance and the track agree. A fix every 5 s or less,
  // because a longer gap counts as a pause.
  const steps = durationS / 5;
  const points = Array.from({ length: steps + 1 }, (_, i) => ({
    t: new Date(start + i * 5000),
    lat: 52 + (i * 0.04497) / steps,
    lon: 13,
  }));
  return importHealthConnectRun(db, userId, {
    platformId: `hc-${++counter}`,
    name: null,
    rawWorkoutType: "RUNNING",
    startedAt: null,
    distanceM: null,
    durationS: null,
    points,
  });
}

describe("deleting a workout", () => {
  it("deleting a workout removes its PR", async () => {
    await train(60, { daysAgo: 3 });
    await train(60, { daysAgo: 2 });
    const wrong = await train(150, { daysAgo: 1 });
    await train(150, { daysAgo: 0 });
    const before = await strengthRows();
    expect(before.rank!.peakTier).toBe("athlete");

    const [last] = await db.select().from(workouts).where(eq(workouts.clientId, `w-${counter}`));
    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, last!.id);
    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, wrong.id);

    const after = await strengthRows();
    expect(after.rank!.peakTier).toBe("apprentice");
    expect(after.rank!.tier).toBe("apprentice");
    expect(after.prs).toHaveLength(1);
    expect(after.prs[0]!.value).toBeCloseTo(70);
    expect(after.events.map((e) => e.tier)).toEqual(["apprentice"]);
  });

  it("deleting all history removes the rank", async () => {
    const first = await train(60, { daysAgo: 1 });
    const second = await train(60);

    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, first.id);
    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, second.id);

    expect(await strengthRows()).toEqual({ rank: undefined, prs: [], events: [] });
  });

  it("never changes another user's rows", async () => {
    const other = await insertTestUser(db);
    await train(60, { userId: other.id, daysAgo: 1 });
    await train(60, { userId: other.id });
    const mine = await train(150, { daysAgo: 1 });
    await train(150);
    const before = await strengthRows(other.id);

    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, mine.id);

    expect(await strengthRows(other.id)).toEqual(before);
    await expect(deleteWorkoutAndRecomputeRanks(db, other.id, mine.id)).rejects.toThrow();
  });

  it("removes the deleted workout's bonus XP and keeps the frozen bonus of the others", async () => {
    await train(60, { daysAgo: 1, consistencyBonusXp: 100 });
    const second = await train(60, { consistencyBonusXp: 200 });
    const before = await getXpSummary(db, OWNER_USER_ID);

    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, second.id);

    const after = await getXpSummary(db, OWNER_USER_ID);
    expect(before.totalXp - after.totalXp).toBeGreaterThanOrEqual(200);
    const kept = await db.select().from(workouts);
    expect(kept.map((w) => w.consistencyBonusXp)).toEqual([100]);
  });
});

describe("flagged sets", () => {
  it("a flagged set never becomes a PR after a later clean session", async () => {
    await train(60, { daysAgo: 2 });
    await train(400, { daysAgo: 1, multiplier: 0.05 });
    await train(60);

    const rows = await strengthRows();
    expect(rows.prs.map((p) => Math.round(p.value))).toEqual([70]);
    expect(rows.rank!.peakTier).toBe("apprentice");
    expect(rows.rank!.e1rm).toBeCloseTo(70);

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);
    expect((await strengthRows()).prs.map((p) => Math.round(p.value))).toEqual([70]);
  });

  it("a moderately flagged session counts for the peak but not for a PR", async () => {
    await train(60, { daysAgo: 2, multiplier: 0.4 });
    await train(60, { daysAgo: 1, multiplier: 0.4 });

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    const rows = await strengthRows();
    expect(rows.prs).toEqual([]);
    expect(rows.rank!.peakTier).toBe("apprentice");
  });

  it("a finish judged implausible removes the record that an earlier recompute took from its sets", async () => {
    await train(60, { daysAgo: 3 });
    const startedAt = new Date(Date.now() - 60_000);
    const logSet = {
      clientId: "open-set",
      type: "log_set" as const,
      payload: { workoutExerciseId: "open-we", setIndex: 0, weightKg: 500, reps: 5, kind: "normal" as const, loggedAt: startedAt },
    };
    await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "open-start",
        type: "start_workout",
        payload: { id: "open-w", startedAt, exercises: [{ id: "open-we", exerciseId, orderIndex: 0 }] },
      },
      logSet,
    ]);
    // Another finish for the same exercise counts the not yet judged set.
    await recomputeRankForExercise(db, OWNER_USER_ID, exerciseId);
    expect((await strengthRows()).prs).toHaveLength(2);

    const [finish] = await applySyncBatch(db, OWNER_USER_ID, [
      { clientId: "open-finish", type: "finish_workout", payload: { workoutId: "open-w", endedAt: new Date(), pausedSeconds: 0 } },
    ]);

    const rows = await strengthRows();
    expect(rows.prs.map((p) => Math.round(p.value))).toEqual([70]);
    expect(finish!.ranks![0]).toMatchObject({ tier: rows.rank!.tier, lp: rows.rank!.lp, newPr: null });
    expect(rows.rank!.e1rm).toBeCloseTo(70);
  });
});

describe("workouts that were not finished", () => {
  it("cancelled-only history gives no rank, event or PR", async () => {
    await leaveOpen(400, 2);
    await leaveOpen(400, 1);

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    expect(await strengthRows()).toEqual({ rank: undefined, prs: [], events: [] });
  });

  it("cancelled sets enter at the next finished session, as in a finish", async () => {
    await leaveOpen(90, 2);
    await train(60, { daysAgo: 1 });
    const live = await strengthRows();
    expect(values(live.prs)).toEqual([105]);

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    const rows = await strengthRows();
    expect(values(rows.prs)).toEqual([105]);
    expect(rows.rank).toMatchObject({ tier: live.rank!.tier, e1rm: live.rank!.e1rm, peakTier: live.rank!.peakTier });
    expect(rows.events).toEqual(live.events);
  });

  it("a delete while a workout is open records nothing from it", async () => {
    await train(60, { daysAgo: 3 });
    await train(60, { daysAgo: 2 });
    const extra = await train(60, { daysAgo: 1 });
    await leaveOpen(400);

    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, extra.id);

    const rows = await strengthRows();
    expect(values(rows.prs)).toEqual([70]);
    expect(rows.rank).toMatchObject({ tier: "apprentice", peakTier: "apprentice" });
    expect(rows.rank!.e1rm).toBeCloseTo(70);
    expect(rows.events.map((e) => e.tier)).toEqual(["apprentice"]);
  });
});

describe("an exercise that lost its standards", () => {
  it("drops the PR of a deleted set and keeps the rest", async () => {
    await train(60, { daysAgo: 2 });
    const best = await train(90, { daysAgo: 1 });
    const before = await strengthRows();
    expect(values(before.prs).sort((a, b) => a - b)).toEqual([70, 105]);
    await db.delete(standards).where(eq(standards.exerciseId, exerciseId));

    await deleteWorkoutAndRecomputeRanks(db, OWNER_USER_ID, best.id);

    const after = await strengthRows();
    expect(values(after.prs)).toEqual([70]);
    expect(after.rank).toEqual(before.rank);
    expect(after.events).toEqual(before.events);
  });
});

describe("a replaced rank event", () => {
  async function eventsWithReason(occurredDaysAgo: number) {
    await train(60, { daysAgo: 2 });
    await train(60, { daysAgo: 1 });
    const [event] = (await strengthRows()).events;
    const occurredAt = new Date(event!.occurredAt.getTime() - occurredDaysAgo * DAY_MS + 1000);
    await db.update(rankEvents).set({ plausibilityReason: "pace", occurredAt });
    await rebuildExercise(db, OWNER_USER_ID, exerciseId);
    return (await strengthRows()).events;
  }

  it("hands its plausibility reason to an event of the same day", async () => {
    expect((await eventsWithReason(0)).map((e) => e.plausibilityReason)).toEqual(["pace"]);
  });

  it("does not hand it to an event of another day", async () => {
    expect((await eventsWithReason(5)).map((e) => e.plausibilityReason)).toEqual([null]);
  });
});

describe("a flagged finish", () => {
  it("reports no rank-up when the rebuild removes its event", async () => {
    await upsertBodyweightLog(db, OWNER_USER_ID, daysAgo(10).toISOString().slice(0, 10), 75);
    await train(60, { daysAgo: 3 });
    await train(60, { daysAgo: 2 });
    // Dated after the finish below: the finish values all sets with it, the replay does not.
    await upsertBodyweightLog(db, OWNER_USER_ID, daysAgo(-1).toISOString().slice(0, 10), 40);
    const startedAt = new Date(Date.now() - 60_000);

    const results = await applySyncBatch(db, OWNER_USER_ID, [
      {
        clientId: "fast-start",
        type: "start_workout",
        payload: { id: "fast-w", startedAt, exercises: [{ id: "fast-we", exerciseId, orderIndex: 0 }] },
      },
      {
        clientId: "fast-set",
        type: "log_set",
        payload: { workoutExerciseId: "fast-we", setIndex: 0, weightKg: 60, reps: 5, kind: "normal", loggedAt: startedAt },
      },
      {
        clientId: "fast-finish",
        type: "finish_workout",
        // One set in 9.6 s: flagged, but still able to move the peak.
        payload: { workoutId: "fast-w", endedAt: new Date(startedAt.getTime() + 9600), pausedSeconds: 0 },
      },
    ]);

    const [workout] = await db.select().from(workouts).where(eq(workouts.id, "fast-w"));
    expect(workout!.plausibilityMultiplier).toBeCloseTo(0.4);
    expect((await strengthRows()).events.map((e) => e.tier)).toEqual(["apprentice"]);
    expect(results[2]!.ranks![0]!.rankedUp).toBe(false);
  });
});

describe("a very long history", () => {
  // The bound is far above what a linear replay needs (well under a second) and far below what one
  // that rescans the history at every step needs (tens of seconds).
  const SESSIONS = 6000;
  const BOUND_MS = 5000;

  it("rebuilds an exercise in time", { timeout: 120_000 }, async () => {
    db.transaction((tx) => {
      for (let i = 0; i < SESSIONS; i++) {
        const at = daysAgo(SESSIONS - i);
        tx.insert(workouts).values({ id: `l${i}`, userId: OWNER_USER_ID, clientId: `l${i}`, startedAt: at, endedAt: at }).run();
        tx.insert(workoutExercises).values({ id: `le${i}`, workoutId: `l${i}`, exerciseId, orderIndex: 0 }).run();
        tx.insert(sets)
          .values({
            userId: OWNER_USER_ID,
            workoutExerciseId: `le${i}`,
            setIndex: 0,
            weightKg: 40 + (i % 50) / 10,
            reps: 5,
            kind: "normal",
            isWarmup: false,
            loggedAt: at,
            clientId: `ls${i}`,
          })
          .run();
      }
    });
    for (let i = 0; i < SESSIONS; i += 30) {
      await upsertBodyweightLog(db, OWNER_USER_ID, daysAgo(SESSIONS - i).toISOString().slice(0, 10), 75 + (i % 7) / 10);
    }

    const started = performance.now();
    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect((await strengthRows()).rank).toBeDefined();
  });

  it("rebuilds a run bucket in time", { timeout: 120_000 }, async () => {
    db.transaction((tx) => {
      for (let i = 0; i < SESSIONS; i++) {
        const at = daysAgo(SESSIONS - i);
        tx.insert(runs)
          .values({
            id: `r${i}`,
            userId: OWNER_USER_ID,
            clientId: `r${i}`,
            source: "gpx",
            activityType: "run",
            startedAt: at,
            distanceM: 5000,
            durationS: 1600 - (i % 50),
          })
          .run();
        tx.insert(runPoints).values({ runId: `r${i}`, idx: 0, t: at, lat: 52, lon: 13 }).run();
      }
    });

    const started = performance.now();
    await rebuildRunBucket(db, OWNER_USER_ID, "run", "5k");

    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect((await runRows()).ranks).toHaveLength(1);
  });
});

describe("rebuildExercise", () => {
  it("running twice gives the same rows, with no new rank event or PR", async () => {
    await train(60, { daysAgo: 2 });
    await train(60, { daysAgo: 1 });
    await train(100);
    await rebuildExercise(db, OWNER_USER_ID, exerciseId);
    const once = await strengthRows();

    await new Promise((resolve) => setTimeout(resolve, 5));
    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    expect(await strengthRows()).toEqual(once);
  });

  it("keeps the rows that the history supports, including a rank event's plausibility reason", async () => {
    await train(60, { daysAgo: 1 });
    await train(60);
    await db.update(rankEvents).set({ plausibilityReason: "pace" });
    const before = await strengthRows();

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    const after = await strengthRows();
    expect(after.prs).toEqual(before.prs);
    expect(after.events).toEqual(before.events);
  });

  it("drops a stored peak that the history does not support", async () => {
    await train(60, { daysAgo: 1 });
    await train(60);
    await db.update(ranks).set({ tier: "apex", division: 1, lp: 100, peakTier: "apex", peakDivision: 1, peakLp: 100 });
    await db
      .insert(rankEvents)
      .values({ userId: OWNER_USER_ID, exerciseId, tier: "apex", division: 1, occurredAt: new Date() });

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    const rows = await strengthRows();
    expect(rows.rank).toMatchObject({ tier: "apprentice", peakTier: "apprentice" });
    expect(rows.events.map((e) => e.tier)).toEqual(["apprentice"]);
  });

  it("keeps a peak after a later bodyweight gain", async () => {
    await upsertBodyweightLog(db, OWNER_USER_ID, daysAgo(40).toISOString().slice(0, 10), 75);
    await train(90, { daysAgo: 20 });
    await train(90, { daysAgo: 19 });
    expect((await strengthRows()).rank!.peakTier).toBe("athlete");
    await upsertBodyweightLog(db, OWNER_USER_ID, daysAgo(1).toISOString().slice(0, 10), 120);

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    expect((await strengthRows()).rank!.peakTier).toBe("athlete");
  });

  it("changes nothing when the bodyweight crept up between equal lifts", async () => {
    await upsertBodyweightLog(db, OWNER_USER_ID, daysAgo(3).toISOString().slice(0, 10), 80);
    await train(90, { daysAgo: 3 });
    await upsertBodyweightLog(db, OWNER_USER_ID, daysAgo(2).toISOString().slice(0, 10), 81);
    await train(90, { daysAgo: 2 });
    const before = await strengthRows();
    expect(before.rank!.peakTier).toBe("athlete");

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    const after = await strengthRows();
    expect({ ...after.rank, computedAt: 0 }).toEqual({ ...before.rank, computedAt: 0 });
    expect(after.events).toEqual(before.events);
    expect(after.prs).toEqual(before.prs);
  });

  it("does not lift a current rank that is still climbing back to the peak", async () => {
    await train(90, { daysAgo: 2 });
    await train(90, { daysAgo: 1 });
    await db.update(ranks).set({ tier: "apprentice", division: 3, lp: 10 });

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);

    expect((await strengthRows()).rank).toMatchObject({ tier: "apprentice", lp: 10, peakTier: "athlete" });
  });
});

describe("run buckets", () => {
  it("concurrent run imports create one rank event", async () => {
    await importRun(2, 1500);

    await Promise.all([importRun(1, 1500), importRun(0, 1500)]);

    const rows = await runRows();
    expect(rows.ranks).toHaveLength(1);
    expect(rows.events).toHaveLength(1);
  });

  it("deleting a run removes its record and rank-up, and deleting all removes the rank", async () => {
    const slow = [await importRun(5, 1500), await importRun(4, 1500)];
    const fast = [await importRun(3, 1000), await importRun(2, 1000)];
    expect((await runRows()).ranks[0]!.peakTier).toBe("athlete");

    for (const run of fast) await deleteRunAndRebuild(db, OWNER_USER_ID, run.id);

    const rows = await runRows();
    expect(rows.ranks[0]).toMatchObject({ tier: "apprentice", peakTier: "apprentice" });
    expect(rows.events.map((e) => e.tier)).toEqual(["apprentice"]);
    expect(rows.prs.map((p) => p.kind).sort()).toEqual(["speed", "time"]);
    expect(rows.prs.every((p) => slow.some((run) => run.id === p.runId))).toBe(true);

    for (const run of slow) await deleteRunAndRebuild(db, OWNER_USER_ID, run.id);
    expect(await runRows()).toEqual({ ranks: [], prs: [], events: [] });
  });

  it("never changes another user's rows", async () => {
    const other = await insertTestUser(db);
    await importRun(2, 1500, other.id);
    await importRun(1, 1500, other.id);
    const mine = await importRun(1, 1000);
    const before = await runRows(other.id);

    await expect(deleteRunAndRebuild(db, other.id, mine.id)).rejects.toThrow();
    await deleteRunAndRebuild(db, OWNER_USER_ID, mine.id);

    expect(await runRows(other.id)).toEqual(before);
    expect(await runRows()).toEqual({ ranks: [], prs: [], events: [] });
  });

  it("running twice gives the same rows", async () => {
    await importRun(3, 1500);
    await importRun(2, 1500);
    await importRun(1, 1000);
    await rebuildRunBucket(db, OWNER_USER_ID, "run", "5k");
    const once = await runRows();

    await new Promise((resolve) => setTimeout(resolve, 5));
    await rebuildRunBucket(db, OWNER_USER_ID, "run", "5k");

    expect(await runRows()).toEqual(once);
  });

  it("a flagged run never becomes a record after a later clean run", async () => {
    await importRun(3, 1500);
    const flagged = await importRun(2, 400); // 12.5 m/s
    expect(flagged.plausibilityMultiplier).toBeLessThan(0.3);
    await importRun(1, 1500);

    const rows = await runRows();
    expect(rows.prs.every((p) => p.runId !== flagged.id)).toBe(true);
    expect(rows.ranks[0]!.bestSpeedMps).toBeLessThan(4);
  });
});
