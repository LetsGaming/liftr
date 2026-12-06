import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appMeta,
  CATALOG_CURRENT_KEY,
  bodyweightLogs,
  createDb,
  OWNER_USER_ID,
  prs,
  rankEvents,
  ranks,
  runMigrations,
  runPoints,
  runPrs,
  runRankEvents,
  runRanks,
  runs,
  runStandards,
  sets,
  standards,
  streaks,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";
import { computeConsistencyBonus, computeStreak } from "@liftr/shared";
import {
  REBUILD_CLAIM_KEY,
  RULES_VERSION_KEY,
  exitCodeFor,
  rebuildAllHistory,
  rebuildAllHistoryWithRetry,
  releaseHistoryRebuildLease,
  type RebuildLog,
} from "~server/services/historyRebuildService.js";
import { bandOn } from "~server/services/rankAlgorithm.js";
import { backupInChild } from "~server/lib/backupInChild.js";
import { rebuildExerciseInTransaction } from "~server/services/rankService.js";
import { insertTestExercise, insertTestUser } from "../helpers/testDb.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let dir: string;
let dbPath: string;
let db: LiftrDb;
let exerciseId: string;
let counter = 0;
const log: RebuildLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const backups = () => (existsSync(join(dir, "backups")) ? readdirSync(join(dir, "backups")) : []);
// The real backup starts a child process that loads the TypeScript sources: seconds on a loaded
// machine, and most tests run a rebuild twice or more. They test the rebuild, not the backup, so a
// plain file copy stands in. The tests of the real child process (the last describe blocks that call
// backupInChild) pass it themselves and have their own time limit.
const quickBackup = async (source: string, target: string) => {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
};
const run = (extra: Partial<Parameters<typeof rebuildAllHistory>[1]> = {}) =>
  rebuildAllHistory(db, { dbPath, log, backup: quickBackup, ...extra });
const version = async () => (await db.select().from(appMeta).where(eq(appMeta.key, RULES_VERSION_KEY)))[0]?.value;

beforeEach(async () => {
  vi.mocked(log.info).mockClear();
  vi.mocked(log.warn).mockClear();
  vi.mocked(log.error).mockClear();
  dir = mkdtempSync(join(tmpdir(), "liftr-rebuild-all-"));
  dbPath = join(dir, "liftr.db");
  db = createDb(dbPath);
  runMigrations(db);
  await db.insert(appMeta).values({ key: CATALOG_CURRENT_KEY, value: "1" });
  exerciseId = (await insertTestExercise(db)).id;
  await db.insert(standards).values([
    { exerciseId, sex: "male", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
    { exerciseId, sex: "male", metric: "load_ratio", tier: "athlete", division: 3, threshold: 1.1, trust: "real" },
    { exerciseId, sex: "male", metric: "load_ratio", tier: "apex", division: 1, threshold: 3, trust: "real" },
  ]);
  await db.insert(runStandards).values([
    { category: "5k", sex: "male", activityType: "run", tier: "apprentice", division: 3, threshold: 3.0, trust: "real" },
    { category: "5k", sex: "male", activityType: "run", tier: "athlete", division: 3, threshold: 4.5, trust: "real" },
  ]);
});

afterEach(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

interface TrainOptions {
  userId?: string;
  daysAgo?: number;
  finished?: boolean;
  bonus?: number | null;
  reps?: number;
  exercise?: string;
}

/** One workout with one set. The rank rows are written by the caller, as an old version would have. */
async function logSet(weightKg: number, options: TrainOptions = {}) {
  const userId = options.userId ?? OWNER_USER_ID;
  const at = daysAgo(options.daysAgo ?? 0);
  const n = ++counter;
  const finished = options.finished ?? true;
  const [workout] = await db
    .insert(workouts)
    .values({
      userId,
      clientId: `w-${n}`,
      startedAt: at,
      endedAt: finished ? at : null,
      pausedSeconds: 0,
      plausibilityMultiplier: finished ? 1 : null,
      consistencyBonusXp: finished ? (options.bonus === undefined ? 0 : options.bonus) : null,
    })
    .returning();
  const [we] = await db
    .insert(workoutExercises)
    .values({ workoutId: workout!.id, exerciseId: options.exercise ?? exerciseId, orderIndex: 0 })
    .returning();
  const [set] = await db
    .insert(sets)
    .values({
      userId,
      workoutExerciseId: we!.id,
      setIndex: 0,
      weightKg,
      reps: options.reps ?? 5,
      kind: "normal",
      isWarmup: false,
      loggedAt: at,
      clientId: `s-${n}`,
    })
    .returning();
  return { workout: workout!, set: set! };
}

async function writeStoredStrength(
  userId: string,
  tier: "apprentice" | "apex",
  options: { exercise?: string; peak?: boolean; setId?: string; lastTrainedAt?: Date | null; lp?: number } = {},
) {
  const exercise = options.exercise ?? exerciseId;
  const division = tier === "apex" ? 1 : 3;
  const peak = options.peak ?? true;
  await db.insert(ranks).values({
    userId,
    exerciseId: exercise,
    tier,
    division,
    lp: options.lp ?? 40,
    e1rm: 100,
    trust: "real",
    computedAt: daysAgo(1),
    lastTrainedAt: options.lastTrainedAt === undefined ? daysAgo(1) : options.lastTrainedAt,
    peakTier: peak ? tier : null,
    peakDivision: peak ? division : null,
    peakLp: peak ? 40 : null,
    peakE1rm: peak ? 100 : null,
    peakAchievedAt: peak ? daysAgo(1) : null,
  });
  await db.insert(rankEvents).values({ userId, exerciseId: exercise, tier, division, occurredAt: daysAgo(1) });
  await db.insert(prs).values({
    userId,
    exerciseId: exercise,
    kind: "e1rm",
    value: 100,
    setId: options.setId ?? null,
    achievedAt: daysAgo(1),
  });
}

const rowsOf = async (userId: string) => ({
  ranks: await db.select().from(ranks).where(eq(ranks.userId, userId)),
  prs: await db.select().from(prs).where(eq(prs.userId, userId)),
  events: await db.select().from(rankEvents).where(eq(rankEvents.userId, userId)),
  runRanks: await db.select().from(runRanks).where(eq(runRanks.userId, userId)),
  runPrs: await db.select().from(runPrs).where(eq(runPrs.userId, userId)),
  runEvents: await db.select().from(runRankEvents).where(eq(runRankEvents.userId, userId)),
  workouts: await db.select().from(workouts).where(eq(workouts.userId, userId)).orderBy(workouts.clientId),
  runs: await db.select().from(runs).where(eq(runs.userId, userId)).orderBy(runs.clientId),
});

const everything = async () => ({
  owner: await rowsOf(OWNER_USER_ID),
  meta: (await db.select().from(appMeta)).filter((m) => m.key !== RULES_VERSION_KEY),
});

describe("rebuildAllHistory", () => {
  it("takes a backup before it changes data", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });

    const outcome = await run({ backup: backupInChild });

    expect(outcome.status).toBe("done");
    expect(backups()).toHaveLength(1);
    const copy = createDb(join(dir, "backups", backups()[0]!));
    try {
      // The copy holds the state from before: the false Apex rank.
      const before = await copy.select().from(ranks);
      expect(before.map((r) => r.tier)).toEqual(["apex"]);
      expect(await copy.select().from(appMeta).where(eq(appMeta.key, RULES_VERSION_KEY))).toEqual([]);
    } finally {
      copy.$client.close();
    }
    expect((await db.select().from(ranks))[0]!.tier).not.toBe("apex");
  });

  it("logs the backup path and the completion line at warn level", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });

    await run({ backup: backupInChild });

    const warned = vi.mocked(log.warn).mock.calls.map(([, message]) => message);
    expect(warned).toContain("backed up the database before recalculating stored history");
    expect(warned).toContain("recalculated stored ranks, records and consistency bonuses");
    const infoMessages = vi.mocked(log.info).mock.calls.map(([, message]) => message);
    expect(infoMessages).not.toContain("recalculated stored ranks, records and consistency bonuses");
  });

  it("changes no row and keeps the old version when the backup fails", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    const before = await everything();

    const outcome = await run({ dbPath: join(dir, "missing.db") });

    expect(outcome.status).toBe("backup_failed");
    expect(await everything()).toEqual(before);
    expect(await version()).toBeUndefined();
    expect(log.error).toHaveBeenCalled();
    // The next start tries again.
    expect((await run()).status).toBe("done");
  });

  it("marks the version only after every step succeeded, and tries again after a failure", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    const failing = vi.fn(() => {
      throw new Error("boom");
    });

    const outcome = await run({ rebuilders: { exercise: failing } });

    expect(outcome.status).toBe("failed");
    expect(failing).toHaveBeenCalled();
    expect(await version()).toBeUndefined();
    expect(await db.select().from(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY))).toEqual([]);
    expect((await run()).status).toBe("done");
    expect(await version()).toBe("2");
  });

  it("second run changes nothing", async () => {
    const { set } = await logSet(60, { daysAgo: 3, bonus: 500 });
    await logSet(80, { daysAgo: 2, bonus: 500 });
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });

    await run();
    const afterFirst = await everything();
    const backupsAfterFirst = backups();
    const again = await run({ force: true });

    expect(again.status).toBe("done");
    expect(await everything()).toEqual(afterFirst);
    expect(backups().length).toBe(backupsAfterFirst.length + 1);
  });

  it("marks a new install without a backup", async () => {
    expect((await run()).status).toBe("current");
    expect(backups()).toEqual([]);
    expect(await version()).toBe("2");
  });

  it("does nothing once the version is stored", async () => {
    await logSet(60);
    await run();
    const second = await run();
    expect(second).toEqual({ status: "current" });
    expect(backups()).toHaveLength(1);
  });

  it("removes false Apex ranks from the seeded fixture", async () => {
    await logSet(60, { daysAgo: 3 });
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });

    await run();

    const rank = (await db.select().from(ranks))[0]!;
    expect(rank.tier).toBe("apprentice");
    expect(rank.peakTier).toBe("apprentice");
    expect((await db.select().from(rankEvents)).map((e) => e.tier)).toEqual(["apprentice"]);
    // The stored record of 100 had no set behind it. The set's own record replaces it.
    const records = await db.select().from(prs);
    expect(records.every((p) => p.value < 100)).toBe(true);
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((p) => p.setId != null)).toBe(true);
  });

  it("keeps a correct PR", async () => {
    const { set } = await logSet(60);
    await run();
    const [pr] = await db.select().from(prs);
    expect(pr!.setId).toBe(set.id);
    const kept = { id: pr!.id, value: pr!.value };

    await run({ force: true });

    const [again] = await db.select().from(prs);
    expect(again).toMatchObject(kept);
  });

  it("removes stored rows of an exercise that has no history left", async () => {
    await writeStoredStrength(OWNER_USER_ID, "apex");
    await run();
    const rows = await rowsOf(OWNER_USER_ID);
    expect([rows.ranks, rows.prs, rows.events]).toEqual([[], [], []]);
  });

  it("does not count the sets of a cancelled workout", async () => {
    await logSet(200, { finished: false });
    await writeStoredStrength(OWNER_USER_ID, "apex");

    await run();

    const rows = await rowsOf(OWNER_USER_ID);
    expect([rows.ranks, rows.prs, rows.events]).toEqual([[], [], []]);
  });

  it("fixes each user from that user's own history", async () => {
    const other = await insertTestUser(db);
    const mine = await logSet(60);
    const theirs = await logSet(80, { userId: other.id });
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: mine.set.id });
    await writeStoredStrength(other.id, "apprentice", { setId: theirs.set.id });
    const otherRuns = await rowsOf(other.id);

    await run();

    const owner = await rowsOf(OWNER_USER_ID);
    const member = await rowsOf(other.id);
    expect(owner.ranks[0]!.tier).toBe("apprentice");
    expect(owner.prs.map((p) => p.setId)).toEqual([mine.set.id]);
    expect(member.prs.map((p) => p.setId)).toEqual([theirs.set.id]);
    expect(member.ranks).toHaveLength(1);
    expect(member.runRanks).toEqual(otherRuns.runRanks);
  });

  it("reads a legacy row with stored decay once, without baking more decay in", async () => {
    const trained = daysAgo(40);
    await logSet(60, { daysAgo: 41 });
    await logSet(60, { daysAgo: 40 });
    await db.insert(ranks).values({
      userId: OWNER_USER_ID,
      exerciseId,
      tier: "apprentice",
      division: 3,
      lp: 12,
      e1rm: 70,
      trust: "real",
      computedAt: daysAgo(1),
      lastTrainedAt: null,
      peakTier: "apprentice",
      peakDivision: 3,
      peakLp: 80,
      peakE1rm: 70,
      peakAchievedAt: trained,
    });

    await run();
    const first = (await db.select().from(ranks))[0]!;
    await run({ force: true });
    const second = (await db.select().from(ranks))[0]!;

    expect(Math.abs(first.lastTrainedAt!.getTime() - trained.getTime())).toBeLessThan(60_000);
    expect(first.peakLp).toBeGreaterThan(0);
    expect(second).toEqual(first);
  });

  it("removes the rank and records of a run under 1287 m and keeps its stored distance", async () => {
    const startedAt = daysAgo(2);
    const [short] = await db
      .insert(runs)
      .values({
        userId: OWNER_USER_ID,
        source: "gpx",
        startedAt,
        distanceM: 800,
        durationS: 200,
        avgPaceSPerKm: 250,
        clientId: "short",
        plausibilityMultiplier: 1,
      })
      .returning();
    await db.insert(runRanks).values({
      userId: OWNER_USER_ID,
      activityType: "run",
      category: "mile",
      tier: "athlete",
      division: 3,
      lp: 10,
      bestSpeedMps: 4,
      trust: "real",
      computedAt: startedAt,
      lastTrainedAt: startedAt,
      peakTier: "athlete",
      peakDivision: 3,
      peakLp: 10,
      peakSpeedMps: 4,
      peakAchievedAt: startedAt,
    });
    await db.insert(runPrs).values({ userId: OWNER_USER_ID, activityType: "run", category: "mile", kind: "speed", value: 4, runId: short!.id, achievedAt: startedAt });
    await db.insert(runRankEvents).values({ userId: OWNER_USER_ID, activityType: "run", category: "mile", tier: "athlete", division: 3, occurredAt: startedAt });

    await run();

    const rows = await rowsOf(OWNER_USER_ID);
    expect([rows.runRanks, rows.runPrs, rows.runEvents]).toEqual([[], [], []]);
    expect(rows.runs).toHaveLength(1);
    expect(rows.runs[0]!.distanceM).toBe(800);
    expect(rows.runs[0]!.durationS).toBe(200);
  });

  it("recalculates the consistency bonus of finished workouts only, per user", async () => {
    const other = await insertTestUser(db);
    const days = [6, 5, 4];
    const mine = [];
    for (const d of days) {
      const w = await logSet(60, { daysAgo: d, bonus: 9999 });
      mine.push(w.workout);
      await db.insert(streaks).values({ userId: OWNER_USER_ID, date: w.workout.endedAt!.toISOString().slice(0, 10), kind: "workout" });
    }
    const open = await logSet(60, { finished: false });
    const theirs = await logSet(60, { userId: other.id, daysAgo: 1, bonus: 7 });

    await run();

    const stored = await db.select().from(workouts).orderBy(workouts.clientId);
    const byId = new Map(stored.map((w) => [w.id, w]));
    const dates = new Set((await db.select().from(streaks).where(eq(streaks.userId, OWNER_USER_ID))).map((s) => s.date));
    for (const w of mine) {
      const day = w.endedAt!.toISOString().slice(0, 10);
      const expected = computeConsistencyBonus(computeStreak(dates, new Date(`${day}T12:00:00Z`), undefined).streak);
      expect(byId.get(w.id)!.consistencyBonusXp).toBe(expected);
    }
    expect(byId.get(open.workout.id)!.consistencyBonusXp).toBeNull();
    expect(byId.get(theirs.workout.id)!.consistencyBonusXp).toBe(computeConsistencyBonus(1));
  });

  it("does not run twice at once, and the lease of a crashed run expires", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    const before = await everything();
    await db.insert(appMeta).values({ key: REBUILD_CLAIM_KEY, value: `someone-else|${Date.now() + 60_000}` });

    expect(await run()).toMatchObject({ status: "busy" });
    expect(await everything()).toMatchObject({ owner: before.owner });
    expect(backups()).toEqual([]);

    await db.update(appMeta).set({ value: `someone-else|${Date.now() - 1}` }).where(eq(appMeta.key, REBUILD_CLAIM_KEY));
    expect((await run()).status).toBe("done");
    expect(await db.select().from(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY))).toEqual([]);
  });

  it("stops a step when another process took the lease", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    const takeOver = vi.fn((...args: Parameters<typeof rebuildExerciseInTransaction>) => {
      db.update(appMeta)
        .set({ value: `thief|${Date.now() + 60_000}` })
        .where(eq(appMeta.key, REBUILD_CLAIM_KEY))
        .run();
      return rebuildExerciseInTransaction(...args);
    });

    const outcome = await run({ rebuilders: { exercise: takeOver } });

    // The first step finished under our lease. The thief's lease stops every later step and the mark.
    expect(outcome.status).toBe("failed");
    expect(await version()).toBeUndefined();
    const lease = (await db.select().from(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY)))[0];
    expect(lease?.value?.startsWith("thief|")).toBe(true);
  });

  it("gives the event loop a turn between steps", async () => {
    await logSet(60);
    await logSet(60, { daysAgo: 1 });
    const pause = vi.fn(async () => {});

    await run({ yieldToEventLoop: pause });

    expect(pause.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("never throws", async () => {
    db.$client.close();
    await expect(run()).resolves.toMatchObject({ status: "failed" });
    db = createDb(dbPath);
  });
});

describe("rebuildAllHistory, fix round 1", () => {
  it("keeps the event loop free while it copies a large database", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    db.$client.exec("CREATE TABLE ballast (x BLOB)");
    const insert = db.$client.prepare("INSERT INTO ballast VALUES (zeroblob(?))");
    for (let i = 0; i < 300; i++) insert.run(1024 * 1024);
    db.$client.pragma("wal_checkpoint(TRUNCATE)");

    let last = performance.now();
    let longestGap = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
    }, 5);
    const outcome = await run({ backup: backupInChild });
    clearInterval(timer);

    expect(outcome.status).toBe("done");
    expect(backups()).toHaveLength(1);
    expect(longestGap).toBeLessThan(150);
  }, 120_000);

  it("removes a copy that fails its check and changes nothing", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    const before = await everything();
    const broken = vi.fn(async (_source: string, target: string) => {
      writeFileSync(target, "not a database");
      throw new Error("integrity check failed");
    });

    const outcome = await run({ backup: broken });

    expect(outcome.status).toBe("backup_failed");
    expect(backups()).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  it("does not mark the version while the catalog update failed or never ran", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    const before = await everything();

    await db.update(appMeta).set({ value: "0" }).where(eq(appMeta.key, CATALOG_CURRENT_KEY));
    expect((await run()).status).toBe("catalog_pending");
    await db.delete(appMeta).where(eq(appMeta.key, CATALOG_CURRENT_KEY));
    expect((await run()).status).toBe("catalog_pending");

    expect(backups()).toEqual([]);
    expect(await version()).toBeUndefined();
    expect((await everything()).owner).toEqual(before.owner);
    // An operator who recalculates by hand may go on.
    expect((await run({ force: true })).status).toBe("done");
  });

  it("a new install is marked even when the catalog has not run", async () => {
    await db.delete(appMeta).where(eq(appMeta.key, CATALOG_CURRENT_KEY));
    expect((await run()).status).toBe("current");
    expect(await version()).toBe("2");
  });

  it("counts history without thresholds as a failed step", async () => {
    // Standards exist for the female population only, and this user is male.
    const half = (await insertTestExercise(db)).id;
    await db.insert(standards).values({ exerciseId: half, sex: "female", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" });
    await logSet(60, { exercise: half });

    expect((await run()).status).toBe("failed");
    expect(await version()).toBeUndefined();
  });

  it("does not fail for an exercise that has no standards at all", async () => {
    const plank = (await insertTestExercise(db)).id;
    await logSet(60, { exercise: plank });
    expect((await run()).status).toBe("done");
  });

  it("counts runs without thresholds as a failed step", async () => {
    await db.delete(runStandards);
    const startedAt = daysAgo(2);
    await db.insert(runs).values({ userId: OWNER_USER_ID, source: "gpx", startedAt, distanceM: 5000, durationS: 1500, avgPaceSPerKm: 300, clientId: "r1", plausibilityMultiplier: 1 });
    await db.insert(runPoints).values({ runId: (await db.select().from(runs))[0]!.id, idx: 0, t: startedAt, lat: 52, lon: 13 });

    expect((await run()).status).toBe("failed");
    expect(await version()).toBeUndefined();
  });

  it("keeps the first copy and the latest two, and never touches other names", async () => {
    await logSet(60);
    const folder = join(dir, "backups");
    mkdirSync(folder, { recursive: true });
    const names = [1, 2, 3, 4, 5].map((n) => `liftr-before-recalculation-2026-01-0${n}T00-00-00.000Z.db`);
    const header = "SQLite format 3 ".padEnd(100, "x");
    for (const name of names) writeFileSync(join(folder, name), header);
    for (const name of ["liftr-before-repair-x.db", "pre-migration-1.db", "liftr-2026.db"]) writeFileSync(join(folder, name), "x");

    await run();

    const left = backups().sort();
    expect(left).toContain("liftr-before-repair-x.db");
    expect(left).toContain("pre-migration-1.db");
    expect(left).toContain("liftr-2026.db");
    const kept = left.filter((n) => n.startsWith("liftr-before-recalculation-"));
    expect(kept).toHaveLength(4);
    expect(kept[0]).toBe(names[0]);
    expect(kept).toContain(names[3]);
    expect(kept).toContain(names[4]);
    expect(kept).not.toContain(names[1]);
  });

  it("reports when to retry while another run holds the lease, and retries once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const { set } = await logSet(60);
      await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
      await db.insert(appMeta).values({ key: REBUILD_CLAIM_KEY, value: `crashed|${Date.now() + 2000}` });

      const first = await rebuildAllHistory(db, { dbPath, log });
      expect(first.status).toBe("busy");
      expect(first.status === "busy" && first.retryAfterMs).toBeGreaterThan(1000);

      const finished = rebuildAllHistoryWithRetry(db, { dbPath, log });
      await vi.advanceTimersByTimeAsync(3000);
      expect((await finished).status).toBe("done");
      expect(await version()).toBe("2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the lease on a stop signal and runs no further step", async () => {
    await logSet(60);
    await logSet(60, { daysAgo: 1 });
    const other = (await insertTestExercise(db)).id;
    await logSet(60, { exercise: other });
    const stop = vi.fn((...args: Parameters<typeof rebuildExerciseInTransaction>) => {
      rebuildExerciseInTransaction(...args);
      releaseHistoryRebuildLease();
    });

    const outcome = await run({ rebuilders: { exercise: stop } });

    expect(outcome.status).toBe("failed");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await db.select().from(appMeta).where(eq(appMeta.key, REBUILD_CLAIM_KEY))).toEqual([]);
    expect(await version()).toBeUndefined();
  });

  it("uses exit code 0 for a current install", () => {
    expect(exitCodeFor({ status: "current" })).toBe(0);
    expect(exitCodeFor({ status: "done", steps: 1, backupPath: "x", bonusesChanged: 0 })).toBe(0);
    expect(exitCodeFor({ status: "busy", retryAfterMs: 1 })).toBe(1);
    expect(exitCodeFor({ status: "catalog_pending" })).toBe(1);
  });

  it("leaves a NULL consistency bonus NULL", async () => {
    const w = await logSet(60, { bonus: null });
    await run();
    const [row] = await db.select().from(workouts).where(eq(workouts.id, w.workout.id));
    expect(row!.consistencyBonusXp).toBeNull();
  });

  it("asserts the stored band of a legacy row with stored decay", async () => {
    await logSet(60, { daysAgo: 41 });
    await logSet(60, { daysAgo: 40 });
    await db.insert(ranks).values({
      userId: OWNER_USER_ID, exerciseId, tier: "apprentice", division: 3, lp: 12, e1rm: 70, trust: "real",
      computedAt: daysAgo(1), lastTrainedAt: null,
      peakTier: "apprentice", peakDivision: 3, peakLp: 80, peakE1rm: 70, peakAchievedAt: daysAgo(40),
    });

    await run();

    const row = (await db.select().from(ranks))[0]!;
    // The stored band already held decay and is below the replayed peak, so it stays as it is.
    // The rebuild adds no decay of its own, and the read applies the curve of the peak at most once.
    expect([row.tier, row.division, row.lp]).toEqual(["apprentice", 3, 12]);
    expect(row.peakLp).toBeCloseTo(72.22, 1);
    expect(Math.abs(row.lastTrainedAt!.getTime() - daysAgo(40).getTime())).toBeLessThan(60_000);
    const shown = bandOn(row, new Date());
    expect(shown.lp).toBeLessThanOrEqual(12);
    expect(bandOn(row, new Date())).toEqual(shown);
  });

  it("does not value one user's sets at another user's bodyweight", async () => {
    const other = await insertTestUser(db);
    await db.insert(bodyweightLogs).values({ userId: other.id, date: daysAgo(30).toISOString().slice(0, 10), weightKg: 40 });
    const mine = await logSet(60, { daysAgo: 3 });
    await logSet(60, { daysAgo: 2 });
    const theirs = await logSet(60, { userId: other.id, daysAgo: 3 });
    await logSet(60, { userId: other.id, daysAgo: 2 });

    await run();

    const mineRank = (await db.select().from(ranks).where(eq(ranks.userId, OWNER_USER_ID)))[0]!;
    const theirRank = (await db.select().from(ranks).where(eq(ranks.userId, other.id)))[0]!;
    expect(mine.set.id).toBeDefined();
    expect(theirs.set.id).toBeDefined();
    // 60 kg for 5 reps at 40 kg of bodyweight is a far higher ratio than at the default weight.
    expect(theirRank.e1rm).toBeGreaterThanOrEqual(mineRank.e1rm);
    expect(mineRank.tier).toBe("apprentice");
    expect(theirRank.tier).toBe("athlete");
  });
});

describe("the day that a consistency bonus counts for", () => {
  const dayOf = (d: Date) => d.toISOString().slice(0, 10);
  const bonusOf = async (id: string) => (await db.select().from(workouts).where(eq(workouts.id, id)))[0]!.consistencyBonusXp;

  /** A workout that ended at `utc`, credited to the streak day `credited` (the device day). */
  async function credited(utc: string, credited: string, userId = OWNER_USER_ID) {
    const at = new Date(`${utc}Z`);
    const n = ++counter;
    const [w] = await db
      .insert(workouts)
      .values({ userId, clientId: `d-${n}`, startedAt: at, endedAt: at, pausedSeconds: 0, plausibilityMultiplier: 1, consistencyBonusXp: 1 })
      .returning();
    await db.insert(streaks).values({ userId, date: credited, kind: "workout" });
    return w!;
  }

  /** The bonus the finish gave on `day`, with the user's streak dates. */
  const expected = (dates: string[], day: string) =>
    computeConsistencyBonus(computeStreak(new Set(dates), new Date(`${day}T12:00:00Z`), undefined).streak);

  it("follows a user in UTC+10 who trains on adjacent days", async () => {
    // 08:00 local = 22:00 UTC of the day before.
    const dates = ["2026-03-02", "2026-03-03", "2026-03-04"];
    const w = [
      await credited("2026-03-01T22:00:00.000", dates[0]!),
      await credited("2026-03-02T22:00:00.000", dates[1]!),
      await credited("2026-03-03T22:00:00.000", dates[2]!),
    ];
    await run();
    for (const [i, workout] of w.entries()) expect(await bonusOf(workout.id)).toBe(expected(dates, dates[i]!));
  });

  it("follows a user in UTC-5 who trains on adjacent days", async () => {
    // 20:00 local = 01:00 UTC of the next day.
    const dates = ["2026-03-02", "2026-03-03", "2026-03-04"];
    const w = [
      await credited("2026-03-03T01:00:00.000", dates[0]!),
      await credited("2026-03-04T01:00:00.000", dates[1]!),
      await credited("2026-03-05T01:00:00.000", dates[2]!),
    ];
    await run();
    for (const [i, workout] of w.entries()) expect(await bonusOf(workout.id)).toBe(expected(dates, dates[i]!));
  });

  it("does not let one user's days decide another's", async () => {
    const other = await insertTestUser(db);
    const mine = await credited("2026-03-01T22:00:00.000", "2026-03-02");
    const theirs = await credited("2026-03-02T01:00:00.000", "2026-03-01", other.id);
    await run();
    expect(await bonusOf(mine.id)).toBe(expected(["2026-03-02"], "2026-03-02"));
    expect(await bonusOf(theirs.id)).toBe(expected(["2026-03-01"], "2026-03-01"));
    expect(dayOf(new Date())).toBeTruthy();
  });
});

describe("stored consistency bonuses that the live finish produced", () => {
  const stamp = (d: Date) => d.toISOString().slice(0, 10);

  /**
   * Finishes workouts as the live path does: each one credits its local day, and stores the bonus for
   * the streak as of that day. `sessions` gives the local day (0 = first) and the UTC offset in hours
   * with the local hour.
   */
  async function liveFinishes(offsetHours: number, sessions: { day: number; hour: number }[], userId = OWNER_USER_ID) {
    const first = Date.UTC(2026, 2, 1);
    const stored: { id: string; bonus: number }[] = [];
    const localDays = new Set<string>();
    for (const { day, hour } of sessions) {
      const local = first + day * DAY_MS;
      const endedAt = new Date(local + hour * 3600_000 - offsetHours * 3600_000);
      const creditedDay = stamp(new Date(local));
      localDays.add(creditedDay);
      await db.insert(streaks).values({ userId, date: creditedDay, kind: "workout" }).onConflictDoNothing();
      const bonus = computeConsistencyBonus(
        computeStreak(new Set(localDays), new Date(`${creditedDay}T12:00:00Z`), undefined).streak,
      );
      const n = ++counter;
      const [w] = await db
        .insert(workouts)
        .values({ userId, clientId: `live-${n}`, startedAt: endedAt, endedAt, pausedSeconds: 0, plausibilityMultiplier: 1, consistencyBonusXp: bonus })
        .returning();
      stored.push({ id: w!.id, bonus });
    }
    return stored;
  }

  const bonuses = async () =>
    new Map((await db.select().from(workouts)).map((w) => [w.id, w.consistencyBonusXp] as const));

  const daily = (hours: number[]) =>
    Array.from({ length: 20 }, (_, day) => ({ day, hour: hours[day % hours.length]! }));

  it.each([
    ["UTC+10, alternating 06:00 and 20:00", 10, daily([6, 20])],
    ["UTC-5, alternating 09:00 and 21:00", -5, daily([9, 21])],
    ["UTC+10, two sessions per local day", 10, daily([6]).flatMap((s) => [s, { ...s, hour: 20 }])],
    ["UTC-5, two sessions per local day", -5, daily([9]).flatMap((s) => [s, { ...s, hour: 21 }])],
  ])("changes nothing for %s", async (_name, offset, sessions) => {
    const stored = await liveFinishes(offset, sessions);

    await run();

    const now = await bonuses();
    for (const { id, bonus } of stored) expect(now.get(id)).toBe(bonus);
  });

  it("still fixes a stored value that no candidate day explains", async () => {
    const stored = await liveFinishes(10, daily([6, 20]));
    const damaged = stored[7]!;
    await db.update(workouts).set({ consistencyBonusXp: 9999 }).where(eq(workouts.id, damaged.id));

    await run();

    const now = await bonuses();
    expect(now.get(damaged.id)).not.toBe(9999);
    for (const { id, bonus } of stored.filter((s) => s.id !== damaged.id)) expect(now.get(id)).toBe(bonus);
  });
});

// Each test here starts the real child process. 30 s covers its start on a loaded machine.
describe("a copy of the database that cannot finish", { timeout: 30_000 }, () => {
  it("is killed after its timeout and leaves no copy", async () => {
    db.$client.exec("CREATE TABLE ballast (x BLOB)");
    const insert = db.$client.prepare("INSERT INTO ballast VALUES (zeroblob(?))");
    for (let i = 0; i < 100; i++) insert.run(1024 * 1024);
    db.$client.pragma("wal_checkpoint(TRUNCATE)");
    const target = join(dir, "backups", "late.db");

    await expect(backupInChild(dbPath, target, { timeoutMs: 1 })).rejects.toThrow(/timed out/);

    expect(existsSync(target)).toBe(false);
    expect(existsSync(`${target}.partial`)).toBe(false);
  });

  it("reports backup_failed without a change when the copy times out", async () => {
    const { set } = await logSet(60);
    await writeStoredStrength(OWNER_USER_ID, "apex", { setId: set.id });
    const before = await everything();

    const outcome = await run({ backup: (source, target) => backupInChild(source, target, { timeoutMs: 1 }) });

    expect(outcome.status).toBe("backup_failed");
    expect(await everything()).toEqual(before);
    expect(await version()).toBeUndefined();
  });

  it("writes the copy under its final name only after it was checked", async () => {
    await logSet(60);
    const target = join(dir, "backups", "copy.db");
    await backupInChild(dbPath, target);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(`${target}.partial`)).toBe(false);
  });

  it("never keeps a partial file or a damaged file as the first copy", async () => {
    await logSet(60);
    const folder = join(dir, "backups");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "liftr-before-recalculation-2026-01-01T00-00-00.000Z.db.partial"), "half");
    writeFileSync(join(folder, "liftr-before-recalculation-2026-01-02T00-00-00.000Z.db"), "");
    writeFileSync(join(folder, "liftr-before-recalculation-2026-01-03T00-00-00.000Z.db"), "not a database at all");
    const good = join(folder, "liftr-before-recalculation-2026-01-04T00-00-00.000Z.db");
    await backupInChild(dbPath, good);

    await run({ backup: backupInChild });

    const left = backups().filter((n) => n.startsWith("liftr-before-recalculation-")).sort();
    expect(left).not.toContain("liftr-before-recalculation-2026-01-02T00-00-00.000Z.db");
    expect(left).not.toContain("liftr-before-recalculation-2026-01-03T00-00-00.000Z.db");
    expect(left.some((n) => n.endsWith(".partial"))).toBe(false);
    expect(left[0]).toBe("liftr-before-recalculation-2026-01-04T00-00-00.000Z.db");
  });
});

describe("an exercise rebuild inside a larger transaction", () => {
  it("leaves rows of another exercise alone", async () => {
    const other = (await insertTestExercise(db)).id;
    const kept = await logSet(60, { exercise: other });
    await writeStoredStrength(OWNER_USER_ID, "apprentice", { exercise: other, setId: kept.set.id });
    const before = await db.select().from(ranks).where(and(eq(ranks.userId, OWNER_USER_ID), eq(ranks.exerciseId, other)));

    db.transaction((tx) => rebuildExerciseInTransaction(tx, OWNER_USER_ID, exerciseId), { behavior: "immediate" });

    expect(await db.select().from(ranks).where(and(eq(ranks.userId, OWNER_USER_ID), eq(ranks.exerciseId, other)))).toEqual(before);
  });
});
