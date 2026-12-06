import { beforeEach, describe, expect, it } from "vitest";
import { OWNER_USER_ID, bodyweightLogs, runPoints, runs, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import type { FastifyInstance } from "fastify";
import { readZip } from "../helpers/readZip.js";
import { registerExportRoutes } from "~server/routes/export.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestExercise } from "../helpers/testDb.js";

let app: FastifyInstance;
let db: LiftrDb;

beforeEach(async () => {
  ({ app, db } = await createTestApp());
  registerExportRoutes(app, db);
});

describe("GET /api/export.zip", () => {
  it("returns an empty-but-valid zip when there is no data yet", async () => {
    const res = await app.inject({ method: "GET", url: "/api/export.zip" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/zip");
    // ZIP local-file-header magic bytes ("PK\x03\x04"): confirms a real zip was written, not an
    // empty/garbage buffer.
    expect(res.rawPayload.subarray(0, 2).toString("latin1")).toBe("PK");
  });

  it("forbids storing the export, which holds the member's own data", async () => {
    const res = await app.inject({ method: "GET", url: "/api/export.zip" });

    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("names the download with today's date", async () => {
    const today = new Date().toISOString().slice(0, 10);

    const res = await app.inject({ method: "GET", url: "/api/export.zip" });

    expect(res.headers["content-disposition"]).toBe(`attachment; filename="liftr-export-${today}.zip"`);
  });

  it("includes every source CSV with the seeded rows' data", async () => {
    const exercise = await insertTestExercise(db, { slug: "export-test-exercise" });
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, clientId: "export-workout-1", startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0 })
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
      clientId: "export-set-1",
    });
    await db.insert(runs).values({
      userId: OWNER_USER_ID,
      source: "manual",
      name: "Export Test Run",
      startedAt: new Date("2026-09-02T08:00:00Z"),
      distanceM: 5000,
      durationS: 1800,
      clientId: "export-run-1",
    });
    await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: "2026-09-03", weightKg: 82.5 });

    const res = await app.inject({ method: "GET", url: "/api/export.zip" });

    expect(res.statusCode).toBe(200);
    const raw = [...readZip(res.rawPayload)].map(([name, data]) => name + " " + data.toString("utf-8")).join(" ");

    expect(raw).toContain("workouts.csv");
    expect(raw).toContain("sets.csv");
    expect(raw).toContain("runs.csv");
    expect(raw).toContain("bodyweight.csv");

    // workouts.csv exports the row's own id, not the sync `clientId`: assert on the id actually
    // returned from the insert.
    expect(raw).toContain(workout!.id);
    expect(raw).toContain("export-test-exercise");
    expect(raw).toContain("Export Test Run");
    expect(raw).toContain("82.5");
  });
});

describe("export limits", () => {
  it("allows 3 exports a minute for one user, then answers 429", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await app.inject({ method: "GET", url: "/api/export.zip" })).statusCode);

    expect(codes).toEqual([200, 200, 200, 429]);
  });

  it("refuses a second export of the same user while one runs, with a clear error", async () => {
    const exercise = await insertTestExercise(db, { slug: "busy-ex" });
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, clientId: "wbusy", startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0 })
      .returning();
    const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId: exercise.id }).returning();
    for (let i = 0; i < 2000; i += 500) {
      await db.insert(sets).values(
        Array.from({ length: 500 }, (_, j) => ({
          userId: OWNER_USER_ID,
          workoutExerciseId: we!.id,
          setIndex: i + j,
          weightKg: 50,
          reps: 5,
          loggedAt: new Date(1_790_000_000_000 + (i + j) * 1000),
          clientId: `busy-${i + j}`,
        })),
      );
    }

    const [a, b] = await Promise.all([
      app.inject({ method: "GET", url: "/api/export.zip" }),
      app.inject({ method: "GET", url: "/api/export.zip" }),
    ]);

    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const refused = a.statusCode === 409 ? a : b;
    expect(refused.json()).toEqual({ error: "export_in_progress" });
  });

  it("lets the same user export again after the first one finished", async () => {
    const first = await app.inject({ method: "GET", url: "/api/export.zip" });
    const second = await app.inject({ method: "GET", url: "/api/export.zip" });

    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
  });

  it("answers 413 before the first byte when the history needs more files than a plain zip holds", async () => {
    // One seed run with one point, copied 65500 times by two SQL statements. Inserting that many rows
    // through the query builder took longer than the 5 s test limit on a loaded machine.
    const startedAt = new Date("2026-09-01T10:00:00Z");
    await db.insert(runs).values({
      id: "seed", userId: OWNER_USER_ID, source: "gpx", startedAt, distanceM: 1000, durationS: 300, clientId: "seed",
    });
    await db.insert(runPoints).values({ runId: "seed", idx: 0, t: startedAt, lat: 48, lon: 11 });
    const copy = (table: string, replaced: Record<string, string>) => {
      const cols = (db.$client.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
      const select = cols.map((c) => replaced[c] ?? c).join(", ");
      db.$client.exec(
        `INSERT INTO ${table} (${cols.join(", ")}) SELECT ${select} FROM ${table}, ` +
          "(WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 65500) SELECT i FROM n) " +
          "WHERE " + (table === "runs" ? "id" : "run_id") + " = 'seed'",
      );
    };
    copy("runs", { id: "'big-' || i", client_id: "'big-' || i" });
    copy("run_points", { run_id: "'big-' || i" });

    const res = await app.inject({ method: "GET", url: "/api/export.zip" });

    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ error: "export_too_large" });
    const next = await app.inject({ method: "GET", url: "/api/export.zip" });
    expect(next.statusCode).toBe(413);
  });
});
