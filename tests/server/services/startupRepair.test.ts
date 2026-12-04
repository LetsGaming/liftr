import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, OWNER_USER_ID, runMigrations, runPoints, runPrs, runs, streaks, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repairStoredRuns } from "~server/services/startupRepair.js";

describe("repairStoredRuns", () => {
  let dir: string;
  let dbPath: string;
  let db: LiftrDb;
  const log = { warn: vi.fn() };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "liftr-repair-"));
    dbPath = join(dir, "liftr.db");
    db = createDb(dbPath);
    runMigrations(db);
    log.warn.mockClear();
  });

  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A tracked run gets one point, so that it does not count as a run that lost its track. */
  async function seedRun(id: string, overrides: Partial<typeof runs.$inferInsert> = {}, { track = true } = {}) {
    await db.insert(runs).values({
      id,
      userId: OWNER_USER_ID,
      source: "healthconnect",
      startedAt: new Date("2026-01-01T10:00:00Z"),
      distanceM: 5000,
      durationS: 1800,
      avgPaceSPerKm: 360,
      elevationGainM: 50,
      clientId: id,
      ...overrides,
    });
    if (track && overrides.source !== "manual") await db.insert(runPoints).values({ ...point, runId: id });
  }

  const point = { idx: 0, t: new Date(0), lat: 52, lon: 13 };
  const runIds = async () => (await db.select().from(runs)).map((run) => run.id).sort();
  const loggedRunIds = () => log.warn.mock.calls.flatMap(([details]) => (details.runId ? [details.runId] : [])).sort();

  const findRun = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const backups = () => (existsSync(join(dir, "backups")) ? readdirSync(join(dir, "backups")) : []);

  it("clamps impossible values and leaves other runs alone", async () => {
    const huge = { distanceM: 1e300, durationS: Infinity, elevationGainM: null, avgPaceSPerKm: Infinity };
    await seedRun("huge", huge, { track: false });
    await seedRun("negative", { source: "manual", distanceM: -5, durationS: -1, elevationGainM: -1e9 });
    await seedRun("fine");
    const fine = await findRun("fine");

    repairStoredRuns(db, dbPath, log);

    expect(await findRun("huge")).toMatchObject({
      distanceM: 1_000_000,
      durationS: 86_400,
      elevationGainM: null,
      avgPaceSPerKm: 86.4,
    });
    expect(await findRun("negative")).toMatchObject({
      distanceM: 0,
      durationS: 0,
      elevationGainM: -2000,
      avgPaceSPerKm: null,
    });
    expect(await findRun("fine")).toEqual(fine);
    expect(loggedRunIds()).toEqual(["huge", "negative"]);
  });

  it("keeps the measured duration and climb of a file import", async () => {
    await seedRun("multiday", { source: "gpx", distanceM: 330_000, durationS: 200_000, elevationGainM: 24_000 });
    const before = await findRun("multiday");

    repairStoredRuns(db, dbPath, log);

    expect(await findRun("multiday")).toEqual(before);
    expect(backups()).toEqual([]);
  });

  it("keeps the duration of a long routed Health Connect run", async () => {
    await seedRun("routed", { distanceM: 330_000, durationS: 200_000, elevationGainM: null });
    const before = await findRun("routed");

    repairStoredRuns(db, dbPath, log);

    expect(await findRun("routed")).toEqual(before);
    expect(backups()).toEqual([]);
  });

  it.each(["gpx", "fit", "healthconnect", "manual"] as const)(
    "nulls the non-finite values of a %s run",
    async (source) => {
      await seedRun("broken", { source, avgPaceSPerKm: Infinity, avgHr: Infinity, elevationGainM: -Infinity });

      repairStoredRuns(db, dbPath, log);

      expect(await findRun("broken")).toMatchObject({
        distanceM: 5000,
        durationS: 1800,
        avgPaceSPerKm: null,
        avgHr: null,
        elevationGainM: null,
      });
      expect(backups()).toHaveLength(1);
    },
  );

  it("nulls non-finite point values, once", async () => {
    await seedRun("track", { source: "gpx" }, { track: false });
    await db.insert(runPoints).values([
      { ...point, runId: "track", idx: 0, ele: Infinity, hr: 140, cadence: 80 },
      { ...point, runId: "track", idx: 1, ele: 34, hr: -Infinity, cadence: Infinity },
    ]);

    repairStoredRuns(db, dbPath, log);
    repairStoredRuns(db, dbPath, log);

    expect(await db.select().from(runPoints).orderBy(runPoints.idx)).toMatchObject([
      { ele: null, hr: 140, cadence: 80 },
      { ele: 34, hr: null, cadence: null },
    ]);
    expect(backups()).toHaveLength(1);
    expect(log.warn.mock.calls.filter(([details]) => details.runId === "track")).toHaveLength(1);
  });

  it("backs up the unrepaired database before it changes a row", async () => {
    await seedRun("huge", { distanceM: 1e300 });

    repairStoredRuns(db, dbPath, log);

    const [name, ...rest] = backups();
    expect(rest).toEqual([]);
    const copy = createDb(join(dir, "backups", name!));
    try {
      expect((await copy.select().from(runs))[0]!.distanceM).toBe(1e300);
    } finally {
      copy.$client.close();
    }
  });

  it("takes no backup when there is nothing to repair", async () => {
    await seedRun("fine");

    repairStoredRuns(db, dbPath, log);

    expect(backups()).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("changes nothing on a second run", async () => {
    await seedRun("huge", { distanceM: 1e300 });
    repairStoredRuns(db, dbPath, log);
    const repaired = await findRun("huge");
    log.warn.mockClear();

    repairStoredRuns(db, dbPath, log);

    expect(await findRun("huge")).toEqual(repaired);
    expect(backups()).toHaveLength(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  describe("runs that lost their track", () => {
    const lost = { track: false };

    it.each([
      ["a GPX import", { source: "gpx" as const, elevationGainM: null }],
      ["a FIT import", { source: "fit" as const, elevationGainM: null }],
      ["a watch run with a climb", { elevationGainM: 0 }],
      ["a watch run with a heart rate", { elevationGainM: null, avgHr: 130 }],
      ["a watch run with a non-finite heart rate", { elevationGainM: null, avgHr: Infinity }],
    ])("deletes %s without points", async (_label, values) => {
      await seedRun("lost", values, lost);

      repairStoredRuns(db, dbPath, log);

      expect(await runIds()).toEqual([]);
      expect(loggedRunIds()).toEqual(["lost"]);
    });

    it("keeps manual runs, watch runs without a route and runs with points", async () => {
      await seedRun("manual", { source: "manual" }, lost);
      await seedRun("manual-hr", { source: "manual", avgHr: 130 }, lost);
      await seedRun("routeless", { elevationGainM: null, avgHr: null }, lost);
      // A route without altitude and heart rate looks the same as a run without a route.
      await seedRun("indistinct", { elevationGainM: null, avgHr: null, plausibilityMultiplier: null }, lost);
      await seedRun("gpx", { source: "gpx" });
      await seedRun("watch", { avgHr: 130 });

      repairStoredRuns(db, dbPath, log);

      expect(await runIds()).toEqual(["gpx", "indistinct", "manual", "manual-hr", "routeless", "watch"]);
      expect(backups()).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    // The multiplier is written after the points, so such a run had them once.
    it.each([
      ["a GPX import", { source: "gpx" as const }],
      ["a watch run", { avgHr: 130 }],
    ])("keeps %s without points that has a plausibility multiplier", async (_label, values) => {
      await seedRun("checked", { ...values, plausibilityMultiplier: 1 }, lost);
      const before = await findRun("checked");

      repairStoredRuns(db, dbPath, log);

      expect(await findRun("checked")).toEqual(before);
      expect(backups()).toEqual([]);
    });

    it("does not clamp the measured values of a kept run with a plausibility multiplier", async () => {
      const values = { distanceM: 330_000, durationS: 200_000, elevationGainM: 24_000, plausibilityMultiplier: 0.5 };
      await seedRun("checked", values, lost);
      const before = await findRun("checked");

      repairStoredRuns(db, dbPath, log);

      expect(await findRun("checked")).toEqual(before);
      expect(backups()).toEqual([]);
    });

    it("removes the records of a deleted run and keeps the streak days", async () => {
      await seedRun("lost", { source: "gpx" }, lost);
      await seedRun("kept", { source: "gpx" });
      const pr = { userId: OWNER_USER_ID, category: "5k" as const, kind: "speed" as const, value: 3, achievedAt: new Date(0) };
      await db.insert(runPrs).values([
        { ...pr, runId: "lost" },
        { ...pr, runId: "kept" },
      ]);
      await db.insert(streaks).values({ userId: OWNER_USER_ID, date: "2026-01-01", kind: "run" });

      repairStoredRuns(db, dbPath, log);

      expect((await db.select().from(runPrs)).map((row) => row.runId)).toEqual(["kept"]);
      expect(await db.select().from(streaks)).toHaveLength(1);
    });

    it("saves the deleted run in the backup and logs one line per run", async () => {
      await seedRun("first", { source: "gpx" }, lost);
      await seedRun("second", { source: "fit", distanceM: 1e300 }, lost);

      repairStoredRuns(db, dbPath, log);

      expect(loggedRunIds()).toEqual(["first", "second"]);
      const [name, ...rest] = backups();
      expect(rest).toEqual([]);
      const copy = createDb(join(dir, "backups", name!));
      try {
        expect((await copy.select().from(runs)).map((run) => run.id).sort()).toEqual(["first", "second"]);
      } finally {
        copy.$client.close();
      }
    });

    it("the repair run twice changes nothing the second time", async () => {
      await seedRun("lost", { source: "gpx" }, lost);
      await seedRun("kept", { source: "gpx" });
      repairStoredRuns(db, dbPath, log);
      const after = await db.select().from(runs);
      log.warn.mockClear();

      repairStoredRuns(db, dbPath, log);

      expect(await db.select().from(runs)).toEqual(after);
      expect(await runIds()).toEqual(["kept"]);
      expect(backups()).toHaveLength(1);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it("deletes no run when the backup fails", async () => {
      await seedRun("lost", { source: "gpx" }, lost);
      writeFileSync(join(dir, "backups"), "not a directory");

      expect(() => repairStoredRuns(db, dbPath, log)).toThrow();
      expect(await runIds()).toEqual(["lost"]);
    });
  });

  it("changes no row when the backup fails", async () => {
    await seedRun("huge", { distanceM: 1e300 });
    writeFileSync(join(dir, "backups"), "not a directory");

    expect(() => repairStoredRuns(db, dbPath, log)).toThrow();
    expect((await findRun("huge")).distanceM).toBe(1e300);
  });
});
