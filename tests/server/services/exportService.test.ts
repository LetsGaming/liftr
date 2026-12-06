import { beforeEach, describe, expect, it } from "vitest";
import {
  bodyweightLogs,
  inviteCodes,
  mesocycles,
  OWNER_USER_ID,
  plannedRoutePoints,
  plannedRoutes,
  prs,
  rankEvents,
  ranks,
  routineExercises,
  routines,
  runPoints,
  runPrs,
  runRankEvents,
  runs,
  sessions,
  settings,
  sets,
  streaks,
  users,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";
import { eq } from "drizzle-orm";
import { buildExportZip, exportZipStream } from "~server/services/exportService.js";
import { readZip } from "../helpers/readZip.js";
import { createTestDb, insertTestExercise, insertTestUser } from "../helpers/testDb.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

/** True when a file name or any file's inflated content in the archive holds the text. */
function includesText(buf: Buffer, text: string): boolean {
  return [...readZip(buf)].some(([name, data]) => name.includes(text) || data.includes(Buffer.from(text, "utf-8")));
}

describe("buildExportZip", () => {
  it("produces a valid, non-empty zip with just CSV headers when nothing is logged", async () => {
    const zip = await buildExportZip(db, OWNER_USER_ID);

    expect(zip).toBeInstanceOf(Buffer);
    expect(zip.length).toBeGreaterThan(0);
    // local file header signature (PK\x03\x04) must open the archive
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    // end-of-central-directory signature must close it
    expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);

    for (const name of ["workouts.csv", "sets.csv", "runs.csv", "bodyweight.csv"]) {
      expect(includesText(zip, name)).toBe(true);
    }
    expect(includesText(zip, "id,routineId,startedAt,endedAt,pausedSeconds,notes\r\n")).toBe(true);
    expect(includesText(zip, "id,workoutId,exerciseSlug,setIndex,weightKg,reps,rpe,isWarmup,notes,loggedAt\r\n")).toBe(true);
    expect(
      includesText(zip, "id,source,activityType,name,startedAt,distanceM,durationS,avgPaceSPerKm,avgHr,elevationGainM\r\n"),
    ).toBe(true);
    expect(includesText(zip, "id,date,weightKg\r\n")).toBe(true);
  });

  it("includes a logged workout's own fields, formatting dates as ISO strings", async () => {
    const startedAt = new Date("2026-09-01T10:00:00.000Z");
    const endedAt = new Date("2026-09-01T11:00:00.000Z");
    await db.insert(workouts).values({
      userId: OWNER_USER_ID,
      clientId: "w-export",
      startedAt,
      endedAt,
      pausedSeconds: 30,
      notes: "felt strong",
    });

    const zip = await buildExportZip(db, OWNER_USER_ID);

    expect(includesText(zip, startedAt.toISOString())).toBe(true);
    expect(includesText(zip, endedAt.toISOString())).toBe(true);
    expect(includesText(zip, "felt strong")).toBe(true);
  });

  it("writes an empty endedAt as a blank field rather than the literal string 'null'", async () => {
    await db.insert(workouts).values({
      userId: OWNER_USER_ID,
      clientId: "w-unfinished",
      startedAt: new Date("2026-09-01T10:00:00.000Z"),
      pausedSeconds: 0,
    });

    const files = readZip(await buildExportZip(db, OWNER_USER_ID));
    const csv = files.get("workouts.csv")!.toString("utf-8");

    expect(csv).not.toContain("null");
    expect(csv).not.toContain("undefined");
  });

  it("includes a logged set joined to its exercise's slug, not its internal exercise id", async () => {
    const exercise = await insertTestExercise(db, { slug: "bench-press" });
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, clientId: "w-set-export", startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0 })
      .returning();
    const [we] = await db
      .insert(workoutExercises)
      .values({ workoutId: workout!.id, exerciseId: exercise.id, orderIndex: 0 })
      .returning();
    await db.insert(sets).values({
      userId: OWNER_USER_ID,
      workoutExerciseId: we!.id,
      setIndex: 0,
      weightKg: 82.5,
      reps: 5,
      rpe: 8,
      kind: "normal",
      isWarmup: false,
      notes: "PR attempt",
      loggedAt: new Date("2026-09-01T10:05:00Z"),
      clientId: "s-export",
    });

    const zip = await buildExportZip(db, OWNER_USER_ID);

    expect(includesText(zip, "bench-press")).toBe(true);
    expect(includesText(zip, "82.5")).toBe(true);
    expect(includesText(zip, "PR attempt")).toBe(true);
    // the raw exercise id (a uuid, not the human-readable slug) should not leak into the sets csv
    expect(includesText(zip, exercise.id)).toBe(false);
  });

  it("includes a logged run's fields", async () => {
    await db.insert(runs).values({
      userId: OWNER_USER_ID,
      source: "gpx",
      name: "Morning run",
      startedAt: new Date("2026-09-01T06:00:00Z"),
      distanceM: 5000,
      durationS: 1500,
      avgPaceSPerKm: 300,
      avgHr: 150,
      elevationGainM: 42,
      clientId: "r-export",
    });

    const zip = await buildExportZip(db, OWNER_USER_ID);

    expect(includesText(zip, "Morning run")).toBe(true);
    expect(includesText(zip, "5000")).toBe(true);
    expect(includesText(zip, "gpx")).toBe(true);
  });

  it("includes a logged bodyweight entry", async () => {
    await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: "2026-09-01", weightKg: 78.4 });

    const zip = await buildExportZip(db, OWNER_USER_ID);

    expect(includesText(zip, "2026-09-01")).toBe(true);
    expect(includesText(zip, "78.4")).toBe(true);
  });
});

async function seedEverything(db: LiftrDb, userId: string, tag: string) {
  const catalogExercise = await insertTestExercise(db, { slug: `bench-${tag}` });
  const custom = await insertTestExercise(db, {
    slug: `custom-curl-${tag}`,
    name: `Curl ${tag}`,
    isCustom: true,
    createdByUserId: userId,
  });
  const [routine] = await db.insert(routines).values({ userId, name: `Push ${tag}`, orderIndex: 0 }).returning();
  await db.insert(routineExercises).values({ routineId: routine!.id, exerciseId: custom.id, orderIndex: 0 });
  await db.insert(mesocycles).values({ routineId: routine!.id, totalWeeks: 4, weekPercents: "[70,80,90,60]" });
  const [workout] = await db
    .insert(workouts)
    .values({ userId, clientId: `w-${tag}`, startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0, notes: `notes-${tag}` })
    .returning();
  const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId: catalogExercise.id }).returning();
  await db.insert(sets).values({
    userId,
    workoutExerciseId: we!.id,
    setIndex: 0,
    weightKg: 61.25,
    reps: 5,
    loggedAt: new Date("2026-09-01T10:05:00Z"),
    clientId: `s-${tag}`,
  });
  await db.insert(bodyweightLogs).values({ userId, date: "2026-09-01", weightKg: 80.5 });
  await db.insert(prs).values({ userId, exerciseId: catalogExercise.id, kind: "weight", value: 61.25, achievedAt: new Date("2026-09-01T10:05:00Z") });
  await db.insert(ranks).values({
    userId,
    exerciseId: catalogExercise.id,
    tier: "trainee",
    division: 2,
    lp: 12,
    e1rm: 71,
    trust: "real",
    computedAt: new Date("2026-09-01T11:00:00Z"),
  });
  const [route] = await db
    .insert(plannedRoutes)
    .values({
      userId,
      name: `Loop ${tag}`,
      waypoints: JSON.stringify([{ lat: 48.1, lon: 11.5 }, { lat: 48.2, lon: 11.6 }]),
      distanceM: 1234,
      geometrySource: "straight",
      computedAt: new Date("2026-09-01T09:00:00Z"),
    })
    .returning();
  await db.insert(plannedRoutePoints).values([
    { routeId: route!.id, idx: 0, lat: 48.1, lon: 11.5, ele: 500 },
    { routeId: route!.id, idx: 1, lat: 48.2, lon: 11.6, ele: null },
  ]);
  const [run] = await db
    .insert(runs)
    .values({
      userId,
      source: "gpx",
      name: `Run <${tag}> & co`,
      startedAt: new Date("2026-09-02T06:00:00Z"),
      distanceM: 5000,
      durationS: 1500,
      plannedRouteId: route!.id,
      clientId: `r-${tag}`,
    })
    .returning();
  await db.insert(runPoints).values([
    { runId: run!.id, idx: 0, t: new Date("2026-09-02T06:00:00Z"), lat: 48.1, lon: 11.5, ele: 500, hr: 140, cadence: 80 },
    { runId: run!.id, idx: 1, t: new Date("2026-09-02T06:00:05Z"), lat: 48.1001, lon: 11.5001, ele: null, hr: null, cadence: null },
  ]);
  await db.insert(settings).values([
    { userId, key: "profile", value: JSON.stringify({ sex: "male", birthYear: 1990 }) },
    { userId, key: "ownedEquipment", value: JSON.stringify(["barbell"]) },
    { userId, key: "gymSetup", value: JSON.stringify({ plates: [] }) },
  ]);
  return { run: run!, workout: workout!, route: route! };
}

function json<T>(files: Map<string, Buffer>, name: string): T {
  const file = files.get(name);
  if (!file) throw new Error(`missing ${name}; have ${[...files.keys()].join(", ")}`);
  return JSON.parse(file.toString("utf-8")) as T;
}

describe("export", () => {
  it("export holds run points as GPX, routines, planned routes, settings and custom exercises", async () => {
    const { run } = await seedEverything(db, OWNER_USER_ID, "own");

    const files = readZip(await buildExportZip(db, OWNER_USER_ID));

    const readme = files.get("README.md")!.toString("utf-8");
    expect(readme).toContain("formatVersion");
    expect(json<{ formatVersion: number }>(files, "format.json").formatVersion).toBe(1);

    const gpxName = [...files.keys()].find((n) => n.startsWith("runs/") && n.endsWith(".gpx"));
    expect(gpxName).toContain(run.id);
    const gpx = files.get(gpxName!)!.toString("utf-8");
    expect(gpx).toContain('<trkpt lat="48.1" lon="11.5">');
    expect(gpx).toContain("<ele>500</ele>");
    expect(gpx).toContain("<time>2026-09-02T06:00:05.000Z</time>");
    expect(gpx).toContain("<gpxtpx:hr>140</gpxtpx:hr>");
    expect(gpx).toContain("<gpxtpx:cad>80</gpxtpx:cad>");
    expect(gpx).toContain("Run &lt;own&gt; &amp; co");
    expect(gpx.match(/<trkpt /g)).toHaveLength(2);

    const routinesJson = json<{ name: string; exercises: { exerciseSlug: string }[]; mesocycle: { totalWeeks: number } }[]>(
      files,
      "data/routines.json",
    );
    expect(routinesJson).toHaveLength(1);
    expect(routinesJson[0]!.name).toBe("Push own");
    expect(routinesJson[0]!.exercises[0]!.exerciseSlug).toBe("custom-curl-own");
    expect(routinesJson[0]!.mesocycle.totalWeeks).toBe(4);

    const routes = json<{ name: string; waypoints: unknown[]; points: unknown[] }[]>(files, "data/planned-routes.json");
    expect(routes[0]!.name).toBe("Loop own");
    expect(routes[0]!.waypoints).toHaveLength(2);
    expect(routes[0]!.points).toHaveLength(2);

    expect(json<Record<string, unknown>>(files, "data/settings.json")).toEqual({
      profile: { sex: "male", birthYear: 1990 },
      ownedEquipment: ["barbell"],
      gymSetup: { plates: [] },
    });

    const custom = json<{ slug: string; name: string }[]>(files, "data/custom-exercises.json");
    expect(custom.map((c) => c.slug)).toEqual(["custom-curl-own"]);
    expect(custom[0]!.name).toBe("Curl own");

    expect(json<{ weightKg: number }[]>(files, "data/bodyweight.json")[0]!.weightKg).toBe(80.5);
    expect(json<{ notes: string }[]>(files, "data/workouts.json")[0]!.notes).toBe("notes-own");
    expect(json<{ exerciseSlug: string; weightKg: number }[]>(files, "data/sets.json")[0]).toMatchObject({
      exerciseSlug: "bench-own",
      weightKg: 61.25,
    });
    expect(json<{ exerciseSlug: string; tier: string }[]>(files, "data/ranks.json")[0]).toMatchObject({
      exerciseSlug: "bench-own",
      tier: "trainee",
    });
    expect(json<{ exerciseSlug: string; kind: string }[]>(files, "data/prs.json")[0]).toMatchObject({
      exerciseSlug: "bench-own",
      kind: "weight",
    });
    expect(json<{ id: string }[]>(files, "data/runs.json")[0]!.id).toBe(run.id);
  });

  it("holds no other user's data", async () => {
    await seedEverything(db, OWNER_USER_ID, "own");
    const other = await insertTestUser(db, { username: "mallory", name: "Mallory Hidden" });
    await db.update(users).set({ passwordHash: "salt:SECRET-HASH-VALUE" }).where(eqId(other.id));
    await seedEverything(db, other.id, "intruder");
    await db.insert(sessions).values({
      userId: OWNER_USER_ID,
      tokenHash: "SECRET-TOKEN-HASH",
      expiresAt: new Date("2030-01-01"),
      absoluteExpiresAt: new Date("2030-01-01"),
    });
    await db.insert(inviteCodes).values({ code: "SECRETINVITE", createdByUserId: OWNER_USER_ID, expiresAt: new Date("2030-01-01") });
    await db.update(users).set({ passwordHash: "salt:OWNER-SECRET-HASH" }).where(eqId(OWNER_USER_ID));
    await db.insert(settings).values([
      { userId: OWNER_USER_ID, key: "apiToken", value: JSON.stringify("SECRET-SETTING-TOKEN") },
      { userId: other.id, key: "profile-other", value: JSON.stringify("other-setting") },
    ]);

    const files = readZip(await buildExportZip(db, OWNER_USER_ID));

    for (const [name, data] of files) {
      const text = data.toString("utf-8");
      for (const forbidden of ["intruder", "Mallory", "mallory", other.id, "SECRET"]) {
        expect(text, `${name} contains ${forbidden}`).not.toContain(forbidden);
      }
    }
    expect([...files.keys()].filter((n) => n.endsWith(".gpx"))).toHaveLength(1);
    expect(json<unknown[]>(files, "data/routines.json")).toHaveLength(1);
    expect(json<unknown[]>(files, "data/planned-routes.json")).toHaveLength(1);
    expect(Object.keys(json<Record<string, unknown>>(files, "data/settings.json")).sort()).toEqual([
      "gymSetup",
      "ownedEquipment",
      "profile",
    ]);
  });

  it("streams in small chunks with a valid zip", async () => {
    const exercise = await insertTestExercise(db, { slug: "big-bench" });
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, clientId: "w-big", startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0 })
      .returning();
    const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId: exercise.id }).returning();
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      userId: OWNER_USER_ID,
      workoutExerciseId: we!.id,
      setIndex: i,
      weightKg: 50,
      reps: 5,
      loggedAt: new Date(1_790_000_000_000 + i * 1000),
      clientId: `big-${i}`,
    }));
    for (let i = 0; i < rows.length; i += 500) await db.insert(sets).values(rows.slice(i, i + 500));

    const chunks: Buffer[] = [];
    for await (const chunk of exportZipStream(db, OWNER_USER_ID)) chunks.push(chunk);

    expect(chunks.length).toBeGreaterThan(10);
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThan(512 * 1024);
    const files = readZip(Buffer.concat(chunks));
    expect(json<unknown[]>(files, "data/sets.json")).toHaveLength(3000);
    expect(files.get("sets.csv")!.toString("utf-8").split("\r\n")).toHaveLength(3002);
  });
});

function eqId(id: string) {
  return eq(users.id, id);
}

describe("export README", () => {
  async function seedScrambled() {
    const ex = await insertTestExercise(db, { slug: "order-ex" });
    const days = [3, 1, 4, 2];
    for (const d of days) {
      const at = new Date(Date.UTC(2026, 8, d, 10));
      const [w] = await db
        .insert(workouts)
        .values({ userId: OWNER_USER_ID, clientId: `ow${d}`, startedAt: at, pausedSeconds: 0 })
        .returning();
      const [we] = await db.insert(workoutExercises).values({ workoutId: w!.id, exerciseId: ex.id }).returning();
      await db.insert(sets).values({
        userId: OWNER_USER_ID,
        workoutExerciseId: we!.id,
        setIndex: 0,
        weightKg: 50,
        reps: 5,
        loggedAt: at,
        clientId: `os${d}`,
      });
      const [run] = await db
        .insert(runs)
        .values({ userId: OWNER_USER_ID, source: "manual", startedAt: at, distanceM: 1000, durationS: 300, clientId: `or${d}` })
        .returning();
      await db.insert(runPrs).values({ userId: OWNER_USER_ID, category: "5k", kind: "time", value: d, runId: run!.id, achievedAt: at });
      await db.insert(runRankEvents).values({ userId: OWNER_USER_ID, category: "5k", tier: "trainee", division: d, occurredAt: at });
      await db.insert(rankEvents).values({ userId: OWNER_USER_ID, exerciseId: ex.id, tier: "trainee", division: d, occurredAt: at });
      await db.insert(streaks).values({ userId: OWNER_USER_ID, date: `2026-09-0${d}`, kind: "workout" });
      await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: `2026-09-0${d}`, weightKg: 80 + d });
      await db.insert(prs).values({ userId: OWNER_USER_ID, exerciseId: ex.id, kind: "weight", value: d, achievedAt: at });
    }
  }

  function jsonRows(files: Map<string, Buffer>, name: string): Record<string, unknown>[] {
    return JSON.parse(files.get(name)!.toString("utf-8")) as Record<string, unknown>[];
  }

  function csvColumn(files: Map<string, Buffer>, name: string, column: string): string[] {
    const [head, ...rows] = files.get(name)!.toString("utf-8").trim().split("\r\n");
    const at = head!.split(",").indexOf(column);
    return rows.map((r) => r.split(",")[at]!);
  }

  const asc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  it("describes the real order of every file it names", async () => {
    await seedScrambled();
    const files = readZip(await buildExportZip(db, OWNER_USER_ID));
    const readme = files.get("README.md")!.toString("utf-8");
    const orderSection = readme.split("## Order")[1]!.split("\n## ")[0]!;
    const claims = [...orderSection.matchAll(/^- (.+): (newest first|oldest first|by id) \((\w+)\)$/gm)];
    const named = new Set<string>();
    expect(claims.length).toBeGreaterThanOrEqual(6);

    for (const [, fileList, order, field] of claims) {
      for (const file of fileList!.split(", ")) {
        named.add(file);
        const values = file.endsWith(".csv")
          ? csvColumn(files, file, field!)
          : jsonRows(files, file).map((r) => String(r[field!]));
        const sorted = [...values].sort(asc);
        const expected = order === "newest first" ? sorted.reverse() : sorted;
        expect(values, `${file} by ${field}`).toEqual(expected);
        expect(values.length, `${file} has rows`).toBeGreaterThan(1);
      }
    }
    for (const file of ["workouts.csv", "sets.csv", "runs.csv", "bodyweight.csv", "data/prs.json", "data/sets.json"]) {
      expect(named.has(file), `${file} is named`).toBe(true);
    }
  });

  it("says the tables are read one after another", async () => {
    const files = readZip(await buildExportZip(db, OWNER_USER_ID));
    expect(files.get("README.md")!.toString("utf-8")).toContain("one after another");
  });
});

describe("export compression", () => {
  it("deflates every entry and keeps the archive valid", async () => {
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, clientId: "wz", startedAt: new Date("2026-09-01T10:00:00Z"), pausedSeconds: 0, notes: "x".repeat(100000) })
      .returning();
    expect(workout).toBeDefined();

    const zip = await buildExportZip(db, OWNER_USER_ID);
    const files = readZip(zip);
    const stored = [...files.values()].reduce((n, f) => n + f.length, 0);

    expect(zip.length).toBeLessThan(stored / 2);
    const eocd = zip.length - 22;
    let p = zip.readUInt32LE(eocd + 16);
    const methods = new Set<number>();
    for (let i = 0; i < zip.readUInt16LE(eocd + 10); i++) {
      methods.add(zip.readUInt16LE(p + 10));
      p += 46 + zip.readUInt16LE(p + 28) + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
    }
    expect([...methods]).toEqual([8]);
  });
});
