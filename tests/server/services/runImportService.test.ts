import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { OWNER_USER_ID, runPoints, runs, runStandards, streaks, type LiftrDb } from "@liftr/db";
import {
  FileHashMismatchError,
  importHealthConnectRun,
  importRunFile,
  logManualRun,
  RunParseError,
  UnsupportedFileFormatError,
  type HealthConnectPoint,
} from "~server/services/runImportService.js";
import { getXpSummary } from "~server/services/xpService.js";
import { findRunRankByBucket } from "~server/repositories/runRankRepository.js";
import { createTestDb, insertTestUser } from "../helpers/testDb.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

/**
 * Minimal valid GPX 1.1 fixture: 3 trackpoints, 5 seconds apart, each ~13m from the last (well
 * under the 8 m/s plausible-speed ceiling in @liftr/shared's summarizeRun, and well under the
 * 10s pause-gap threshold), each with an ele/hr extension so the summary's elevation-gain and
 * avg-HR branches are exercised too.
 */
const VALID_GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test">
  <trk>
    <name>Test Run</name>
    <trkseg>
      <trkpt lat="52.5200" lon="13.4050">
        <ele>34.0</ele>
        <time>2026-09-01T10:00:00Z</time>
        <extensions><hr>140</hr></extensions>
      </trkpt>
      <trkpt lat="52.5201" lon="13.4051">
        <ele>35.0</ele>
        <time>2026-09-01T10:00:05Z</time>
        <extensions><hr>145</hr></extensions>
      </trkpt>
      <trkpt lat="52.5202" lon="13.4052">
        <ele>36.0</ele>
        <time>2026-09-01T10:00:10Z</time>
        <extensions><hr>150</hr></extensions>
      </trkpt>
    </trkseg>
  </trk>
</gpx>`;

describe("importRunFile", () => {
  it("throws UnsupportedFileFormatError for a filename that isn't .gpx or .fit", async () => {
    await expect(importRunFile(db, OWNER_USER_ID, "run.txt", Buffer.from("whatever"))).rejects.toBeInstanceOf(UnsupportedFileFormatError);
  });

  it("throws RunParseError when the .gpx file's content doesn't parse as GPX", async () => {
    await expect(importRunFile(db, OWNER_USER_ID, "run.gpx", Buffer.from("<xml>not a gpx file</xml>"))).rejects.toBeInstanceOf(RunParseError);
  });

  it("throws RunParseError when the .fit file's content isn't a valid FIT binary", async () => {
    await expect(importRunFile(db, OWNER_USER_ID, "run.fit", Buffer.from("not a real fit file"))).rejects.toBeInstanceOf(RunParseError);
  });

  it("parses a valid GPX file, persists the run + every trackpoint, and credits the run streak", async () => {
    const result = await importRunFile(db, OWNER_USER_ID, "Morning Run.gpx", Buffer.from(VALID_GPX, "utf-8"));

    expect(result.source).toBe("gpx");
    expect(result.name).toBe("Morning Run"); // .gpx extension stripped
    expect(result.startedAt.toISOString()).toBe("2026-09-01T10:00:00.000Z");
    expect(result.distanceM).toBeGreaterThan(0);
    expect(result.durationS).toBe(10); // two 5s intervals, neither a pause nor a jitter spike
    expect(result.avgHr).toBe(145); // mean of 140/145/150
    expect(result.elevationGainM).toBeCloseTo(2, 5); // +1m then +1m
    expect(result.avgPaceSPerKm).not.toBeNull();

    const persistedRun = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
    expect(persistedRun).toBeDefined();

    const points = await db.query.runPoints.findMany({ where: eq(runPoints.runId, result.id) });
    expect(points).toHaveLength(3);
    expect(points.map((p) => p.idx).sort()).toEqual([0, 1, 2]);

    const streakRows = await db.select().from(streaks).where(eq(streaks.date, "2026-09-01"));
    expect(streakRows).toHaveLength(1);
    expect(streakRows[0]!.kind).toBe("run");
  });

  it("the same file twice stores one run", async () => {
    const first = await importRunFile(db, OWNER_USER_ID, "run1.gpx", Buffer.from(VALID_GPX, "utf-8"));
    const second = await importRunFile(db, OWNER_USER_ID, "renamed.gpx", Buffer.from(VALID_GPX, "utf-8"));
    expect(first.alreadyImported).toBe(false);
    expect(second.alreadyImported).toBe(true);
    expect(second.id).toBe(first.id);
    expect(first.clientId).toBe(`file:${createHash("sha256").update(VALID_GPX).digest("hex")}`);
    expect(await db.select().from(runs)).toHaveLength(1);
  });

  it("two different files store two runs", async () => {
    await importRunFile(db, OWNER_USER_ID, "a.gpx", Buffer.from(VALID_GPX, "utf-8"));
    await importRunFile(db, OWNER_USER_ID, "b.gpx", Buffer.from(VALID_GPX.replace("10:00:00Z", "11:00:00Z"), "utf-8"));
    expect(await db.select().from(runs)).toHaveLength(2);
  });

  it("gives each user their own run for the same file", async () => {
    const other = await insertTestUser(db);
    const mine = await importRunFile(db, OWNER_USER_ID, "run.gpx", Buffer.from(VALID_GPX, "utf-8"));
    const theirs = await importRunFile(db, other.id, "run.gpx", Buffer.from(VALID_GPX, "utf-8"));
    expect(theirs.alreadyImported).toBe(false);
    expect(theirs.id).not.toBe(mine.id);
  });

  it("does not trust a client hash that differs from the file", async () => {
    await expect(
      importRunFile(db, OWNER_USER_ID, "run.gpx", Buffer.from(VALID_GPX, "utf-8"), { fileHash: "a".repeat(64) }),
    ).rejects.toBeInstanceOf(FileHashMismatchError);
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("accepts a client hash that matches the file", async () => {
    const fileHash = createHash("sha256").update(VALID_GPX).digest("hex").toUpperCase();
    const run = await importRunFile(db, OWNER_USER_ID, "run.gpx", Buffer.from(VALID_GPX, "utf-8"), { fileHash });
    expect(run.alreadyImported).toBe(false);
  });

  it("keeps the live recorder's own upload id", async () => {
    const first = await importRunFile(db, OWNER_USER_ID, "live-run.gpx", Buffer.from(VALID_GPX, "utf-8"), { clientId: "live-run-0001" });
    expect(first.clientId).toBe("upload:live-run-0001");
    const again = await importRunFile(db, OWNER_USER_ID, "live-run.gpx", Buffer.from(VALID_GPX, "utf-8"), { clientId: "live-run-0001" });
    expect(again.id).toBe(first.id);
  });
});

describe("the day a run counts for", () => {
  const days = async () => (await db.select().from(streaks)).map((r) => r.date);
  const gpx = (timeZone?: string) => importRunFile(db, OWNER_USER_ID, "run.gpx", Buffer.from(VALID_GPX, "utf-8"), { timeZone });
  const watch = (localDate?: string) =>
    importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "hc-day",
      name: null,
      rawWorkoutType: "RUNNING",
      startedAt: new Date("2026-09-02T02:00:00Z"),
      distanceM: 5000,
      durationS: 1500,
      points: [],
      localDate,
    });
  const manual = (localDate?: string) =>
    logManualRun(db, OWNER_USER_ID, {
      name: null,
      startedAt: new Date("2026-09-02T02:00:00Z"),
      distanceM: 5000,
      durationS: 1500,
      activityType: "run",
      localDate,
    });

  it("is the day of a file's start time in the device's zone", async () => {
    await gpx("Pacific/Kiritimati"); // UTC+14: the run starts on the next day there
    expect(await days()).toEqual(["2026-09-02"]);
  });

  it("is the UTC day of a file without a usable zone", async () => {
    await gpx("Nowhere/Town");
    expect(await days()).toEqual(["2026-09-01"]);
  });

  it.each([
    ["a watch workout", watch],
    ["a manual run", manual],
  ])("is the stated local day of %s, and the UTC day if that is far off", async (_name, add) => {
    await add("2026-09-01");
    expect(await days()).toEqual(["2026-09-01"]);
    db = createTestDb();
    await add("2026-08-01");
    expect(await days()).toEqual(["2026-09-02"]);
  });
});

describe("importHealthConnectRun", () => {
  const points: HealthConnectPoint[] = [
    { t: new Date("2026-09-02T08:00:00Z"), lat: 52.52, lon: 13.405, ele: 34, hr: 140 },
    { t: new Date("2026-09-02T08:00:05Z"), lat: 52.5201, lon: 13.4051, ele: 35, hr: 145 },
  ];

  it("persists a new run keyed by a healthconnect: prefixed clientId and credits the streak", async () => {
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-123",
      name: "HC Run",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points: points,
    });

    expect(result.source).toBe("healthconnect");
    expect(result.clientId).toBe("healthconnect:platform-123");
    expect(result.name).toBe("HC Run");

    const streakRows = await db.select().from(streaks).where(eq(streaks.date, "2026-09-02"));
    expect(streakRows).toHaveLength(1);
  });

  it("is idempotent: importing the same platformId twice returns the existing run instead of duplicating it", async () => {
    const first = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-abc",
      name: "First",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points: points,
    });
    const second = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-abc",
      name: "Second name ignored",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points: points,
    });

    expect(second.id).toBe(first.id);
    const allRuns = await db.select().from(runs).where(eq(runs.clientId, "healthconnect:platform-abc"));
    expect(allRuns).toHaveLength(1);
  });

  it("classifies WALKING as activityType 'walk'", async () => {
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-walk",
      name: "HC Walk",
      rawWorkoutType: "WALKING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points,
    });
    const persisted = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
    expect(persisted?.activityType).toBe("walk");
  });

  it("classifies an unrecognized type (e.g. BIKING) as activityType 'other'", async () => {
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-bike",
      name: "HC Ride",
      rawWorkoutType: "BIKING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points,
    });
    const persisted = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
    expect(persisted?.activityType).toBe("other");
  });

  it("an 'other' activity earns streak credit but never triggers a rank recompute, even with points", async () => {
    await db.insert(runStandards).values([
      { category: "5k", sex: "male", tier: "apprentice", division: 3, threshold: 1.0, trust: "real" },
    ]);
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-row",
      name: "HC Row",
      rawWorkoutType: "ROWING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points,
    });

    const persisted = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
    expect(persisted?.plausibilityMultiplier).toBeNull(); // plausibility gate never ran

    const streakRows = await db.select().from(streaks).where(eq(streaks.date, "2026-09-02"));
    expect(streakRows).toHaveLength(1); // XP/streak credit still applies
  });

  describe("route-less fallback (no GPS points, distance+duration only)", () => {
    it("imports from the watch's own distance/duration when Health Connect withheld the route", async () => {
      const startedAt = new Date("2026-09-10T07:00:00Z");
      const result = await importHealthConnectRun(db, OWNER_USER_ID, {
        platformId: "platform-routeless",
        name: "Routeless Walk",
        rawWorkoutType: "WALKING",
        startedAt,
        distanceM: 4200,
        durationS: 3000,
        points: [],
      });

      expect(result.source).toBe("healthconnect");
      expect(result.distanceM).toBe(4200);
      expect(result.durationS).toBe(3000);
      expect(result.avgPaceSPerKm).toBeCloseTo(3000 / 4.2, 2);

      const points = await db.query.runPoints.findMany({ where: eq(runPoints.runId, result.id) });
      expect(points).toHaveLength(0);

      const streakRows = await db.select().from(streaks).where(eq(streaks.date, "2026-09-10"));
      expect(streakRows).toHaveLength(1); // XP/streak credit still applies
    });

    it("never earns a rank, even with standards seeded (no GPS trace to check plausibility against)", async () => {
      await db.insert(runStandards).values([
        { activityType: "walk", category: "5k", sex: "male", tier: "apprentice", division: 3, threshold: 1.0, trust: "synthetic" },
      ]);
      const result = await importHealthConnectRun(db, OWNER_USER_ID, {
        platformId: "platform-routeless-rank",
        name: "Routeless Walk",
        rawWorkoutType: "WALKING",
        startedAt: new Date("2026-09-11T07:00:00Z"),
        distanceM: 5000,
        durationS: 3600,
        points: [],
      });

      const persisted = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
      expect(persisted?.plausibilityMultiplier).toBeNull();

      const rank = await findRunRankByBucket(db, OWNER_USER_ID, "5k", "walk");
      expect(rank).toBeUndefined();
    });

    it("throws RunParseError when neither points nor distance/duration are present", async () => {
      await expect(
        importHealthConnectRun(db, OWNER_USER_ID, {
          platformId: "platform-empty",
          name: null,
          rawWorkoutType: "WALKING",
          startedAt: null,
          distanceM: null,
          durationS: null,
          points: [],
        }),
      ).rejects.toBeInstanceOf(RunParseError);
    });
  });
});

describe("logManualRun", () => {
  it("persists a manual run with a computed pace and credits the streak", async () => {
    const startedAt = new Date("2026-09-03T07:00:00Z");
    const result = await logManualRun(db, OWNER_USER_ID, { name: "Manual 5k", startedAt, distanceM: 5000, durationS: 1500, activityType: "run" });

    expect(result.source).toBe("manual");
    expect(result.name).toBe("Manual 5k");
    // 1500s / (5000m / 1000) = 300 s/km
    expect(result.avgPaceSPerKm).toBe(300);

    const streakRows = await db.select().from(streaks).where(eq(streaks.date, "2026-09-03"));
    expect(streakRows).toHaveLength(1);
    expect(streakRows[0]!.kind).toBe("run");

    const points = await db.query.runPoints.findMany({ where: eq(runPoints.runId, result.id) });
    expect(points).toHaveLength(0); // no GPS trace for a manual entry
  });

  it("leaves avgPaceSPerKm null when distanceM is zero, rather than dividing by zero", async () => {
    const result = await logManualRun(db, OWNER_USER_ID, {
      name: "Treadmill (no distance logged)",
      startedAt: new Date("2026-09-04T07:00:00Z"),
      distanceM: 0,
      durationS: 600,
      activityType: "run",
    });

    expect(result.avgPaceSPerKm).toBeNull();
  });

  it("skips plausibility computation and rank recompute entirely: plausibilityMultiplier stays null, no runRanks row", async () => {
    // Standards exist for the category this run would fall into (if it were rank-eligible), so a
    // missing runRanks row can only be explained by the manual-run skip, not by "no standards".
    await db.insert(runStandards).values([
      { category: "5k", sex: "male", tier: "apprentice", division: 3, threshold: 1.0, trust: "real" },
    ]);

    const result = await logManualRun(db, OWNER_USER_ID, {
      name: "Manual rank check",
      startedAt: new Date("2026-09-06T07:00:00Z"),
      distanceM: 5000,
      durationS: 1500,
      activityType: "run",
    });

    const persisted = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
    expect(persisted?.plausibilityMultiplier).toBeNull();

    const rank = await findRunRankByBucket(db, OWNER_USER_ID, "5k", "run");
    expect(rank).toBeUndefined();
  });
});

/** A straight track north at 5 m/s, a fix every 5 s: `distanceM` metres long. */
function straightTrack(distanceM: number, startIso: string): HealthConnectPoint[] {
  const fixes = Math.ceil(distanceM / 25);
  return Array.from({ length: fixes + 1 }, (_, i) => ({
    t: new Date(new Date(startIso).getTime() + i * 5000),
    lat: 52.52 + (i * 25) / 111_195,
    lon: 13.405,
  }));
}

describe("Health Connect totals", () => {
  const onePoint = [{ t: new Date("2026-09-05T06:00:00Z"), lat: 52.52, lon: 13.405 }];

  it("fills in the distance from the watch when the track holds none", async () => {
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "one-fix",
      name: "One fix",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: 3000,
      durationS: 900,
      points: onePoint,
    });
    expect(result.distanceM).toBe(3000);
    expect(result.durationS).toBe(900);
  });

  it("uses the watch total when the track is under 10 percent of it, without a distance discount", async () => {
    // 150 m of track (a fix every 5 s) against a watch total of 5 km.
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "short-track",
      name: "Short track",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: 5000,
      durationS: 1500,
      points: straightTrack(150, "2026-09-05T06:00:00Z"),
    });
    expect(result.distanceM).toBe(5000);
    expect(result.durationS).toBe(1500);
    expect(result.plausibilityMultiplier).toBe(1);
  });

  it("keeps the track when it holds at least 10 percent of the watch total", async () => {
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "ok-track",
      name: "Ok track",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: 1500,
      durationS: 300,
      points: straightTrack(1400, "2026-09-05T06:00:00Z"),
    });
    expect(result.distanceM).toBeLessThan(1500);
    expect(result.distanceM).toBeGreaterThan(1200);
  });
});

describe("a run under the ranking minimum", () => {
  const standards = [{ category: "mile", sex: "male", tier: "apprentice", division: 3, threshold: 1.0, trust: "real" }] as const;

  it("a 1000 m run earns XP and no rank", async () => {
    await db.insert(runStandards).values([...standards]);
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "short-run",
      name: "Short",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points: straightTrack(1000, "2026-09-05T06:00:00Z"),
    });

    expect(result.distanceM).toBeGreaterThan(900);
    expect(result.distanceM).toBeLessThan(1287);
    expect(await findRunRankByBucket(db, OWNER_USER_ID, "mile", "run")).toBeUndefined();
    expect(await db.query.runRankEvents.findMany()).toHaveLength(0);
    expect(await db.query.runPrs.findMany()).toHaveLength(0);
    expect((await getXpSummary(db, OWNER_USER_ID)).totalXp).toBeGreaterThan(0);
  });

  it("a run over the minimum ranks", async () => {
    await db.insert(runStandards).values([...standards]);
    await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "long-run",
      name: "Long",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points: straightTrack(1400, "2026-09-05T06:00:00Z"),
    });
    expect(await findRunRankByBucket(db, OWNER_USER_ID, "mile", "run")).toBeDefined();
  });
});

describe("rank recompute on finish (GPS-tracked runs only)", () => {
  // A 1400 m track: over the ranking minimum, under the speed ceiling.
  const rankEligiblePoints = straightTrack(1400, "2026-09-05T06:00:00Z");

  it("a GPS-tracked (HealthConnect) import computes plausibility and triggers a rank recompute", async () => {
    await db.insert(runStandards).values([
      { category: "mile", sex: "male", tier: "apprentice", division: 3, threshold: 1.0, trust: "real" },
    ]);

    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-rank",
      name: "Rank Run",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points: rankEligiblePoints,
    });

    const persisted = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
    expect(persisted?.plausibilityMultiplier).not.toBeNull();

    const rank = await findRunRankByBucket(db, OWNER_USER_ID, "mile", "run");
    expect(rank).toBeDefined();
    expect(rank?.category).toBe("mile");
  });

  it("a GPX file import (source !== manual) also triggers a rank recompute", async () => {
    await db.insert(runStandards).values([
      { category: "mile", sex: "male", tier: "apprentice", division: 3, threshold: 1.0, trust: "real" },
    ]);

    const trkpts = straightTrack(1400, "2026-09-05T06:00:00Z")
      .map((p) => `<trkpt lat="${p.lat}" lon="${p.lon}"><time>${p.t.toISOString()}</time></trkpt>`)
      .join("");
    const gpx = `<?xml version="1.0"?><gpx version="1.1" creator="test"><trk><trkseg>${trkpts}</trkseg></trk></gpx>`;
    await importRunFile(db, OWNER_USER_ID, "Rank Check.gpx", Buffer.from(gpx, "utf-8"));

    const rank = await findRunRankByBucket(db, OWNER_USER_ID, "mile", "run");
    expect(rank).toBeDefined();
  });

  it("no rank recompute (and no runRanks row) when standards aren't modeled for the category, even for a GPS-tracked run", async () => {
    // No runStandards seeded at all here: recomputeRunRank should no-op, not throw.
    const result = await importHealthConnectRun(db, OWNER_USER_ID, {
      platformId: "platform-no-standards",
      name: "No Standards",
      rawWorkoutType: "RUNNING",
      startedAt: null,
      distanceM: null,
      durationS: null,
      points: rankEligiblePoints,
    });

    const persisted = await db.query.runs.findFirst({ where: eq(runs.id, result.id) });
    expect(persisted?.plausibilityMultiplier).not.toBeNull(); // plausibility still computed...

    const rank = await findRunRankByBucket(db, OWNER_USER_ID, "mile", "run");
    expect(rank).toBeUndefined(); // ...but recomputeRunRank itself no-ops without standards
  });
});

describe("values that a run response cannot carry", () => {
  const gpx = (ele: [string, string], hr: [string, string]) =>
    Buffer.from(
      `<gpx><trk><trkseg>${[0, 1]
        .map(
          (i) =>
            `<trkpt lat="52.52" lon="${13.4 + i * 0.0001}"><ele>${ele[i]}</ele><time>2026-09-01T10:00:0${i * 5}Z</time><extensions><hr>${hr[i]}</hr><cad>${hr[i]}</cad></extensions></trkpt>`,
        )
        .join("")}</trkseg></trk></gpx>`,
    );

  it("drops non-finite elevation, heart rate and cadence from a GPX file", async () => {
    const run = await importRunFile(db, OWNER_USER_ID, "run.gpx", gpx(["1e999", "34"], ["1e999", "140"]));

    const points = await db.select().from(runPoints).where(eq(runPoints.runId, run.id)).orderBy(runPoints.idx);
    expect(points).toMatchObject([
      { ele: null, hr: null, cadence: null },
      { ele: 34, hr: 140, cadence: 140 },
    ]);
    expect(run.avgHr).toBe(140);
    expect(Number.isFinite(run.elevationGainM)).toBe(true);
  });

  it("stores null when a summary of finite values overflows", async () => {
    const run = await importRunFile(db, OWNER_USER_ID, "run.gpx", gpx(["-1e308", "1e308"], ["1e308", "1e308"]));

    expect(run.avgHr).toBeNull();
    expect(run.elevationGainM).toBeNull();
  });

  it("never stores a non-finite pace", async () => {
    const values = { name: null, startedAt: new Date("2026-09-01T10:00:00Z"), distanceM: 5e-324, durationS: 600 };
    const manual = await logManualRun(db, OWNER_USER_ID, { ...values, activityType: "run" });
    const watch = await importHealthConnectRun(db, OWNER_USER_ID, {
      ...values,
      platformId: "tiny",
      rawWorkoutType: "RUNNING",
      points: [],
    });

    expect([manual.avgPaceSPerKm, watch.avgPaceSPerKm]).toEqual([null, null]);
  });
});

describe("long activities", () => {
  const LONG = 20_000;
  const start = Date.parse("2026-09-02T08:00:00Z");
  // About 3.3 m/s at 1 Hz.
  const longRoute: HealthConnectPoint[] = Array.from({ length: LONG }, (_, i) => ({
    t: new Date(start + i * 1000),
    lat: 52 + i * 0.00003,
    lon: 13,
    ele: 34,
    hr: 140,
  }));
  const input = {
    platformId: "long",
    name: "Long hike",
    rawWorkoutType: "RUNNING",
    startedAt: null,
    distanceM: null,
    durationS: null,
    points: longRoute,
  };

  const failPointInsert = (idx: number) =>
    db.$client.exec(
      `CREATE TRIGGER fail_point BEFORE INSERT ON run_points WHEN NEW.idx = ${idx} BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );

  const countRows = async () => ({
    runs: (await db.select().from(runs)).length,
    points: db.$client.prepare("SELECT count(*) AS n FROM run_points").pluck().get() as number,
    streaks: (await db.select().from(streaks)).length,
  });

  it("stores a 20000-point run", async () => {
    const result = await importHealthConnectRun(db, OWNER_USER_ID, input);

    expect(await countRows()).toEqual({ runs: 1, points: LONG, streaks: 1 });
    expect(result.plausibilityMultiplier).not.toBeNull();
  });

  it("a failed point insert leaves no run row", async () => {
    failPointInsert(LONG - 1);

    await expect(importHealthConnectRun(db, OWNER_USER_ID, input)).rejects.toThrow("disk full");

    expect(await countRows()).toEqual({ runs: 0, points: 0, streaks: 0 });
  });

  it("a retry after failure stores all points", async () => {
    failPointInsert(LONG - 1);
    await expect(importHealthConnectRun(db, OWNER_USER_ID, input)).rejects.toThrow("disk full");
    db.$client.exec("DROP TRIGGER fail_point");

    await importHealthConnectRun(db, OWNER_USER_ID, input);

    expect(await countRows()).toEqual({ runs: 1, points: LONG, streaks: 1 });
  });

  it("a failed rank write leaves no run, points or streak", async () => {
    await db.insert(runStandards).values({
      category: "10k",
      activityType: "run",
      sex: "male",
      tier: "initiate",
      division: 3,
      threshold: 0.1,
      trust: "real",
    });
    db.$client.exec("CREATE TRIGGER fail_rank BEFORE INSERT ON run_ranks BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    // The 10k bucket needs a distance near 10 km.
    const points = longRoute.slice(0, 3000);

    await expect(importHealthConnectRun(db, OWNER_USER_ID, { ...input, points })).rejects.toThrow("disk full");

    expect(await countRows()).toEqual({ runs: 0, points: 0, streaks: 0 });
  });
});
