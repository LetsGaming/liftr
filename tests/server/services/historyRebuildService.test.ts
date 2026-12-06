import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appMeta,
  createDb,
  OWNER_USER_ID,
  prs,
  rankEvents,
  ranks,
  runMigrations,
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
  rebuildAllHistory,
  type RebuildLog,
} from "~server/services/historyRebuildService.js";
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
const run = (extra: Partial<Parameters<typeof rebuildAllHistory>[1]> = {}) =>
  rebuildAllHistory(db, { dbPath, log, ...extra });
const version = async () => (await db.select().from(appMeta).where(eq(appMeta.key, RULES_VERSION_KEY)))[0]?.value;

beforeEach(async () => {
  vi.mocked(log.info).mockClear();
  vi.mocked(log.warn).mockClear();
  vi.mocked(log.error).mockClear();
  dir = mkdtempSync(join(tmpdir(), "liftr-rebuild-all-"));
  dbPath = join(dir, "liftr.db");
  db = createDb(dbPath);
  runMigrations(db);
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

    const outcome = await run();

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

    expect(Math.abs(first.lastTrainedAt!.getTime() - trained.getTime())).toBeLessThan(1000);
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

    expect(await run()).toEqual({ status: "busy" });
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
