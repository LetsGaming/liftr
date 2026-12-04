import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, OWNER_USER_ID, runMigrations, runPoints, runs, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repairImpossibleRunValues } from "~server/services/startupRepair.js";

describe("repairImpossibleRunValues", () => {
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

  async function seedRun(id: string, overrides: Partial<typeof runs.$inferInsert> = {}) {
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
  }

  const findRun = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const backups = () => (existsSync(join(dir, "backups")) ? readdirSync(join(dir, "backups")) : []);

  it("clamps impossible values and leaves other runs alone", async () => {
    await seedRun("huge", { distanceM: 1e300, durationS: Infinity, elevationGainM: null, avgPaceSPerKm: Infinity });
    await seedRun("negative", { source: "manual", distanceM: -5, durationS: -1, elevationGainM: -1e9 });
    await seedRun("fine");
    const fine = await findRun("fine");

    repairImpossibleRunValues(db, dbPath, log);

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
    const loggedRunIds = log.warn.mock.calls.flatMap(([details]) => (details.runId ? [details.runId] : []));
    expect(loggedRunIds.sort()).toEqual(["huge", "negative"]);
  });

  it("keeps the measured duration and climb of a file import", async () => {
    await seedRun("multiday", { source: "gpx", distanceM: 330_000, durationS: 200_000, elevationGainM: 24_000 });
    const before = await findRun("multiday");

    repairImpossibleRunValues(db, dbPath, log);

    expect(await findRun("multiday")).toEqual(before);
    expect(backups()).toEqual([]);
  });

  it.each([
    ["a climb", { elevationGainM: 24_000 }, false],
    ["a heart rate", { elevationGainM: null, avgHr: 130 }, false],
    ["stored points", { elevationGainM: null }, true],
  ])("keeps the duration of a long routed Health Connect run with %s", async (_label, values, withPoint) => {
    await seedRun("routed", { distanceM: 330_000, durationS: 200_000, ...values });
    if (withPoint) await db.insert(runPoints).values({ runId: "routed", idx: 0, t: new Date(0), lat: 52, lon: 13 });
    const before = await findRun("routed");

    repairImpossibleRunValues(db, dbPath, log);

    expect(await findRun("routed")).toEqual(before);
    expect(backups()).toEqual([]);
  });

  it.each(["gpx", "fit", "healthconnect", "manual"] as const)(
    "nulls the non-finite values of a %s run",
    async (source) => {
      await seedRun("broken", { source, avgPaceSPerKm: Infinity, avgHr: Infinity, elevationGainM: -Infinity });

      repairImpossibleRunValues(db, dbPath, log);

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
    await seedRun("track", { source: "gpx" });
    const point = { runId: "track", t: new Date(0), lat: 52, lon: 13 };
    await db.insert(runPoints).values([
      { ...point, idx: 0, ele: Infinity, hr: 140, cadence: 80 },
      { ...point, idx: 1, ele: 34, hr: -Infinity, cadence: Infinity },
    ]);

    repairImpossibleRunValues(db, dbPath, log);
    repairImpossibleRunValues(db, dbPath, log);

    expect(await db.select().from(runPoints).orderBy(runPoints.idx)).toMatchObject([
      { ele: null, hr: 140, cadence: 80 },
      { ele: 34, hr: null, cadence: null },
    ]);
    expect(backups()).toHaveLength(1);
    expect(log.warn.mock.calls.filter(([details]) => details.runId === "track")).toHaveLength(1);
  });

  it("backs up the unrepaired database before it changes a row", async () => {
    await seedRun("huge", { distanceM: 1e300 });

    repairImpossibleRunValues(db, dbPath, log);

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

    repairImpossibleRunValues(db, dbPath, log);

    expect(backups()).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("changes nothing on a second run", async () => {
    await seedRun("huge", { distanceM: 1e300 });
    repairImpossibleRunValues(db, dbPath, log);
    const repaired = await findRun("huge");
    log.warn.mockClear();

    repairImpossibleRunValues(db, dbPath, log);

    expect(await findRun("huge")).toEqual(repaired);
    expect(backups()).toHaveLength(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("changes no row when the backup fails", async () => {
    await seedRun("huge", { distanceM: 1e300 });
    writeFileSync(join(dir, "backups"), "not a directory");

    expect(() => repairImpossibleRunValues(db, dbPath, log)).toThrow();
    expect((await findRun("huge")).distanceM).toBe(1e300);
  });
});
