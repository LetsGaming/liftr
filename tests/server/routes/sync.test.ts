import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { OWNER_USER_ID, routines, workouts, type LiftrDb } from "@liftr/db";
import { registerSyncRoutes } from "~server/routes/sync.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestExercise, insertTestUser } from "../helpers/testDb.js";

/**
 * HTTP-contract coverage only: see tests/server/services/syncService.test.ts for the exhaustive
 * per-item-type behavior (idempotency, plausibility, XP bonuses, ...) this route just wires up.
 */
describe("POST /api/sync", () => {
  let app: Awaited<ReturnType<typeof createTestApp>>["app"];
  let db: LiftrDb;

  beforeEach(async () => {
    const testApp = await createTestApp();
    app = testApp.app;
    db = testApp.db;
    registerSyncRoutes(app, db);
  });

  it("applies a valid batch and returns the service's per-item results", async () => {
    const exercise = await insertTestExercise(db);
    const res = await app.inject({
      method: "POST",
      url: "/api/sync",
      payload: {
        items: [
          {
            clientId: "client-1",
            type: "start_workout",
            payload: {
              id: "workout-1",
              startedAt: "2026-01-01T10:00:00Z",
              exercises: [{ id: "we-1", exerciseId: exercise.id, orderIndex: 0 }],
            },
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({ clientId: "client-1", status: "created", serverId: "workout-1" });
  });

  it("a foreign routine id is rejected and the workout starts without a routine", async () => {
    const other = await insertTestUser(db);
    const [foreign] = await db.insert(routines).values({ userId: other.id, name: "Not mine" }).returning();
    const [own] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Mine" }).returning();
    const start = (clientId: string, id: string, routineId: string) => ({
      clientId,
      type: "start_workout",
      payload: { id, routineId, startedAt: "2026-01-01T10:00:00Z", exercises: [] },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/sync",
      payload: { items: [start("c-foreign", "w-foreign", foreign!.id), start("c-own", "w-own", own!.id)] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results[0]).toMatchObject({ clientId: "c-foreign", status: "created" });
    expect(res.json().results[1]).toMatchObject({ clientId: "c-own", status: "created" });
    expect((await db.query.workouts.findFirst({ where: eq(workouts.id, "w-foreign") }))?.routineId).toBeNull();
    expect((await db.query.workouts.findFirst({ where: eq(workouts.id, "w-own") }))?.routineId).toBe(own!.id);
  });

  it("applies multiple items in one batch, each surfaced in the results array", async () => {
    const exercise = await insertTestExercise(db);
    const res = await app.inject({
      method: "POST",
      url: "/api/sync",
      payload: {
        items: [
          {
            clientId: "client-start",
            type: "start_workout",
            payload: {
              id: "workout-2",
              startedAt: "2026-01-01T10:00:00Z",
              exercises: [{ id: "we-2", exerciseId: exercise.id, orderIndex: 0 }],
            },
          },
          {
            clientId: "client-set",
            type: "log_set",
            payload: {
              workoutExerciseId: "we-2",
              setIndex: 0,
              weightKg: 60,
              reps: 8,
              loggedAt: "2026-01-01T10:05:00Z",
            },
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results).toHaveLength(2);
    expect(body.results.map((r: { clientId: string }) => r.clientId)).toEqual(["client-start", "client-set"]);
  });

  it("rejects an empty items array", async () => {
    const res = await app.inject({ method: "POST", url: "/api/sync", payload: { items: [] } });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects a batch missing the items field entirely", async () => {
    const res = await app.inject({ method: "POST", url: "/api/sync", payload: {} });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("applies the valid items of a batch that holds one invalid item", async () => {
    const exercise = await insertTestExercise(db);
    const res = await app.inject({
      method: "POST",
      url: "/api/sync",
      payload: {
        items: [
          {
            clientId: "client-bad",
            type: "finish_workout",
            payload: { workoutId: "workout-x", endedAt: "not a date" },
          },
          {
            clientId: "client-good",
            type: "start_workout",
            payload: {
              id: "workout-3",
              startedAt: "2026-01-01T10:00:00Z",
              exercises: [{ id: "we-3", exerciseId: exercise.id, orderIndex: 0 }],
            },
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results).toEqual([
      { clientId: "client-bad", status: "error", error: "invalid_item" },
      { clientId: "client-good", status: "created", serverId: "workout-3" },
    ]);
  });

  async function expectInvalidItem(item: Record<string, unknown>) {
    const res = await app.inject({ method: "POST", url: "/api/sync", payload: { items: [item] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().results).toEqual([{ clientId: "client-1", status: "error", error: "invalid_item" }]);
  }

  it("reports an item with an unrecognized type as invalid_item", async () => {
    await expectInvalidItem({ clientId: "client-1", type: "delete_everything", payload: {} });
  });

  it("reports a log_set item with missing payload fields as invalid_item", async () => {
    await expectInvalidItem({ clientId: "client-1", type: "log_set", payload: { workoutExerciseId: "we-1", setIndex: 0, weightKg: 60 } });
  });

  it.each([
    ["no clientId", { type: "log_set", payload: {} }],
    ["an empty clientId", { clientId: "", type: "log_set", payload: {} }],
    ["a non-string clientId", { clientId: 7, type: "log_set", payload: {} }],
    ["no object shape", "log_set"],
  ])("rejects the whole batch when an item has %s", async (_label, item) => {
    const res = await app.inject({ method: "POST", url: "/api/sync", payload: { items: [item] } });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("accepts a batch of exactly 200 items", async () => {
    const exercise = await insertTestExercise(db);
    const items = Array.from({ length: 200 }, (_, i) => ({
      clientId: `client-${i}`,
      type: "start_workout" as const,
      payload: {
        id: `workout-${i}`,
        startedAt: "2026-01-01T10:00:00Z",
        exercises: [{ id: `we-${i}`, exerciseId: exercise.id, orderIndex: 0 }],
      },
    }));

    const res = await app.inject({ method: "POST", url: "/api/sync", payload: { items } });

    expect(res.statusCode).toBe(200);
    expect(res.json().results).toHaveLength(200);
  });

  it("rejects a batch over the 200-item cap", async () => {
    const exercise = await insertTestExercise(db);
    const items = Array.from({ length: 201 }, (_, i) => ({
      clientId: `client-${i}`,
      type: "start_workout" as const,
      payload: {
        id: `workout-${i}`,
        startedAt: "2026-01-01T10:00:00Z",
        exercises: [{ id: `we-${i}`, exerciseId: exercise.id, orderIndex: 0 }],
      },
    }));

    const res = await app.inject({ method: "POST", url: "/api/sync", payload: { items } });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  describe("numeric bounds (DoS guard)", () => {
    const logSet = (payload: Record<string, unknown>) => ({
      clientId: "client-1",
      type: "log_set",
      payload: { workoutExerciseId: "we-1", setIndex: 0, weightKg: 60, reps: 8, loggedAt: "2026-01-01T10:05:00Z", ...payload },
    });

    it("rejects an rpe below 1", async () => {
      await expectInvalidItem(logSet({ rpe: 0 }));
    });

    it("rejects an rpe above 10", async () => {
      await expectInvalidItem(logSet({ rpe: 11 }));
    });

    it("rejects an absurdly large weightKg", async () => {
      await expectInvalidItem(logSet({ weightKg: 1_000_000 }));
    });

    it("rejects a weightKg that overflows to Infinity", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/sync",
        payload:
          '{"items":[{"clientId":"client-1","type":"log_set","payload":{"workoutExerciseId":"we-1","setIndex":0,"weightKg":1e309,"reps":8,"loggedAt":"2026-01-01T10:05:00Z"}}]}',
        headers: { "content-type": "application/json" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().results).toEqual([{ clientId: "client-1", status: "error", error: "invalid_item" }]);
    });

    it("rejects an absurdly large reps count", async () => {
      await expectInvalidItem(logSet({ reps: 1_000_001 }));
    });

    it.each([
      ["paused for two days", 172_800, 86_400],
      ["with a negative pause", -60, 0],
    ])("finishes a queued workout %s", async (_label, queued, expected) => {
      const exercise = await insertTestExercise(db);
      const res = await app.inject({
        method: "POST",
        url: "/api/sync",
        payload: {
          items: [
            {
              clientId: "client-start",
              type: "start_workout",
              payload: {
                id: "workout-paused",
                startedAt: "2026-01-01T10:00:00Z",
                exercises: [{ id: "we-paused", exerciseId: exercise.id, orderIndex: 0 }],
              },
            },
            {
              clientId: "client-finish",
              type: "finish_workout",
              payload: { workoutId: "workout-paused", endedAt: "2026-01-03T11:00:00Z", pausedSeconds: queued },
            },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().results[1]).toMatchObject({ clientId: "client-finish", status: "created" });
      const [stored] = await db.select().from(workouts);
      expect(stored!.pausedSeconds).toBe(expected);
    });
  });
});

describe("POST /api/sync: delete_set", () => {
  it("removes a set through the route and reports a replay as already_synced", async () => {
    const testApp = await createTestApp();
    registerSyncRoutes(testApp.app, testApp.db);
    const exercise = await insertTestExercise(testApp.db);
    const send = (items: unknown[]) => testApp.app.inject({ method: "POST", url: "/api/sync", payload: { items } });
    await send([
      { clientId: "st", type: "start_workout", payload: { id: "w", startedAt: "2026-01-01T10:00:00Z", exercises: [{ id: "we", exerciseId: exercise.id, orderIndex: 0 }] } },
      { clientId: "s1", type: "log_set", payload: { workoutExerciseId: "we", setIndex: 0, weightKg: 60, reps: 5, loggedAt: "2026-01-01T10:05:00Z" } },
    ]);
    const del = { clientId: "d1", type: "delete_set", payload: { workoutId: "w", setClientId: "s1" } };

    expect((await send([del])).json().results[0]).toMatchObject({ clientId: "d1", status: "created" });
    expect((await send([del])).json().results[0]).toMatchObject({ clientId: "d1", status: "already_synced" });
    expect(await testApp.db.query.sets.findMany()).toHaveLength(0);
  });
});

describe("POST /api/sync: an item type the server does not know", () => {
  // A server that predates delete_set sees exactly this: a type outside its schema. The item gets
  // its own error and stays queued on the client, and its siblings in the batch still apply.
  it("rejects only that item", async () => {
    const testApp = await createTestApp();
    registerSyncRoutes(testApp.app, testApp.db);
    const exercise = await insertTestExercise(testApp.db);
    const res = await testApp.app.inject({
      method: "POST",
      url: "/api/sync",
      payload: {
        items: [
          { clientId: "unknown", type: "delete_set_from_the_future", payload: { workoutId: "w", setClientId: "s1" } },
          { clientId: "st", type: "start_workout", payload: { id: "w", startedAt: "2026-01-01T10:00:00Z", exercises: [{ id: "we", exerciseId: exercise.id, orderIndex: 0 }] } },
        ],
      },
    });
    expect(res.json().results).toEqual([
      { clientId: "unknown", status: "error", error: "invalid_item" },
      { clientId: "st", status: "created", serverId: "w" },
    ]);
  });
});
