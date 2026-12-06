import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import multipart from "@fastify/multipart";
import { OWNER_USER_ID, plannedRoutes, runPoints, runs, type LiftrDb } from "@liftr/db";
import { RUN_LIMITS } from "@liftr/shared";
import { MULTIPART_LIMITS } from "~server/app.js";
import { healthConnectRunInput, registerRunRoutes } from "~server/routes/runs.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestUser } from "../helpers/testDb.js";
import { emptyRecordsFit } from "../helpers/fitFile.js";

/** Hand-builds a `multipart/form-data` body: the runs.ts import route parses the file inline
 *  via `req.file()` (no `schema.body`, see the route's own comment), so there's no JSON shortcut
 *  for exercising it; `app.inject` needs a real multipart payload + matching boundary header. */
function buildMultipart(parts: { name: string; value: string | Buffer; filename?: string; contentType?: string }[]) {
  const boundary = "----liftrTestBoundary";
  const chunks = parts.map((p) => {
    const disposition = p.filename
      ? `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"`
      : `Content-Disposition: form-data; name="${p.name}"`;
    const contentType = p.contentType ? `\r\nContent-Type: ${p.contentType}` : "";
    const head = `--${boundary}\r\n${disposition}${contentType}\r\n\r\n`;
    return Buffer.concat([Buffer.from(head), Buffer.from(p.value), Buffer.from("\r\n")]);
  });
  const body = Buffer.concat([...chunks, Buffer.from(`--${boundary}--\r\n`)]);
  return { body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

const validGpx = `<?xml version="1.0"?>
<gpx><trk><trkseg>
<trkpt lat="52.0" lon="13.0"><ele>34</ele><time>2026-01-01T10:00:00Z</time></trkpt>
<trkpt lat="52.001" lon="13.001"><ele>35</ele><time>2026-01-01T10:01:00Z</time></trkpt>
</trkseg></trk></gpx>`;

describe("run routes: the local day", () => {
  it("passes it on from all three upload requests", async () => {
    const { app, db } = await createTestApp();
    await app.register(multipart, { limits: MULTIPART_LIMITS });
    registerRunRoutes(app, db);

    const run = { distanceM: 3000, durationS: 900 };
    const manual = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { ...run, startedAt: "2026-01-02T02:00:00Z", localDate: "2026-01-01" },
    });
    const watch = await app.inject({
      method: "POST",
      url: "/api/runs/healthconnect",
      payload: { ...run, platformId: "hc-day", workoutType: "RUNNING", startedAt: "2026-01-05T02:00:00Z", localDate: "2026-01-04" },
    });
    // the file starts at 10:00 UTC on 2026-01-01, which is already 2026-01-02 at UTC+14
    const { body, headers } = buildMultipart([
      { name: "timeZone", value: "Pacific/Kiritimati" },
      { name: "file", value: validGpx, filename: "run.gpx", contentType: "application/gpx+xml" },
    ]);
    const file = await app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });

    expect([manual.statusCode, watch.statusCode, file.statusCode]).toEqual([201, 200, 201]);
    expect((await db.query.streaks.findMany()).map((s) => s.date).sort()).toEqual(["2026-01-01", "2026-01-02", "2026-01-04"]);
  });
});

describe("run routes: importing the same file again", () => {
  async function setup() {
    const { app, db } = await createTestApp();
    await app.register(multipart, { limits: MULTIPART_LIMITS });
    registerRunRoutes(app, db);
    const send = (extra: { name: string; value: string }[] = []) => {
      const { body, headers } = buildMultipart([
        ...extra,
        { name: "file", value: validGpx, filename: "run.gpx", contentType: "application/gpx+xml" },
      ]);
      return app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });
    };
    return { db, send };
  }

  it("answers 201 once, then 200 with the same run marked as already imported", async () => {
    const { db, send } = await setup();
    const first = await send();
    const second = await send();
    expect(first.statusCode).toBe(201);
    expect(first.json().alreadyImported).toBe(false);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ id: first.json().id, alreadyImported: true });
    expect(await db.select().from(runs)).toHaveLength(1);
  });

  it("answers 400 for a hash that is not the file's", async () => {
    const { db, send } = await setup();
    const res = await send([{ name: "fileHash", value: "b".repeat(64) }]);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("file_hash_mismatch");
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("answers 400 for a hash that is not 64 hex characters", async () => {
    const { send } = await setup();
    const res = await send([{ name: "fileHash", value: "nope" }]);
    expect(res.statusCode).toBe(400);
  });
});

async function seedRun(db: LiftrDb, overrides: Partial<typeof runs.$inferInsert> = {}) {
  const [row] = await db
    .insert(runs)
    .values({
      userId: OWNER_USER_ID,
      source: "manual",
      name: "Evening run",
      startedAt: new Date("2026-01-01T10:00:00Z"),
      distanceM: 5000,
      durationS: 1800,
      avgPaceSPerKm: 360,
      clientId: `client-${Math.random().toString(36).slice(2, 8)}`,
      ...overrides,
    })
    .returning();
  return row!;
}

describe("run routes", () => {
  let app: Awaited<ReturnType<typeof createTestApp>>["app"];
  let db: LiftrDb;

  beforeEach(async () => {
    const testApp = await createTestApp();
    app = testApp.app;
    db = testApp.db;
    await app.register(multipart, { limits: MULTIPART_LIMITS });
    registerRunRoutes(app, db);
  });

  describe("GET /api/runs", () => {
    it("returns an empty array when nothing has been logged", async () => {
      const res = await app.inject({ method: "GET", url: "/api/runs" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    });

    it("lists recently logged runs", async () => {
      await seedRun(db);
      const res = await app.inject({ method: "GET", url: "/api/runs" });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({ source: "manual", name: "Evening run", distanceM: 5000 });
    });

    async function seedMany(count: number, userId = OWNER_USER_ID) {
      const base = Date.parse("2026-01-01T00:00:00Z");
      for (let i = 0; i < count; i++) {
        await seedRun(db, { userId, startedAt: new Date(base + i * 60_000), name: `run-${i}` });
      }
    }
    const page = async (query: string) => {
      const res = await app.inject({ method: "GET", url: `/api/runs${query}` });
      return { res, body: res.json() as { items: { id: string; name: string }[]; nextCursor: string | null } };
    };

    it("keeps the plain array of the newest 50 when no paging parameter is sent", async () => {
      await seedMany(51);
      const res = await app.inject({ method: "GET", url: "/api/runs" });
      expect(Array.isArray(res.json())).toBe(true);
      expect(res.json()).toHaveLength(50);
      expect(res.json()[0].name).toBe("run-50");
    });

    it("pages with a limit and returns no cursor on the last page (exactly 50 runs)", async () => {
      await seedMany(50);
      const { body } = await page("?limit=50");
      expect(body.items).toHaveLength(50);
      expect(body.nextCursor).toBeNull();
    });

    it("returns a cursor at 51 runs and the next page holds the older run", async () => {
      await seedMany(51);
      const first = (await page("?limit=50")).body;
      expect(first.items).toHaveLength(50);
      expect(first.nextCursor).toEqual(expect.any(String));
      const second = (await page(`?limit=50&cursor=${first.nextCursor}`)).body;
      expect(second.items.map((r) => r.name)).toEqual(["run-0"]);
      expect(second.nextCursor).toBeNull();
    });

    it("pages from the start when only a cursor is sent, with the default size of 50", async () => {
      await seedMany(60);
      const first = (await page("?limit=5")).body;
      const { body } = await page(`?cursor=${first.nextCursor}`);
      expect(body.items).toHaveLength(50);
    });

    it("orders runs with an equal startedAt by id and loses none across a page edge", async () => {
      const same = new Date("2026-02-01T08:00:00Z");
      for (let i = 0; i < 5; i++) await seedRun(db, { startedAt: same, name: `same-${i}` });
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const { body } = await page(`?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
        seen.push(...body.items.map((r) => r.id));
        cursor = body.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
      expect(seen).toEqual([...seen].sort().reverse());
    });

    it("never shows another user's runs", async () => {
      const other = await insertTestUser(db);
      await seedMany(3);
      await seedMany(4, other.id);
      const { body } = await page("?limit=100");
      expect(body.items).toHaveLength(3);
    });

    it.each(["limit=0", "limit=101", "limit=abc", "cursor=not-a-cursor", "cursor=bm9wZQ"])("answers 400 for %s", async (query) => {
      const res = await app.inject({ method: "GET", url: `/api/runs?${query}` });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("GET /api/runs/:id", () => {
    it("returns 404 for an unknown run", async () => {
      const res = await app.inject({ method: "GET", url: "/api/runs/does-not-exist" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not_found" });
    });

    it("returns the run with its full point array", async () => {
      const run = await seedRun(db);
      await db.insert(runPoints).values([
        { runId: run.id, idx: 0, t: new Date("2026-01-01T10:00:00Z"), lat: 52.0, lon: 13.0 },
        { runId: run.id, idx: 1, t: new Date("2026-01-01T10:01:00Z"), lat: 52.001, lon: 13.001 },
      ]);

      const res = await app.inject({ method: "GET", url: `/api/runs/${run.id}` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.id).toBe(run.id);
      expect(body.points).toHaveLength(2);
      expect(body.points[0]).toMatchObject({ idx: 0, lat: 52.0, lon: 13.0 });
    });
  });

  describe("DELETE /api/runs/:id", () => {
    it("returns 404 for an unknown run", async () => {
      const res = await app.inject({ method: "DELETE", url: "/api/runs/does-not-exist" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "not_found" });
    });

    it("deletes an existing run", async () => {
      const run = await seedRun(db);
      const res = await app.inject({ method: "DELETE", url: `/api/runs/${run.id}` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });

      const getRes = await app.inject({ method: "GET", url: `/api/runs/${run.id}` });
      expect(getRes.statusCode).toBe(404);
    });
  });

  describe("POST /api/runs (manual)", () => {
    it("logs a manual run", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { name: "Morning jog", startedAt: "2026-01-02T07:00:00Z", distanceM: 3000, durationS: 900 },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body).toMatchObject({ source: "manual", name: "Morning jog", distanceM: 3000, durationS: 900 });
    });

    it("rejects a body missing required fields", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { name: "Missing distance", startedAt: "2026-01-02T07:00:00Z", durationS: 900 },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });

    it("rejects a non-positive distance", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { startedAt: "2026-01-02T07:00:00Z", distanceM: -5, durationS: 900 },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });

    // DoS guard: 1e309 overflows to Infinity when JS parses the JSON number literal, which
    // satisfies `.positive()` (Infinity > 0) but must still be rejected as non-finite. Sent as a
    // raw JSON string since `JSON.stringify(Infinity)` itself produces `null`, not a usable payload.
    it("rejects a distance below 1 m", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { startedAt: "2026-01-03T08:00:00Z", distanceM: 5e-324, durationS: 600 },
      });

      expect(res.statusCode).toBe(400);
    });

    it("rejects a distance that overflows to Infinity", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: '{"startedAt":"2026-01-02T07:00:00Z","distanceM":1e309,"durationS":900}',
        headers: { "content-type": "application/json" },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });

    it("rejects a distance beyond the sane max (500km)", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { startedAt: "2026-01-02T07:00:00Z", distanceM: 600_000, durationS: 900 },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });

    it("rejects a duration beyond the sane max (24h)", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { startedAt: "2026-01-02T07:00:00Z", distanceM: 3000, durationS: 200_000 },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });

    it("rejects an out-of-range elevationGainM", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: {
          startedAt: "2026-01-02T07:00:00Z",
          distanceM: 3000,
          durationS: 900,
          elevationGainM: 50_000,
        },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });
  });

  describe("POST /api/runs/healthconnect", () => {
    it("accepts a long route over the 1 MiB default body limit", async () => {
      const { app, db } = await createTestApp();
      registerRunRoutes(app, db);
      const points = Array.from({ length: 20_000 }, (_, i) => ({
        t: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
        lat: 52 + i * 0.00003,
        lon: 13,
        ele: 34,
        hr: 140,
      }));
      const payload = { platformId: "long", workoutType: "RUNNING", points };
      expect(JSON.stringify(payload).length).toBeGreaterThan(1_048_576);

      const res = await app.inject({ method: "POST", url: "/api/runs/healthconnect", payload });

      expect(res.statusCode).toBe(200);
    });

    it("rejects a body over 10 MiB", async () => {
      const { app, db } = await createTestApp();
      registerRunRoutes(app, db);

      const res = await app.inject({
        method: "POST",
        url: "/api/runs/healthconnect",
        payload: { platformId: "huge", workoutType: "RUNNING", name: "x".repeat(10 * 1024 * 1024) },
      });

      expect(res.statusCode).toBe(413);
    });

    it("keeps the 1 MiB limit on the manual run route", async () => {
      const { app, db } = await createTestApp();
      registerRunRoutes(app, db);

      const res = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { name: "x".repeat(1_048_576), startedAt: "2026-01-01T10:00:00Z", distanceM: 1000, durationS: 600 },
      });

      expect(res.statusCode).toBe(413);
    });

    it("imports a Health Connect workout", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs/healthconnect",
        payload: {
          platformId: "hc-123",
          name: "HC run",
          workoutType: "RUNNING",
          points: [
            { t: "2026-01-03T08:00:00Z", lat: 52.0, lon: 13.0 },
            { t: "2026-01-03T08:01:00Z", lat: 52.001, lon: 13.001 },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ source: "healthconnect", activityType: "run", name: "HC run" });
    });

    it("classifies a WALKING workout as activityType 'walk'", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs/healthconnect",
        payload: {
          platformId: "hc-walk",
          name: "HC walk",
          workoutType: "WALKING",
          points: [
            { t: "2026-01-03T08:00:00Z", lat: 52.0, lon: 13.0 },
            { t: "2026-01-03T08:01:00Z", lat: 52.001, lon: 13.001 },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ activityType: "walk" });
    });

    it("is idempotent on platformId", async () => {
      const payload = {
        platformId: "hc-idempotent",
        workoutType: "RUNNING",
        points: [
          { t: "2026-01-03T08:00:00Z", lat: 52.0, lon: 13.0 },
          { t: "2026-01-03T08:01:00Z", lat: 52.001, lon: 13.001 },
        ],
      };
      const first = await app.inject({ method: "POST", url: "/api/runs/healthconnect", payload });
      const second = await app.inject({ method: "POST", url: "/api/runs/healthconnect", payload });

      expect(first.json().id).toBe(second.json().id);
    });

    const routeless = { platformId: "hc-big", workoutType: "RUNNING", startedAt: "2026-01-03T08:00:00Z" };
    const point = { t: "2026-01-03T08:00:00Z", lat: 52.0, lon: 13.0 };

    it.each([
      ["distanceM above 1_000_000", { ...routeless, distanceM: 1_000_001, durationS: 600 }],
      ["a huge finite distanceM", { ...routeless, distanceM: 1e300, durationS: 600 }],
      ["a distanceM below 1", { ...routeless, distanceM: 5e-324, durationS: 600 }],
      ["durationS above 86_400", { ...routeless, distanceM: 5000, durationS: 86_401 }],
      ["a latitude above 90", { ...routeless, points: [{ ...point, lat: 91 }] }],
      ["a longitude below -180", { ...routeless, points: [{ ...point, lon: -181 }] }],
      ["an elevation above 10_000", { ...routeless, points: [{ ...point, ele: 10_001 }] }],
      ["a heart rate above 300", { ...routeless, points: [{ ...point, hr: 301 }] }],
    ])("rejects %s", async (_label, payload) => {
      const res = await app.inject({ method: "POST", url: "/api/runs/healthconnect", payload });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
      expect(await db.select().from(runs)).toEqual([]);
    });

    // Checked on the schema: a payload this long exceeds the body limit before validation.
    it("rejects more than 100_000 points", () => {
      const points = Array.from({ length: 100_000 }, () => point);

      expect(healthConnectRunInput.safeParse({ ...routeless, points }).success).toBe(true);
      expect(healthConnectRunInput.safeParse({ ...routeless, points: [...points, point] }).success).toBe(false);
    });

    it("rejects a body missing platformId", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs/healthconnect",
        payload: { workoutType: "RUNNING", points: [{ t: "2026-01-03T08:00:00Z", lat: 52.0, lon: 13.0 }] },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });

    it("rejects a body missing workoutType", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs/healthconnect",
        payload: { platformId: "hc-no-type", points: [{ t: "2026-01-03T08:00:00Z", lat: 52.0, lon: 13.0 }] },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_request" });
    });

    it("rejects an empty points array with neither distanceM nor durationS (nothing to import)", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs/healthconnect",
        payload: { platformId: "hc-empty", workoutType: "RUNNING", points: [] },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "parse_failed" });
    });

    it("imports a route-less workout from distanceM/durationS when points is empty", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runs/healthconnect",
        payload: {
          platformId: "hc-routeless",
          workoutType: "WALKING",
          startedAt: "2026-01-05T07:00:00Z",
          distanceM: 4200,
          durationS: 3000,
          points: [],
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ activityType: "walk", distanceM: 4200, durationS: 3000 });
    });
  });

  describe("POST /api/runs rate limiting", () => {
    it("returns 429 after exceeding the 20/min limit", async () => {
      let lastStatus = 0;
      for (let i = 0; i < 21; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/runs",
          payload: { startedAt: "2026-01-02T07:00:00Z", distanceM: 3000, durationS: 900 },
        });
        lastStatus = res.statusCode;
      }
      expect(lastStatus).toBe(429);
    });
  });

  describe("POST /api/runs/healthconnect rate limiting", () => {
    it("returns 429 after exceeding the 20/min limit", async () => {
      let lastStatus = 0;
      for (let i = 0; i < 21; i++) {
        const res = await app.inject({
          method: "POST",
          url: "/api/runs/healthconnect",
          payload: {
            platformId: `hc-ratelimit-${i}`,
            points: [{ t: "2026-01-03T08:00:00Z", lat: 52.0, lon: 13.0 }],
          },
        });
        lastStatus = res.statusCode;
      }
      expect(lastStatus).toBe(429);
    });
  });

  describe("POST /api/runs/import", () => {
    it("imports a valid GPX file", async () => {
      const { body, headers } = buildMultipart([
        { name: "file", value: validGpx, filename: "morning.gpx", contentType: "application/gpx+xml" },
      ]);
      const res = await app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ source: "gpx", name: "morning" });
    });

    it("rejects an unsupported file extension", async () => {
      const { body, headers } = buildMultipart([
        { name: "file", value: "not a run file", filename: "notes.txt", contentType: "text/plain" },
      ]);
      const res = await app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "unsupported_format" });
    });

    it("rejects a GPX file it can't parse", async () => {
      const { body, headers } = buildMultipart([
        { name: "file", value: "<not-gpx-at-all/>", filename: "broken.gpx", contentType: "application/gpx+xml" },
      ]);
      const res = await app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "parse_failed" });
    });

    it("rejects a file over the point cap with 400", async () => {
      const point = '<trkpt lat="1" lon="1"><time>1</time></trkpt>';
      const gpx = `<gpx><trk><trkseg>${point.repeat(RUN_LIMITS.pointsMax + 1)}</trkseg></trk></gpx>`;
      const { body, headers } = buildMultipart([{ name: "file", value: gpx, filename: "huge.gpx" }]);
      const res = await app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "parse_failed", detail: "more than 100000 track points" });
    });

    it("rejects a file that exceeds the parser limits with 400 and serves other requests meanwhile", async () => {
      const { body, headers } = buildMultipart([{ name: "file", value: emptyRecordsFit(9_000_000), filename: "bomb.fit" }]);
      let finished = false;
      const upload = app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers }).then((res) => {
        finished = true;
        return res;
      });

      const other = await app.inject({ method: "GET", url: "/api/runs" });
      expect(other.statusCode).toBe(200);
      expect(finished).toBe(false);
      const res = await upload;
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "parse_failed", detail: "file_too_complex" });
    }, 60_000);

    it("returns 413 for a file cut off exactly where a chunk ends", async () => {
      const limit = 4096;
      const { app, db } = await createTestApp();
      await app.register(multipart, { limits: { ...MULTIPART_LIMITS, fileSize: limit } });
      registerRunRoutes(app, db);
      const point = '<trkpt lat="52.0" lon="13.0"><time>2026-01-01T10:00:00Z</time></trkpt>';
      const content = `<gpx><trk><trkseg>${point}`.padEnd(limit, " ");
      const boundary = "----liftrSplitBoundary";
      await app.listen({ port: 0, host: "127.0.0.1" });
      const { port } = app.server.address() as AddressInfo;

      const res = await new Promise<{ status?: number; body: unknown }>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/api/runs/import",
            headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
          },
          (response) => {
            let text = "";
            response.on("data", (chunk) => (text += chunk));
            response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
          },
        );
        req.on("error", reject);
        req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.gpx"\r\n\r\n${content}`);
        // The pause lets the server take exactly `limit` file bytes before more arrive.
        setTimeout(() => req.end(`${point}</trkseg></trk></gpx>\r\n--${boundary}--\r\n`), 500);
      });
      await app.close();

      expect(res).toEqual({ status: 413, body: { error: "payload_too_large" } });
    }, 30_000);

    it("returns 400 no_file when the multipart body carries no file part", async () => {
      const { body, headers } = buildMultipart([{ name: "note", value: "no file here" }]);
      const res = await app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "no_file" });
    });
  });
});

describe("POST /api/runs: planned route handoff", () => {
  it("defaults elevationGainM from the route and stores plannedRouteId", async () => {
    const { app, db } = await createTestApp();
    registerRunRoutes(app, db);
    const [route] = await db
      .insert(plannedRoutes)
      .values({
        userId: OWNER_USER_ID,
        name: "Tempelhof-Runde",
        waypoints: "[]",
        distanceM: 6400,
        elevationGainM: 34,
        geometrySource: "ors",
        computedAt: new Date(),
      })
      .returning();

    const res = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { startedAt: new Date().toISOString(), distanceM: 6500, durationS: 1800, plannedRouteId: route!.id },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.plannedRouteId).toBe(route!.id);
    expect(body.elevationGainM).toBe(34);
  });

  it("rejects a plannedRouteId belonging to another user with 404", async () => {
    const { app, db } = await createTestApp();
    registerRunRoutes(app, db);
    const otherUser = await insertTestUser(db);
    const [route] = await db
      .insert(plannedRoutes)
      .values({
        userId: otherUser.id,
        name: "Not mine",
        waypoints: "[]",
        distanceM: 100,
        geometrySource: "straight",
        computedAt: new Date(),
      })
      .returning();

    const res = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { startedAt: new Date().toISOString(), distanceM: 100, durationS: 60, plannedRouteId: route!.id },
    });

    expect(res.statusCode).toBe(404);
  });

  it("keeps plannedRouteId null for a run logged without one: GET /api/runs still serializes the field", async () => {
    const { app, db } = await createTestApp();
    registerRunRoutes(app, db);

    await app.inject({ method: "POST", url: "/api/runs", payload: { startedAt: new Date().toISOString(), distanceM: 5000, durationS: 1500 } });
    const list = await app.inject({ method: "GET", url: "/api/runs" });

    expect(list.json()[0].plannedRouteId).toBeNull();
  });
});

describe("POST /api/runs/import from the live recorder", () => {
  let app: Awaited<ReturnType<typeof createTestApp>>["app"];
  let db: LiftrDb;

  beforeEach(async () => {
    const testApp = await createTestApp();
    app = testApp.app;
    db = testApp.db;
    await app.register(multipart, { limits: MULTIPART_LIMITS });
    registerRunRoutes(app, db);
  });

  async function seedRoute(userId: string) {
    const [row] = await db
      .insert(plannedRoutes)
      .values({ userId, name: "Loop", waypoints: "[]", distanceM: 1000, geometrySource: "straight", computedAt: new Date() })
      .returning();
    return row!;
  }

  function upload(fields: Record<string, string>) {
    const { body, headers } = buildMultipart([
      ...Object.entries(fields).map(([name, value]) => ({ name, value })),
      { name: "file", value: validGpx, filename: "live-run.gpx" },
    ]);
    return app.inject({ method: "POST", url: "/api/runs/import", payload: body, headers });
  }

  it("the same clientId imports once", async () => {
    const first = await upload({ clientId: "0f6c2a1e-aaaa-bbbb-cccc-000000000001", name: "" });
    const second = await upload({ clientId: "0f6c2a1e-aaaa-bbbb-cccc-000000000001", name: "" });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json().id).toBe(first.json().id);
    expect(db.select().from(runs).all()).toHaveLength(1);
    expect(db.select().from(runPoints).all()).toHaveLength(2);
  });

  it("two uploads at the same moment import once", async () => {
    const [first, second] = await Promise.all([upload({ clientId: "same-moment-1" }), upload({ clientId: "same-moment-1" })]);

    expect(second.json().id).toBe(first.json().id);
    expect(db.select().from(runs).all()).toHaveLength(1);
  });

  it("stores the sent name and planned route", async () => {
    const route = await seedRoute(OWNER_USER_ID);

    const res = await upload({ clientId: "with-route-1", name: "Loop", plannedRouteId: route.id });

    expect(res.json()).toMatchObject({ name: "Loop", plannedRouteId: route.id });
  });

  it("stores no name for a free run", async () => {
    const res = await upload({ clientId: "free-run-1", name: "" });

    expect(res.json().name).toBeNull();
  });

  it("stores the run without a link to another user's route", async () => {
    const other = await insertTestUser(db);
    const route = await seedRoute(other.id);

    const res = await upload({ clientId: "foreign-route-1", name: "Loop", plannedRouteId: route.id });

    expect(res.statusCode).toBe(201);
    expect(res.json().plannedRouteId).toBeNull();
  });

  it("rejects a malformed clientId", async () => {
    const res = await upload({ clientId: "not valid!" });

    expect(res.statusCode).toBe(400);
    expect(db.select().from(runs).all()).toHaveLength(0);
  });
});
