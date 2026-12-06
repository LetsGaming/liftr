import { beforeEach, describe, expect, it } from "vitest";
import { OWNER_USER_ID, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import { createTestDb, insertTestExercise } from "../helpers/testDb.js";
import { getHistoryPage } from "~server/services/historyService.js";
import { getXpSummary } from "~server/services/xpService.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

describe("getHistoryPage", () => {
  it("adds the finished workout's consistency/variety bonuses on top of the per-set XP total, matching getXpSummary's figure for the same session", async () => {
    const exercise = await insertTestExercise(db);
    const [workout] = await db
      .insert(workouts)
      .values({
        userId: OWNER_USER_ID,
        clientId: "w-bonus",
        startedAt: new Date("2026-09-01T10:00:00Z"),
        endedAt: new Date("2026-09-01T11:00:00Z"),
        pausedSeconds: 0,
        // No exercise rank exists for this exercise, so tier is null (multiplier 1); this is the
        // only set ever logged, so repeat-decay occurrence is 1 (multiplier 1) and
        // plausibilityMultiplier defaults to 1. computeSetXp therefore reduces to
        // BODYWEIGHT_NOMINAL_LOAD_KG (3) * reps (10) = 30, regardless of the weight typed here.
        consistencyBonusXp: 85,
        varietyBonusXp: 150,
      })
      .returning();
    const [we] = await db
      .insert(workoutExercises)
      .values({ workoutId: workout!.id, exerciseId: exercise.id, orderIndex: 0 })
      .returning();
    await db.insert(sets).values({
      userId: OWNER_USER_ID,
      workoutExerciseId: we!.id,
      setIndex: 0,
      weightKg: 999999, // arbitrary/absurd weight: must not affect XP magnitude at all
      reps: 10,
      kind: "normal",
      isWarmup: false,
      loggedAt: new Date("2026-09-01T10:05:00Z"),
      clientId: "s-bonus",
    });

    const page = await getHistoryPage(db, OWNER_USER_ID, undefined, 20);

    const item = page.items.find((i) => i.id === workout!.id);
    // per-set XP (30) + consistencyBonusXp (85) + varietyBonusXp (150) = 265: must equal
    // exactly what getXpSummary would report for this same finished session (see
    // xpService.test.ts's identically-shaped fixture), or the history feed and the Finish
    // Sequence would silently disagree about the same past session's XP.
    expect(item?.meta.xp).toBe(265);
  });

  it("treats a workout's null bonus columns as contributing 0, without throwing or producing NaN", async () => {
    const exercise = await insertTestExercise(db);
    const [workout] = await db
      .insert(workouts)
      .values({
        userId: OWNER_USER_ID,
        clientId: "w-null-bonus",
        startedAt: new Date("2026-09-02T10:00:00Z"),
        endedAt: new Date("2026-09-02T11:00:00Z"),
        pausedSeconds: 0,
        // consistencyBonusXp/varietyBonusXp intentionally omitted: both default to null.
      })
      .returning();
    const [we] = await db
      .insert(workoutExercises)
      .values({ workoutId: workout!.id, exerciseId: exercise.id, orderIndex: 0 })
      .returning();
    await db.insert(sets).values({
      userId: OWNER_USER_ID,
      workoutExerciseId: we!.id,
      setIndex: 0,
      weightKg: 50,
      reps: 5,
      kind: "normal",
      isWarmup: false,
      loggedAt: new Date("2026-09-02T10:05:00Z"),
      clientId: "s-null-bonus",
    });

    const page = await getHistoryPage(db, OWNER_USER_ID, undefined, 20);

    const item = page.items.find((i) => i.id === workout!.id);
    // per-set XP only: BODYWEIGHT_NOMINAL_LOAD_KG (3) * reps (5) = 15; null bonus columns must
    // be treated as 0, not propagate as NaN.
    expect(item?.meta.xp).toBe(15);
    expect(Number.isNaN(item?.meta.xp)).toBe(false);
  });
});

describe("getHistoryPage: workout end", () => {
  it("states when each workout ended", async () => {
    await db.insert(workouts).values({
      userId: OWNER_USER_ID,
      clientId: "w-night",
      startedAt: new Date("2026-09-01T23:30:00Z"),
      endedAt: new Date("2026-09-02T00:30:00Z"),
      pausedSeconds: 0,
    });

    const page = await getHistoryPage(db, OWNER_USER_ID, undefined, 20);

    expect(page.items[0]!.meta.endedAt).toBe("2026-09-02T00:30:00.000Z");
  });
});

describe("getHistoryPage: XP adds up", () => {
  it("history XP of repeated sets sums to the summary total", async () => {
    const exercise = await insertTestExercise(db);
    // Three sessions of the same exercise, weight and reps: later sessions earn less (repeat
    // decay), and the bonuses are fractional, so every figure needs the same rounding.
    for (let day = 1; day <= 3; day++) {
      const [workout] = await db
        .insert(workouts)
        .values({
          userId: OWNER_USER_ID,
          clientId: `w-repeat-${day}`,
          startedAt: new Date(`2026-09-0${day}T10:00:00Z`),
          endedAt: new Date(`2026-09-0${day}T11:00:00Z`),
          pausedSeconds: 0,
          consistencyBonusXp: 33.3 + day * 0.4,
          varietyBonusXp: 10.5,
        })
        .returning();
      const [we] = await db
        .insert(workoutExercises)
        .values({ workoutId: workout!.id, exerciseId: exercise.id, orderIndex: 0 })
        .returning();
      for (let i = 0; i < 3; i++) {
        await db.insert(sets).values({
          userId: OWNER_USER_ID,
          workoutExerciseId: we!.id,
          setIndex: i,
          weightKg: 60,
          reps: 7,
          kind: "normal",
          isWarmup: false,
          loggedAt: new Date(`2026-09-0${day}T10:0${i + 1}:00Z`),
          clientId: `s-repeat-${day}-${i}`,
        });
      }
    }

    const page = await getHistoryPage(db, OWNER_USER_ID, undefined, 20);
    const historyTotal = page.items.reduce((sum, i) => sum + (i.meta.xp as number), 0);
    const summary = await getXpSummary(db, OWNER_USER_ID);

    expect(page.items).toHaveLength(3);
    expect(historyTotal).toBe(summary.totalXp);
    // Decay really applied: the last session earned less than the first.
    const byDay = [...page.items].reverse().map((i) => i.meta.xp as number);
    expect(byDay[2]!).toBeLessThan(byDay[0]!);
  });
});
