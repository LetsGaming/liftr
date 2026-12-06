import { describe, expect, it } from "vitest";
import { OWNER_USER_ID, mesocycles, routineExercises, routines } from "@liftr/db";
import { registerRoutineRoutes } from "~server/routes/routines.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestExercise, insertTestUser } from "../helpers/testDb.js";

describe("GET /api/routines", () => {
  it("returns an empty array when there are no routines", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({ method: "GET", url: "/api/routines" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });

  it("returns active routines with their exercises and active mesocycle, excluding archived ones", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const [active] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Push Day", orderIndex: 0 }).returning();
    await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Archived Day", orderIndex: 1, archivedAt: new Date() });
    await db.insert(mesocycles).values({
      routineId: active!.id,
      totalWeeks: 4,
      currentWeek: 2,
      weekPercents: JSON.stringify([80, 85, 90, 60]),
    });

    const res = await app.inject({ method: "GET", url: "/api/routines" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ id: active!.id, name: "Push Day" });
    expect(body[0].mesocycle).toMatchObject({ routineId: active!.id, totalWeeks: 4, currentWeek: 2, weekPercents: [80, 85, 90, 60] });
  });

  it("reports mesocycle null for a routine with no active cycle", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    await db.insert(routines).values({ userId: OWNER_USER_ID, name: "No Cycle", orderIndex: 0 });

    const res = await app.inject({ method: "GET", url: "/api/routines" });

    expect(res.json()[0].mesocycle).toBeNull();
  });

  it("excludes routines belonging to another user", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const otherUser = await insertTestUser(db);
    await db.insert(routines).values({ userId: otherUser.id, name: "Not mine", orderIndex: 0 });

    const res = await app.inject({ method: "GET", url: "/api/routines" });

    expect(res.json()).toEqual([]);
  });
});

describe("POST /api/routines", () => {
  it("creates a routine with its exercise list", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db, { slug: "bench-press" });

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: {
        name: "Push Day",
        orderIndex: 0,
        exercises: [{ exerciseId: exercise.id, orderIndex: 0, targetSets: [{ reps: 5, weightKg: 100 }] }],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ name: "Push Day", orderIndex: 0 });
    expect(body.id).toEqual(expect.any(String));

    const listRes = await app.inject({ method: "GET", url: "/api/routines" });
    const listed = listRes.json()[0];
    expect(listed.routineExercises).toHaveLength(1);
    expect(listed.routineExercises[0]).toMatchObject({ exerciseId: exercise.id, targetSets: [{ reps: 5, weightKg: 100 }] });
  });

  it("defaults exercises to an empty list when omitted", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({ method: "POST", url: "/api/routines", payload: { name: "Empty Routine" } });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: "Empty Routine", orderIndex: 0 });
  });

  it("rejects a missing name with the real 400 invalid_request shape", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({ method: "POST", url: "/api/routines", payload: { orderIndex: 0 } });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects an empty name", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({ method: "POST", url: "/api/routines", payload: { name: "" } });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects a routine exercise with zero target sets", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db);

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "Bad Routine", exercises: [{ exerciseId: exercise.id, orderIndex: 0, targetSets: [] }] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects a negative restBetweenSetsSeconds (0 is legitimate, negative is not)", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db);

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: {
        name: "Bad Rest",
        exercises: [{ exerciseId: exercise.id, orderIndex: 0, restBetweenSetsSeconds: -1 }],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects a routine name over the length cap with 400, not 500", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "A".repeat(501) },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects a body over Fastify's bodyLimit with 413, not a bare 500", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "A".repeat(2_000_000) },
    });

    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ error: "payload_too_large" });
  });

  it("accepts a zero restBetweenSetsSeconds (BUG-02 regression)", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db);

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: {
        name: "No Rest",
        exercises: [{ exerciseId: exercise.id, orderIndex: 0, restBetweenSetsSeconds: 0 }],
      },
    });

    expect(res.statusCode).toBe(201);
  });
});

describe("PATCH /api/routines/:id", () => {
  it("updates name and orderIndex", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Old Name", orderIndex: 0 }).returning();

    const res = await app.inject({
      method: "PATCH",
      url: `/api/routines/${routine!.id}`,
      payload: { name: "New Name", orderIndex: 3 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const listRes = await app.inject({ method: "GET", url: "/api/routines" });
    expect(listRes.json()[0]).toMatchObject({ name: "New Name", orderIndex: 3 });
  });

  it("replaces the exercise list wholesale when exercises is provided", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exerciseA = await insertTestExercise(db, { slug: "a" });
    const exerciseB = await insertTestExercise(db, { slug: "b" });
    const createRes = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "R", exercises: [{ exerciseId: exerciseA.id, orderIndex: 0 }] },
    });
    const routineId = createRes.json().id;

    const res = await app.inject({
      method: "PATCH",
      url: `/api/routines/${routineId}`,
      payload: { exercises: [{ exerciseId: exerciseB.id, orderIndex: 0 }] },
    });

    expect(res.statusCode).toBe(200);
    const listRes = await app.inject({ method: "GET", url: "/api/routines" });
    const listed = listRes.json()[0];
    expect(listed.routineExercises).toHaveLength(1);
    expect(listed.routineExercises[0].exerciseId).toBe(exerciseB.id);
  });

  it("leaves the exercise list untouched when exercises is omitted", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db);
    const createRes = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "R", exercises: [{ exerciseId: exercise.id, orderIndex: 0 }] },
    });
    const routineId = createRes.json().id;

    const res = await app.inject({ method: "PATCH", url: `/api/routines/${routineId}`, payload: { name: "Renamed" } });

    expect(res.statusCode).toBe(200);
    const listRes = await app.inject({ method: "GET", url: "/api/routines" });
    expect(listRes.json()[0].routineExercises).toHaveLength(1);
  });

  it("leaves orderIndex untouched when it is omitted", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "R", orderIndex: 3 }).returning();

    const res = await app.inject({
      method: "PATCH",
      url: `/api/routines/${routine!.id}`,
      payload: { name: "Renamed" },
    });

    expect(res.statusCode).toBe(200);
    const listRes = await app.inject({ method: "GET", url: "/api/routines" });
    expect(listRes.json()[0]).toMatchObject({ name: "Renamed", orderIndex: 3 });
  });

  it("rejects a malformed body (wrong type for name)", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "R", orderIndex: 0 }).returning();

    const res = await app.inject({ method: "PATCH", url: `/api/routines/${routine!.id}`, payload: { name: 123 } });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("404s for an id that doesn't exist, rather than silently reporting ok for zero affected rows", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({ method: "PATCH", url: "/api/routines/does-not-exist", payload: { name: "New Name" } });

    expect(res.statusCode).toBe(404);
  });

  it("returns 404 for a routine belonging to another user", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const otherUser = await insertTestUser(db);
    const [routine] = await db.insert(routines).values({ userId: otherUser.id, name: "Not mine", orderIndex: 0 }).returning();

    const res = await app.inject({ method: "PATCH", url: `/api/routines/${routine!.id}`, payload: { name: "Hijacked" } });

    expect(res.statusCode).toBe(404);
  });
});

describe("DELETE /api/routines/:id", () => {
  it("archives the routine so it drops out of the active list", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "To Delete", orderIndex: 0 }).returning();

    const res = await app.inject({ method: "DELETE", url: `/api/routines/${routine!.id}` });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const listRes = await app.inject({ method: "GET", url: "/api/routines" });
    expect(listRes.json()).toEqual([]);
  });

  it("404s for an id that doesn't exist", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({ method: "DELETE", url: "/api/routines/does-not-exist" });

    expect(res.statusCode).toBe(404);
  });

  it("returns 404 for a routine belonging to another user, leaving it unarchived", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const otherUser = await insertTestUser(db);
    const [routine] = await db.insert(routines).values({ userId: otherUser.id, name: "Not mine", orderIndex: 0 }).returning();

    const res = await app.inject({ method: "DELETE", url: `/api/routines/${routine!.id}` });

    expect(res.statusCode).toBe(404);
    const row = await db.query.routines.findFirst({ where: (r, { eq }) => eq(r.id, routine!.id) });
    expect(row?.archivedAt).toBeNull();
  });
});

describe("routine target limits", () => {
  it.each([
    ["reps above the maximum", { reps: 201, weightKg: 100 }],
    ["weightKg above the maximum", { reps: 5, weightKg: 500.5 }],
    ["a negative weightKg", { reps: 5, weightKg: -1 }],
  ])("rejects %s on create and update", async (_label, target) => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db);
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Push Day", orderIndex: 0 }).returning();
    const exercises = [{ exerciseId: exercise.id, orderIndex: 0, targetSets: [target] }];

    const created = await app.inject({ method: "POST", url: "/api/routines", payload: { name: "New", exercises } });
    const updated = await app.inject({ method: "PATCH", url: `/api/routines/${routine!.id}`, payload: { exercises } });

    expect(created.statusCode).toBe(400);
    expect(updated.statusCode).toBe(400);
  });

  it("accepts targets exactly at the limits", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db);

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "Max", exercises: [{ exerciseId: exercise.id, orderIndex: 0, targetSets: [{ reps: 200, weightKg: 500 }] }] },
    });

    expect(res.statusCode).toBe(201);
  });

  it("still returns a stored routine with out-of-range targets, and still renames it", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db);
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Old", orderIndex: 0 }).returning();
    await db
      .insert(routineExercises)
      .values({ routineId: routine!.id, exerciseId: exercise.id, orderIndex: 0, targetSets: JSON.stringify([{ reps: 5000, weightKg: 9000 }]) });

    const renamed = await app.inject({ method: "PATCH", url: `/api/routines/${routine!.id}`, payload: { name: "Renamed" } });
    const res = await app.inject({ method: "GET", url: "/api/routines" });

    expect(renamed.statusCode).toBe(200);
    expect(res.statusCode).toBe(200);
    expect(res.json()[0].routineExercises[0].targetSets).toEqual([{ reps: 5000, weightKg: 9000 }]);
  });
});

describe("atomic routine writes (BUG-023)", () => {
  async function seedRoutine(app: Awaited<ReturnType<typeof createTestApp>>["app"], exerciseId: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "Keep me", exercises: [{ exerciseId, orderIndex: 0 }] },
    });
    return res.json().id as string;
  }

  it("an unknown exercise id returns 400 and keeps the old list", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const exercise = await insertTestExercise(db, { slug: "keep" });
    const routineId = await seedRoutine(app, exercise.id);

    const res = await app.inject({
      method: "PATCH",
      url: `/api/routines/${routineId}`,
      payload: { name: "Renamed", exercises: [{ exerciseId: "does-not-exist", orderIndex: 0 }] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "unknown_exercise" });
    const listed = (await app.inject({ method: "GET", url: "/api/routines" })).json()[0];
    expect(listed.name).toBe("Keep me");
    expect(listed.routineExercises).toHaveLength(1);
    expect(listed.routineExercises[0].exerciseId).toBe(exercise.id);
  });

  it("an unknown exercise id on create returns 400 and creates no routine", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);

    const res = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "Ghost", exercises: [{ exerciseId: "does-not-exist", orderIndex: 0 }] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "unknown_exercise" });
    expect((await app.inject({ method: "GET", url: "/api/routines" })).json()).toEqual([]);
  });

  it("a failure in the middle of a replace keeps the old list", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const kept = await insertTestExercise(db, { slug: "kept" });
    const other = await insertTestExercise(db, { slug: "other" });
    const routineId = await seedRoutine(app, kept.id);
    db.$client.exec(
      `CREATE TRIGGER boom BEFORE INSERT ON routine_exercises WHEN NEW.exercise_id = '${other.id}'
       BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );

    const res = await app.inject({
      method: "PATCH",
      url: `/api/routines/${routineId}`,
      payload: { name: "Renamed", exercises: [{ exerciseId: kept.id, orderIndex: 0 }, { exerciseId: other.id, orderIndex: 1 }] },
    });

    expect(res.statusCode).toBe(500);
    const listed = (await app.inject({ method: "GET", url: "/api/routines" })).json()[0];
    expect(listed.name).toBe("Keep me");
    expect(listed.routineExercises.map((e: { exerciseId: string }) => e.exerciseId)).toEqual([kept.id]);
  });

  it("a user cannot reference another user's custom exercise, but can use their own", async () => {
    const { app, db } = await createTestApp();
    registerRoutineRoutes(app, db);
    const other = await insertTestUser(db);
    const foreign = await insertTestExercise(db, { slug: "foreign", isCustom: true, createdByUserId: other.id });
    const own = await insertTestExercise(db, { slug: "own", isCustom: true, createdByUserId: OWNER_USER_ID });
    const catalog = await insertTestExercise(db, { slug: "catalog" });
    const routineId = await seedRoutine(app, catalog.id);

    const createRes = await app.inject({
      method: "POST",
      url: "/api/routines",
      payload: { name: "X", exercises: [{ exerciseId: foreign.id, orderIndex: 0 }] },
    });
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/routines/${routineId}`,
      payload: { exercises: [{ exerciseId: foreign.id, orderIndex: 0 }] },
    });
    const okRes = await app.inject({
      method: "PATCH",
      url: `/api/routines/${routineId}`,
      payload: { exercises: [{ exerciseId: own.id, orderIndex: 0 }, { exerciseId: own.id, orderIndex: 1 }] },
    });

    expect(createRes.statusCode).toBe(400);
    expect(patchRes.statusCode).toBe(400);
    expect(okRes.statusCode).toBe(200);
  });
});
