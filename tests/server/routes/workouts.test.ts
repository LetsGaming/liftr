import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { OWNER_USER_ID, prs, routines, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import { registerWorkoutRoutes } from "~server/routes/workouts.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestExercise, insertTestUser } from "../helpers/testDb.js";

describe("workout routes", () => {
  let app: Awaited<ReturnType<typeof createTestApp>>["app"];
  let db: LiftrDb;

  beforeEach(async () => {
    const testApp = await createTestApp();
    app = testApp.app;
    db = testApp.db;
    registerWorkoutRoutes(app, db);
  });

  describe("removed write routes", () => {
    it("has no POST /api/workouts: workouts start through /api/sync only", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/workouts",
        payload: { clientId: "c1", startedAt: "2026-01-01T10:00:00Z", exerciseIds: [] },
      });

      expect(res.statusCode).toBe(404);
      expect(await db.select().from(workouts)).toHaveLength(0);
    });

    it("has no PATCH /api/workouts/:id: a workout cannot be finished outside the sync path", async () => {
      const [workout] = await db
        .insert(workouts)
        .values({ userId: OWNER_USER_ID, clientId: "open-1", startedAt: new Date("2026-01-01T10:00:00Z"), pausedSeconds: 0 })
        .returning();

      const res = await app.inject({
        method: "PATCH",
        url: `/api/workouts/${workout!.id}`,
        payload: { endedAt: "2026-01-01T11:00:00Z", pausedSeconds: 30, notes: "felt strong" },
      });

      expect(res.statusCode).toBe(404);
      const row = await db.query.workouts.findFirst({ where: eq(workouts.id, workout!.id) });
      expect(row?.endedAt).toBeNull();
      expect(row?.notes).toBeNull();
    });
  });

  describe("GET /api/workouts/:id", () => {
    it("returns 404 for an unknown workout", async () => {
      const res = await app.inject({ method: "GET", url: "/api/workouts/does-not-exist" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not_found" });
    });

    it("returns full workout detail with a per-set isPr flag", async () => {
      const exercise = await insertTestExercise(db);
      const [workout] = await db
        .insert(workouts)
        .values({ userId: OWNER_USER_ID, clientId: "client-detail-1", startedAt: new Date("2026-01-01T10:00:00Z"), pausedSeconds: 0 })
        .returning();
      const [we] = await db
        .insert(workoutExercises)
        .values({ workoutId: workout!.id, exerciseId: exercise.id, orderIndex: 0 })
        .returning();
      const [prSet] = await db
        .insert(sets)
        .values({
          userId: OWNER_USER_ID,
          workoutExerciseId: we!.id,
          setIndex: 0,
          weightKg: 100,
          reps: 5,
          loggedAt: new Date("2026-01-01T10:05:00Z"),
          clientId: "set-pr",
        })
        .returning();
      const [plainSet] = await db
        .insert(sets)
        .values({
          userId: OWNER_USER_ID,
          workoutExerciseId: we!.id,
          setIndex: 1,
          weightKg: 80,
          reps: 5,
          loggedAt: new Date("2026-01-01T10:10:00Z"),
          clientId: "set-plain",
        })
        .returning();
      await db.insert(prs).values({ userId: OWNER_USER_ID, exerciseId: exercise.id, kind: "weight", value: 100, setId: prSet!.id, achievedAt: new Date() });

      const res = await app.inject({ method: "GET", url: `/api/workouts/${workout!.id}` });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.id).toBe(workout!.id);
      const setsById = new Map(body.workoutExercises[0].sets.map((s: { id: string; isPr: boolean }) => [s.id, s.isPr]));
      expect(setsById.get(prSet!.id)).toBe(true);
      expect(setsById.get(plainSet!.id)).toBe(false);
    });

    it("returns 404 for a workout belonging to another user", async () => {
      const otherUser = await insertTestUser(db);
      const [workout] = await db
        .insert(workouts)
        .values({ userId: otherUser.id, clientId: "other-user-workout-get", startedAt: new Date("2026-01-01T10:00:00Z"), pausedSeconds: 0 })
        .returning();

      const res = await app.inject({ method: "GET", url: `/api/workouts/${workout!.id}` });

      expect(res.statusCode).toBe(404);
    });
  });

  describe("DELETE /api/workouts/:id", () => {
    it("returns 404 for an unknown workout", async () => {
      const res = await app.inject({ method: "DELETE", url: "/api/workouts/does-not-exist" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not_found" });
    });

    it("deletes an existing workout and cascades its exercises", async () => {
      const exercise = await insertTestExercise(db);
      const [workout] = await db
        .insert(workouts)
        .values({ userId: OWNER_USER_ID, clientId: "client-delete-1", startedAt: new Date("2026-01-01T10:00:00Z"), pausedSeconds: 0 })
        .returning();
      await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId: exercise.id, orderIndex: 0 });

      const res = await app.inject({ method: "DELETE", url: `/api/workouts/${workout!.id}` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });

      const row = await db.query.workouts.findFirst({ where: eq(workouts.id, workout!.id) });
      expect(row).toBeUndefined();
    });

    it("returns 404 for a workout belonging to another user, leaving it undeleted", async () => {
      const otherUser = await insertTestUser(db);
      const [workout] = await db
        .insert(workouts)
        .values({ userId: otherUser.id, clientId: "other-user-workout-delete", startedAt: new Date("2026-01-01T10:00:00Z"), pausedSeconds: 0 })
        .returning();

      const res = await app.inject({ method: "DELETE", url: `/api/workouts/${workout!.id}` });

      expect(res.statusCode).toBe(404);
      const row = await db.query.workouts.findFirst({ where: eq(workouts.id, workout!.id) });
      expect(row).toBeDefined();
    });
  });
});
