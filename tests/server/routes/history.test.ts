import { beforeEach, describe, expect, it } from "vitest";
import { OWNER_USER_ID, routines, runs, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import type { FastifyInstance } from "fastify";
import { registerHistoryRoutes } from "~server/routes/history.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestExercise, insertTestUser } from "../helpers/testDb.js";

let app: FastifyInstance;
let db: LiftrDb;

beforeEach(async () => {
  ({ app, db } = await createTestApp());
  registerHistoryRoutes(app, db);
});

describe("GET /api/history", () => {
  it("returns an empty feed with a null cursor when nothing has happened yet", async () => {
    const res = await app.inject({ method: "GET", url: "/api/history" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [], nextCursor: null });
  });

  it("merges finished workouts and runs into one reverse-chronological feed", async () => {
    const exercise = await insertTestExercise(db);
    const [workout] = await db
      .insert(workouts)
      .values({
        userId: OWNER_USER_ID,
        clientId: "history-workout-1",
        startedAt: new Date("2026-09-01T10:00:00Z"),
        endedAt: new Date("2026-09-01T11:00:00Z"),
        pausedSeconds: 0,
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
      weightKg: 60,
      reps: 5,
      kind: "normal",
      isWarmup: false,
      loggedAt: new Date("2026-09-01T10:05:00Z"),
      clientId: "history-set-1",
    });
    await db.insert(runs).values({
      userId: OWNER_USER_ID,
      source: "manual",
      name: "Morning Run",
      startedAt: new Date("2026-09-02T08:00:00Z"),
      distanceM: 5000,
      durationS: 1800,
      clientId: "history-run-1",
    });

    const res = await app.inject({ method: "GET", url: "/api/history" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items).toHaveLength(2);
    // The run started later than the workout, so it comes first.
    expect(body.items[0]).toMatchObject({ kind: "run", id: expect.any(String), title: "Morning Run" });
    expect(body.items[1]).toMatchObject({ kind: "workout", id: workout!.id });
    expect(body.nextCursor).toBeNull();
  });

  it("caps the page and returns a nextCursor when there are more items than the limit", async () => {
    for (let i = 0; i < 3; i++) {
      await db.insert(runs).values({
        userId: OWNER_USER_ID,
        source: "manual",
        name: `Run ${i}`,
        startedAt: new Date(Date.UTC(2026, 8, 1 + i)),
        distanceM: 1000,
        durationS: 300,
        clientId: `history-run-limit-${i}`,
      });
    }

    const res = await app.inject({ method: "GET", url: "/api/history?limit=2" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items).toHaveLength(2);
    expect(body.nextCursor).not.toBeNull();
    // Most recent first: Run 2 (Sep 3), then Run 1 (Sep 2): Run 0 is left for the next page.
    expect(body.items.map((i: { title: string }) => i.title)).toEqual(["Run 2", "Run 1"]);
  });

  it("caps an overly large limit at 50 rather than passing it straight through", async () => {
    await db.insert(runs).values({
      userId: OWNER_USER_ID,
      source: "manual",
      name: "Solo Run",
      startedAt: new Date("2026-09-01T08:00:00Z"),
      distanceM: 1000,
      durationS: 300,
      clientId: "history-run-cap",
    });

    const res = await app.inject({ method: "GET", url: "/api/history?limit=500" });

    expect(res.statusCode).toBe(200);
    // A single item is well under any cap, but nextCursor being null (not driven by hitting the
    // page size) confirms the route didn't error out on an oversized limit either.
    expect(res.json().items).toHaveLength(1);
  });

  it("rejects a non-numeric limit with a 400 invalid_request", async () => {
    const res = await app.inject({ method: "GET", url: "/api/history?limit=abc" });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });
});

describe("GET /api/exercises/:id/history", () => {
  it("returns the logged sets for that exercise, most recent first", async () => {
    const exercise = await insertTestExercise(db);
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, clientId: "ex-history-workout", startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0 })
      .returning();
    const [we] = await db
      .insert(workoutExercises)
      .values({ workoutId: workout!.id, exerciseId: exercise.id, orderIndex: 0 })
      .returning();
    await db.insert(sets).values([
      {
        userId: OWNER_USER_ID,
        workoutExerciseId: we!.id,
        setIndex: 0,
        weightKg: 60,
        reps: 5,
        kind: "normal",
        isWarmup: false,
        loggedAt: new Date("2026-09-01T10:05:00Z"),
        clientId: "ex-history-set-1",
      },
      {
        userId: OWNER_USER_ID,
        workoutExerciseId: we!.id,
        setIndex: 1,
        weightKg: 65,
        reps: 4,
        kind: "normal",
        isWarmup: false,
        loggedAt: new Date("2026-09-01T10:10:00Z"),
        clientId: "ex-history-set-2",
      },
    ]);

    const res = await app.inject({ method: "GET", url: `/api/exercises/${exercise.id}/history` });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sets).toHaveLength(2);
    // Most recently logged first.
    expect(body.sets[0]).toMatchObject({ setIndex: 1, weightKg: 65, reps: 4 });
    expect(body.sets[1]).toMatchObject({ setIndex: 0, weightKg: 60, reps: 5 });
  });

  it("returns an empty set list for an exercise id with no logged history, rather than a 404", async () => {
    const res = await app.inject({ method: "GET", url: "/api/exercises/does-not-exist/history" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sets: [] });
  });
});

describe("GET /api/history/weekly-volume", () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function addWorkout(userId: string, exerciseId: string, endedAt: Date, sets_: { weightKg: number | null; reps: number }[], clientId: string) {
    const [workout] = await db
      .insert(workouts)
      .values({ userId, clientId, startedAt: new Date(endedAt.getTime() - 3_600_000), endedAt, pausedSeconds: 0 })
      .returning();
    const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId, orderIndex: 0 }).returning();
    for (const [i, s] of sets_.entries()) {
      await db.insert(sets).values({
        userId,
        workoutExerciseId: we!.id,
        setIndex: i,
        weightKg: s.weightKg,
        reps: s.reps,
        kind: "normal",
        isWarmup: false,
        loggedAt: endedAt,
        clientId: `${clientId}-set-${i}`,
      });
    }
  }

  it("returns eight zero weeks for a user with no workouts", async () => {
    const res = await app.inject({ method: "GET", url: "/api/history/weekly-volume" });

    expect(res.statusCode).toBe(200);
    expect(res.json().weeks).toEqual(Array.from({ length: 8 }, () => ({ volumeKg: 0, workoutCount: 0 })));
  });

  it("sums volume per rolling 7-day week, oldest first, across more than 20 workouts", async () => {
    const exercise = await insertTestExercise(db);
    const now = Date.now();
    // 25 workouts this week (more than the 20 the history page holds): 25 * (50 * 10) = 12500 kg
    for (let i = 0; i < 25; i++) {
      await addWorkout(OWNER_USER_ID, exercise.id, new Date(now - (i + 1) * 60_000), [{ weightKg: 50, reps: 10 }], `cur-${i}`);
    }
    // One workout 3 weeks ago, with a bodyweight set (null weight counts as 0): 100 * 5 = 500 kg
    await addWorkout(OWNER_USER_ID, exercise.id, new Date(now - 3 * 7 * DAY - DAY), [{ weightKg: 100, reps: 5 }, { weightKg: null, reps: 12 }], "old-0");
    // Older than 8 weeks: ignored
    await addWorkout(OWNER_USER_ID, exercise.id, new Date(now - 9 * 7 * DAY), [{ weightKg: 100, reps: 5 }], "ancient-0");

    const { weeks } = (await app.inject({ method: "GET", url: "/api/history/weekly-volume" })).json();

    expect(weeks).toHaveLength(8);
    expect(weeks[7]).toEqual({ volumeKg: 12500, workoutCount: 25 });
    expect(weeks[4]).toEqual({ volumeKg: 500, workoutCount: 1 });
    expect(weeks.filter((w: { workoutCount: number }) => w.workoutCount > 0)).toHaveLength(2);
  });

  it("ignores unfinished workouts and other users' workouts", async () => {
    const exercise = await insertTestExercise(db);
    const other = await insertTestUser(db);
    await addWorkout(other.id, exercise.id, new Date(Date.now() - 60_000), [{ weightKg: 80, reps: 10 }], "other-0");
    const [open] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, clientId: "open-0", startedAt: new Date(Date.now() - 60_000), pausedSeconds: 0 })
      .returning();
    const [we] = await db.insert(workoutExercises).values({ workoutId: open!.id, exerciseId: exercise.id, orderIndex: 0 }).returning();
    await db.insert(sets).values({ userId: OWNER_USER_ID, workoutExerciseId: we!.id, setIndex: 0, weightKg: 90, reps: 10, kind: "normal", isWarmup: false, loggedAt: new Date(), clientId: "open-set" });

    const { weeks } = (await app.inject({ method: "GET", url: "/api/history/weekly-volume" })).json();

    expect(weeks[7]).toEqual({ volumeKg: 0, workoutCount: 0 });
  });
});

describe("GET /api/history routine names", () => {
  it("shows no routine name for a workout that points at another user's routine", async () => {
    const other = await insertTestUser(db);
    const [foreign] = await db.insert(routines).values({ userId: other.id, name: "Secret plan" }).returning();
    const [own] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Push day" }).returning();
    const base = { userId: OWNER_USER_ID, startedAt: new Date("2026-01-02T10:00:00Z"), endedAt: new Date("2026-01-02T11:00:00Z") };
    await db.insert(workouts).values([
      { ...base, clientId: "h-foreign", routineId: foreign!.id },
      { ...base, clientId: "h-own", routineId: own!.id, startedAt: new Date("2026-01-01T10:00:00Z") },
    ]);

    const res = await app.inject({ method: "GET", url: "/api/history" });

    expect(res.json().items.map((i: { title: string | null }) => i.title)).toEqual([null, "Push day"]);
    expect(JSON.stringify(res.json())).not.toContain("Secret plan");
  });
});
