import { beforeEach, describe, expect, it } from "vitest";
import { bodyweightLogs, OWNER_USER_ID, runs, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import {
  exportBodyweightPages,
  exportRunPages,
  exportSetPages,
  exportWorkoutPages,
} from "~server/repositories/exportRepository.js";
import { createTestDb, insertTestExercise } from "../helpers/testDb.js";

let db: LiftrDb;

function flat<T>(pages: Iterable<T[]>): T[] {
  return [...pages].flat();
}

beforeEach(() => {
  db = createTestDb();
});

describe("exportWorkoutPages", () => {
  it("returns an empty array when there are no workouts", async () => {
    const result = flat(exportWorkoutPages(db, OWNER_USER_ID));
    expect(result).toEqual([]);
  });

  it("orders workouts most-recently-started first", async () => {
    await db.insert(workouts).values({ userId: OWNER_USER_ID, clientId: "w-early", startedAt: new Date("2026-08-01T10:00:00Z"), pausedSeconds: 0 });
    await db.insert(workouts).values({ userId: OWNER_USER_ID, clientId: "w-late", startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0 });

    const result = flat(exportWorkoutPages(db, OWNER_USER_ID));

    expect(result.map((r) => r.clientId)).toEqual(["w-late", "w-early"]);
  });
});

describe("exportSetPages", () => {
  it("returns an empty array when there are no sets", async () => {
    const result = flat(exportSetPages(db, OWNER_USER_ID));
    expect(result).toEqual([]);
  });

  it("joins in the parent workout id and exercise slug, ordered oldest-logged-first", async () => {
    const ex = await insertTestExercise(db, { slug: "bench-press" });
    const [workout] = await db.insert(workouts).values({ userId: OWNER_USER_ID, clientId: "w1", startedAt: new Date(), pausedSeconds: 0 }).returning();
    const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId: ex.id, orderIndex: 0 }).returning();
    await db.insert(sets).values([
      { userId: OWNER_USER_ID, workoutExerciseId: we!.id, setIndex: 0, weightKg: 100, reps: 5, kind: "normal", isWarmup: false, loggedAt: new Date("2026-09-02T10:00:00Z"), clientId: "s-late" },
      { userId: OWNER_USER_ID, workoutExerciseId: we!.id, setIndex: 1, weightKg: 90, reps: 5, kind: "normal", isWarmup: false, loggedAt: new Date("2026-09-01T10:00:00Z"), clientId: "s-early" },
    ]);

    const result = flat(exportSetPages(db, OWNER_USER_ID));

    expect(result.map((r) => r.workoutId)).toEqual([workout!.id, workout!.id]);
    expect(result.every((r) => r.exerciseSlug === "bench-press")).toBe(true);
    expect(result.map((r) => r.weightKg)).toEqual([90, 100]);
  });
});

describe("exportRunPages", () => {
  it("returns an empty array when there are no runs", async () => {
    const result = flat(exportRunPages(db, OWNER_USER_ID));
    expect(result).toEqual([]);
  });

  it("orders runs most-recently-started first", async () => {
    await db.insert(runs).values({ userId: OWNER_USER_ID, source: "manual", startedAt: new Date("2026-08-01T10:00:00Z"), distanceM: 5000, durationS: 1800, clientId: "r-early" });
    await db.insert(runs).values({ userId: OWNER_USER_ID, source: "manual", startedAt: new Date("2026-09-01T10:00:00Z"), distanceM: 10000, durationS: 3600, clientId: "r-late" });

    const result = flat(exportRunPages(db, OWNER_USER_ID));

    expect(result.map((r) => r.clientId)).toEqual(["r-late", "r-early"]);
  });
});

describe("exportBodyweightPages", () => {
  it("returns an empty array when there are no logs", async () => {
    const result = flat(exportBodyweightPages(db, OWNER_USER_ID));
    expect(result).toEqual([]);
  });

  it("orders logs most-recent-date first", async () => {
    await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: "2026-08-01", weightKg: 80 });
    await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: "2026-09-01", weightKg: 81 });

    const result = flat(exportBodyweightPages(db, OWNER_USER_ID));

    expect(result.map((r) => r.date)).toEqual(["2026-09-01", "2026-08-01"]);
  });
});

describe("paging", () => {
  it("returns every row once across page boundaries, also with equal sort keys", async () => {
    const startedAt = new Date("2026-09-01T10:00:00Z");
    const rows = Array.from({ length: 1234 }, (_, i) => ({
      userId: OWNER_USER_ID,
      clientId: `w-${i}`,
      startedAt,
      pausedSeconds: 0,
    }));
    for (let i = 0; i < rows.length; i += 400) await db.insert(workouts).values(rows.slice(i, i + 400));

    const pages = [...exportWorkoutPages(db, OWNER_USER_ID)];
    const ids = pages.flat().map((w) => w.id);

    expect(pages.length).toBeGreaterThan(2);
    expect(ids).toHaveLength(1234);
    expect(new Set(ids).size).toBe(1234);
  });
});
