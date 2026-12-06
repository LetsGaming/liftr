import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OWNER_USER_ID,
  ranks,
  runPoints,
  runRanks,
  runs,
  runStandards,
  sets,
  standards,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";
import { computeCurrentBand, ordinal, type Tier } from "@liftr/shared";
import { registerOverallRankRoutes } from "~server/routes/overallRank.js";
import { registerRankRoutes } from "~server/routes/ranks.js";
import { registerRunRankRoutes } from "~server/routes/runRanks.js";
import { registerOverallRunnerRankRoutes } from "~server/routes/runOverallRank.js";
import { backfillRankTrainingDates } from "~server/services/rankTrainingDates.js";
import { rebuildExercise, recomputeRankForExercise } from "~server/services/rankService.js";
import { rebuildRunBucket, recomputeRunRank } from "~server/services/runRankService.js";
import { createTestApp } from "../helpers/testApp.js";
import { insertTestExercise } from "../helpers/testDb.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const START = new Date("2026-03-02T12:00:00Z");
const EIGHT_WEEKS = 56;

let app: Awaited<ReturnType<typeof createTestApp>>["app"];
let db: LiftrDb;
let exerciseId: string;
let counter = 0;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  ({ app, db } = await createTestApp());
  registerRankRoutes(app, db);
  registerOverallRankRoutes(app, db);
  registerRunRankRoutes(app, db);
  registerOverallRunnerRankRoutes(app, db);
  exerciseId = (await insertTestExercise(db)).id;
  await db.insert(standards).values(
    (
      [
        ["apprentice", 3, 0.5],
        ["athlete", 3, 1.1],
        ["athlete", 2, 1.3],
        ["athlete", 1, 1.5],
        ["lifter", 3, 2],
      ] as const
    ).map(([tier, division, threshold]) => ({
      exerciseId,
      sex: "male" as const,
      metric: "load_ratio" as const,
      tier,
      division,
      threshold,
      trust: "real" as const,
    })),
  );
  await db.insert(runStandards).values([
    { category: "5k", sex: "male", tier: "apprentice", division: 4, threshold: 2.5, trust: "real" },
    { category: "5k", sex: "male", tier: "apprentice", division: 3, threshold: 3.0, trust: "real" },
    { category: "5k", sex: "male", tier: "athlete", division: 3, threshold: 4.5, trust: "real" },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

const passDays = (days: number) => vi.setSystemTime(Date.now() + days * DAY_MS);

async function logWorkout(weightKg: number, options: { finished?: boolean } = {}) {
  const at = new Date();
  const n = ++counter;
  const [workout] = await db
    .insert(workouts)
    .values({ userId: OWNER_USER_ID, clientId: `w-${n}`, startedAt: at, endedAt: options.finished === false ? null : at, pausedSeconds: 0 })
    .returning();
  const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId, orderIndex: 0 }).returning();
  await db.insert(sets).values({
    userId: OWNER_USER_ID,
    workoutExerciseId: we!.id,
    setIndex: 0,
    weightKg,
    reps: 8,
    kind: "normal",
    isWarmup: false,
    loggedAt: at,
    clientId: `s-${n}`,
  });
}

async function train(weightKg = 90) {
  await logWorkout(weightKg);
  return (await recomputeRankForExercise(db, OWNER_USER_ID, exerciseId))!;
}

/** Two sessions on two days, so the peak is corroborated: athlete I. */
async function establishPeak() {
  await train();
  passDays(1);
  await train();
}

async function logRun(durationS = 1500) {
  const n = ++counter;
  const [run] = await db
    .insert(runs)
    .values({
      userId: OWNER_USER_ID,
      clientId: `r-${n}`,
      source: "gpx",
      activityType: "run",
      startedAt: new Date(),
      distanceM: 5000,
      durationS,
      avgPaceSPerKm: durationS / 5,
    })
    .returning();
  await db.insert(runPoints).values({ runId: run!.id, idx: 0, lat: 0, lon: 0, t: new Date() });
  return (await recomputeRunRank(db, OWNER_USER_ID, "5k", "run"))!;
}

type Band = { tier: Tier; division: number; lp: number };

const position = (band: Band) => ordinal(band.tier, band.division) * 100 + band.lp;

const get = async (url: string) => (await app.inject({ method: "GET", url })).json();

const readRank = async () => (await get("/api/ranks"))[0];
const readRunRank = async () => (await get("/api/runs/ranks"))[0];

const storedRank = async () => (await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, exerciseId) }))!;

function peakOf(row: { peakTier: Tier | null; peakDivision: number | null; peakLp: number | null }): Band {
  return { tier: row.peakTier!, division: row.peakDivision!, lp: row.peakLp! };
}

describe("rank decay on read", () => {
  it("an exercise idle 8 weeks reads below peak", async () => {
    await establishPeak();
    const fresh = await readRank();
    const before = await storedRank();

    passDays(EIGHT_WEEKS);
    const idle = await readRank();

    expect(position(idle)).toBeLessThan(position(fresh));
    expect(position(idle)).toBeCloseTo(position(computeCurrentBand(peakOf(before), EIGHT_WEEKS)), 6);
    expect(idle).toMatchObject({ peakTier: fresh.peakTier, peakDivision: fresh.peakDivision });
    // A read stores nothing.
    expect(await storedRank()).toEqual(before);
  });

  it("does not move within the grace period", async () => {
    await establishPeak();
    const fresh = await readRank();

    passDays(21);

    expect(await readRank()).toEqual(fresh);
  });

  it("gives the next target of the decayed band", async () => {
    await establishPeak();
    const fresh = await readRank();

    passDays(200);
    const idle = await readRank();

    expect(idle).toMatchObject({ tier: "athlete", division: 3, lp: 0 });
    expect(idle.nextTargetWeightKg).toBeLessThan(fresh.nextTargetWeightKg);
    expect(idle.nextTargetReps).toBe(fresh.nextTargetReps);
  });

  it("the next session climbs from the decayed value", async () => {
    await establishPeak();
    passDays(EIGHT_WEEKS);
    const idle = await readRank();

    const verdict = await train();
    const after = await readRank();
    const peak = peakOf(await storedRank());

    expect(verdict.prevLp).toBeCloseTo(idle.lp, 6);
    expect(position(after)).toBeGreaterThan(position(idle));
    expect(position(after)).toBeLessThan(position(peak));
    expect(position(verdict as Band)).toBeCloseTo(position(after), 6);
  });

  it("a recompute without a new session neither climbs nor snaps back, and applies decay once", async () => {
    await establishPeak();
    passDays(EIGHT_WEEKS);
    const idle = await readRank();

    const verdict = await recomputeRankForExercise(db, OWNER_USER_ID, exerciseId);

    expect(await readRank()).toEqual(idle);
    expect(position(verdict as Band)).toBeCloseTo(position(idle), 6);

    await train();
    const climbing = await readRank();
    passDays(3);
    await recomputeRankForExercise(db, OWNER_USER_ID, exerciseId);

    expect(await readRank()).toEqual(climbing);
  });

  it("sets of a workout that is not finished do not stop the decay", async () => {
    await establishPeak();
    passDays(EIGHT_WEEKS);
    const idle = await readRank();

    await logWorkout(90, { finished: false });

    expect(await readRank()).toEqual(idle);
  });

  it("a rebuild of idle history does not store the decay", async () => {
    await establishPeak();
    passDays(EIGHT_WEEKS);
    const idle = await readRank();

    await rebuildExercise(db, OWNER_USER_ID, exerciseId);
    const row = await storedRank();

    expect(position(row)).toBe(position(peakOf(row)));
    expect(await readRank()).toEqual(idle);
  });

  it("an uncorroborated rank decays once, also after a late recompute", async () => {
    await train();
    const fresh = await readRank();
    passDays(EIGHT_WEEKS);
    const expected = position(computeCurrentBand(fresh, EIGHT_WEEKS));

    expect(position(await readRank())).toBeCloseTo(expected, 6);
    await recomputeRankForExercise(db, OWNER_USER_ID, exerciseId);

    expect(position(await readRank())).toBeCloseTo(expected, 6);
    expect(position(await storedRank())).toBeCloseTo(position(fresh), 6);
  });

  it("overall rank uses decayed values", async () => {
    await establishPeak();
    const fresh = await get("/api/overall-rank");

    passDays(EIGHT_WEEKS);
    const idle = await get("/api/overall-rank");

    expect(position(idle.current)).toBeCloseTo(position(await readRank()), 6);
    expect(position(idle.current)).toBeLessThan(position(fresh.current));
    expect(idle.peak).toEqual(fresh.peak);
  });

  it("run ranks and the overall runner rank use decayed values", async () => {
    await logRun();
    passDays(1);
    await logRun();
    const fresh = await readRunRank();

    passDays(200);
    const idle = await readRunRank();
    const overall = await get("/api/runs/overall-rank");

    expect(idle).toMatchObject({ tier: "apprentice", division: 4, lp: 0, peakDivision: 3, nextTargetSpeedMps: 3.0 });
    expect(position(idle)).toBeLessThan(position(fresh));
    expect(position(overall.current)).toBeCloseTo(position(idle), 6);

    await rebuildRunBucket(db, OWNER_USER_ID, "run", "5k");
    expect(await readRunRank()).toEqual(idle);

    const verdict = await logRun();
    expect(verdict.prevLp).toBeCloseTo(0, 6);
    expect(position(await readRunRank())).toBeGreaterThan(position(idle));
    expect(position(await readRunRank())).toBeLessThan(position(fresh));
  });
});

/** Rows from before the training date was stored: the band holds the decay of its compute day. */
describe("rows without a stored training date", () => {
  async function ageRow(computedAfterDays: number, band: Band) {
    const row = await storedRank();
    await db.update(ranks).set({
      ...band,
      lastTrainedAt: null,
      computedAt: new Date(row.lastTrainedAt!.getTime() + computedAfterDays * DAY_MS),
    });
  }

  it("does not apply the stored decay a second time", async () => {
    await establishPeak();
    const peak = peakOf(await storedRank());
    await ageRow(50, computeCurrentBand(peak, 50));
    passDays(EIGHT_WEEKS);

    backfillRankTrainingDates(db);

    expect(position(await readRank())).toBeCloseTo(position(computeCurrentBand(peak, EIGHT_WEEKS)), 6);
  });

  it("takes the stored decay out of an uncorroborated band", async () => {
    await train();
    const fresh = await readRank();
    const freshRow = await storedRank();
    await ageRow(50, computeCurrentBand(fresh, 50));
    passDays(EIGHT_WEEKS);

    backfillRankTrainingDates(db);
    const row = await storedRank();

    expect(position(row)).toBeCloseTo(position(fresh), 6);
    expect(row.nextTargetWeightKg).toBe(freshRow.nextTargetWeightKg);
    expect(row.lastTrainedAt).toEqual(freshRow.lastTrainedAt);
    expect(position(await readRank())).toBeCloseTo(position(computeCurrentBand(fresh, EIGHT_WEEKS)), 6);
  });

  it("dates a run rank from the runs up to its compute day", async () => {
    await logRun();
    await db.update(runRanks).set({ lastTrainedAt: null });

    backfillRankTrainingDates(db);

    expect((await db.query.runRanks.findFirst())!.lastTrainedAt).toEqual(START);
  });

  it("a finish on such a row climbs from the decayed value", async () => {
    await establishPeak();
    const peak = peakOf(await storedRank());
    await ageRow(0, peak);
    passDays(EIGHT_WEEKS);

    const verdict = await train();

    expect(verdict.prevLp).toBeCloseTo(computeCurrentBand(peak, EIGHT_WEEKS).lp, 6);
    expect(position(await readRank())).toBeLessThan(position(peak));
  });
});

describe("which sets date a row", () => {
  const trainedAt = async () => (await storedRank()).lastTrainedAt;

  async function mixedHistory() {
    await train();
    passDays(2);
    await logWorkout(90, { finished: false });
    passDays(1);
    await train();
    passDays(4);
    await logWorkout(90, { finished: false });
  }

  it("a recompute, a rebuild and the start-up dating agree", async () => {
    await mixedHistory();
    const recomputed = await trainedAt();
    await rebuildExercise(db, OWNER_USER_ID, exerciseId);
    const rebuilt = await trainedAt();
    await db.update(ranks).set({ lastTrainedAt: null, computedAt: new Date() });
    backfillRankTrainingDates(db);

    expect(recomputed).toEqual(rebuilt);
    expect(await trainedAt()).toEqual(rebuilt);
  });

  it("sets of an open workout after the last finished one do not date the row", async () => {
    await train();
    const finishedAt = new Date();
    passDays(5);
    await logWorkout(90, { finished: false });
    await recomputeRankForExercise(db, OWNER_USER_ID, exerciseId);

    expect(await trainedAt()).toEqual(finishedAt);
  });

  it("a row without any history is dated once and left alone after that", async () => {
    await train();
    await db.delete(sets);
    await db.update(ranks).set({ lastTrainedAt: null });

    backfillRankTrainingDates(db);
    const dated = await trainedAt();
    expect(dated).toEqual((await storedRank()).computedAt);

    passDays(30);
    backfillRankTrainingDates(db);
    expect(await trainedAt()).toEqual(dated);
  });
});
