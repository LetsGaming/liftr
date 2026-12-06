import { desc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { bodyweightLogs, OWNER_USER_ID, prs, ranks, rankEvents, sets, standards, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import { ordinal, type Tier } from "@liftr/shared";
import { writeJsonSetting } from "~server/repositories/settingsRepository.js";
import { bandOn } from "~server/services/rankAlgorithm.js";
import { computeRankEventsByWeekday, getCurrentBodyweightKg, getUserSex, recomputeRankForExercise } from "~server/services/rankService.js";
import { createTestDb, insertTestExercise } from "../helpers/testDb.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

async function seedStandards(exerciseId: string, sex: "male" | "female" = "male") {
  await db.insert(standards).values([
    { exerciseId, sex, metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
    { exerciseId, sex, metric: "load_ratio", tier: "apprentice", division: 2, threshold: 0.7, trust: "real" },
    { exerciseId, sex, metric: "load_ratio", tier: "athlete", division: 3, threshold: 1.1, trust: "real" },
  ]);
}

async function logSet(exerciseId: string, weightKg: number, reps: number, loggedAt: Date = new Date()) {
  const [workout] = await db.insert(workouts).values({ userId: OWNER_USER_ID, clientId: `w-${Math.random()}`, startedAt: new Date(), pausedSeconds: 0 }).returning();
  const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId, orderIndex: 0 }).returning();
  await db.insert(sets).values({
    userId: OWNER_USER_ID,
    workoutExerciseId: we!.id,
    setIndex: 0,
    weightKg,
    reps,
    kind: "normal",
    isWarmup: false,
    loggedAt,
    clientId: `s-${Math.random()}`,
  });
}

/**
 * Peak corroboration (XP/rank balancing redesign §3): a result only becomes/advances the stored
 * peak once it's been reached on a SECOND, distinct calendar day: see `rankService.ts`'s
 * `isPeakCorroborated` computation and `ratchetPeak`'s new `isCorroborated` gate. Most of the
 * existing peak/decay/PR tests below care about ratchet/decay/PR-gating behavior, not
 * corroboration itself (which has its own dedicated describe block), so this helper logs the same
 * performance on two distinct UTC days to give those tests a confirmed peak baseline without each
 * one having to reason about day-count.
 *
 * `candidateDate` is inserted FIRST and defaults to "now": the main loop's `value > bestValue`
 * comparison is strict, so among equal-value sets the first one *encountered* (in the DB's
 * natural, insertion-order return) stays `bestSet`. Inserting the candidate date first keeps
 * `achievedAt`/`occurredAt` deterministically pointed at it rather than the corroborating day,
 * which matters for tests asserting "today" (e.g. `computeRankEventsByWeekday`). The corroborating
 * set is logged one day before it.
 */
async function establishCorroboratedPeak(exerciseId: string, weightKg: number, reps: number, candidateDate: Date = new Date()) {
  await logSet(exerciseId, weightKg, reps, candidateDate);
  await logSet(exerciseId, weightKg, reps, new Date(candidateDate.getTime() - 24 * 60 * 60 * 1000));
}

describe("recomputeRankForExercise", () => {
  it("returns null when the exercise has no logged sets", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    expect(await recomputeRankForExercise(db, OWNER_USER_ID, ex.id)).toBeNull();
  });

  it("returns null when no standards are modeled for the exercise (e.g. plank)", async () => {
    const ex = await insertTestExercise(db);
    await logSet(ex.id, 60, 8);
    expect(await recomputeRankForExercise(db, OWNER_USER_ID, ex.id)).toBeNull();
  });

  it("resolves a tier from the best logged set's e1RM / bodyweight ratio", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    // default fallback bodyweight is 75kg; 60kg x 8 reps -> e1rm ~76 -> ratio ~1.01 -> apprentice/II.
    // A single set is enough here: the *displayed current* rank is always the plain resolved value
    // when there's no peak yet (see the dedicated corroboration tests below): only the stored
    // *peak* requires a second corroborating day.
    await logSet(ex.id, 60, 8);
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(result).not.toBeNull();
    expect(result!.tier).toBe("apprentice");
  });

  it("detects a new PR on the first-ever computation (PR is independent of peak corroboration)", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await logSet(ex.id, 60, 8);
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    // rankedUp requires a corroborated peak (a second day) and is false here: see the dedicated
    // corroboration tests below: but PR detection doesn't depend on peak/corroboration at all.
    expect(result!.rankedUp).toBe(false);
    expect(result!.newPr).toEqual({ kind: "e1rm", value: expect.any(Number) });
  });

  it("does not flag a PR on a second, weaker set", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await logSet(ex.id, 60, 8);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    await logSet(ex.id, 40, 5);
    const second = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(second!.newPr).toBeNull();
  });

  it("uses sex-specific standards when the profile sets one (QUAL-04)", async () => {
    const ex = await insertTestExercise(db);
    // female thresholds set deliberately lower, so the same set crosses into athlete only for "female"
    await db.insert(standards).values([
      { exerciseId: ex.id, sex: "male", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
      { exerciseId: ex.id, sex: "male", metric: "load_ratio", tier: "athlete", division: 3, threshold: 5.0, trust: "real" },
      { exerciseId: ex.id, sex: "female", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.3, trust: "derived" },
      { exerciseId: ex.id, sex: "female", metric: "load_ratio", tier: "athlete", division: 3, threshold: 0.8, trust: "derived" },
    ]);
    // Two corroborating days so the male recompute below establishes a confirmed peak to switch
    // away from: e1rm ~76, ratio ~1.01 at the 75kg fallback bodyweight.
    await establishCorroboratedPeak(ex.id, 60, 8);

    const maleResult = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(maleResult!.tier).toBe("apprentice"); // 1.01 is below the male athlete threshold of 5.0

    // Same logged history, switch the stored profile to female, recompute again. The *peak*
    // switches to athlete immediately (ratchetPeak just compares strength once corroborated: and
    // it already was, from the two identical logged days above; switching sex doesn't reset
    // corroboration since it's recomputed fresh from the same underlying sets every time). The
    // displayed *current* band also reflects it immediately here, not gradually: going into this
    // recompute, `previousCurrentBand` (set by the male recompute above) already equals the old
    // (male) peak exactly: the lifter was fully caught up, no decay backlog: so the buffed
    // recovery-gain throttle correctly does not engage even though this is a same-day recompute;
    // only a genuine backlog (current sitting below the OLD peak) should throttle the climb (see
    // the dedicated decay/recovery tests below for that case).
    await writeJsonSetting(db, OWNER_USER_ID, "profile", { sex: "female" });
    const femaleResult = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    const femaleRow = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    expect(femaleRow!.peakTier).toBe("athlete");
    expect(femaleResult!.tier).toBe("athlete"); // reflected immediately: no backlog to throttle
    const maleCurrentPos = ordinal(maleResult!.tier as Tier, maleResult!.division) * 100 + maleResult!.lp;
    const femaleCurrentPos = ordinal(femaleResult!.tier as Tier, femaleResult!.division) * 100 + femaleResult!.lp;
    expect(femaleCurrentPos).toBeGreaterThan(maleCurrentPos); // moved to the new, stronger peak
  });

  it("logs exactly one rank_events row per genuine, corroborated tier/division change, not per set logged (W8)", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);

    // First day: apprentice-level set. Uncorroborated yet: no peak, no event.
    const day1 = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    await logSet(ex.id, 60, 8, day1);
    let result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(result!.rankedUp).toBe(false);
    let rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(0);

    // Second day, same performance: now corroborated -> peak establishes -> one event row.
    const day2 = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await logSet(ex.id, 60, 8, day2);
    result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(result!.rankedUp).toBe(true);
    rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tier).toBe("apprentice");

    // A third, weaker set doesn't change the candidate (apprentice from day1/2 is still best) ->
    // no new row.
    await logSet(ex.id, 40, 5);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(1);

    // A stronger set clears the athlete threshold, but on its own first day it's uncorroborated
    // -> peak stays at apprentice, no new row yet.
    const day4 = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await logSet(ex.id, 90, 8, day4);
    result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(result!.rankedUp).toBe(false);
    rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(1);

    // A second day at the same athlete-level performance corroborates it -> genuine rank-up.
    const day5 = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
    await logSet(ex.id, 90, 8, day5);
    result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(result!.rankedUp).toBe(true);
    rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(2);
    expect(rows[1]!.tier).toBe("athlete");
  });

  it("peak (R1) never regresses when a later bodyweight increase alone would lower the naive ratio", async () => {
    const ex = await insertTestExercise(db); // not bodyweight-relative: e1RM is a fixed absolute load
    await seedStandards(ex.id);

    // Bodyweight 75kg (fallback): 60kg x 8 -> e1rm ~76 -> ratio ~1.01 -> apprentice/II.
    // Bump the set weight so the ratio clears athlete (>1.1) to exercise the peak-ratchet path.
    // Two corroborating days establish the peak.
    await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: "2026-01-01", weightKg: 75 });
    await establishCorroboratedPeak(ex.id, 85, 8, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));
    const first = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(first!.rankedUp).toBe(true);
    const firstRow = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    expect(firstRow!.tier).toBe("athlete");
    expect(firstRow!.peakTier).toBe(firstRow!.tier);
    expect(firstRow!.peakDivision).toBe(firstRow!.division);
    const firstPeakOrdinal = `${firstRow!.peakTier}-${firstRow!.peakDivision}`;

    // Bodyweight jumps up with no new strength gain and no new set: e1rm is unchanged (fixed
    // absolute load), but the naive ratio (e1rm / bodyweight) would drop if recomputed fresh.
    // Peak must not regress: and (once R2's floor-protected current band is wired in below)
    // the *displayed* current rank doesn't regress either, since it's peak-derived and this
    // recompute happens with zero days since last trained (no decay yet).
    await db.insert(bodyweightLogs).values({ userId: OWNER_USER_ID, date: "2026-02-01", weightKg: 130 });
    const second = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(second!.tier).toBe(firstRow!.tier); // fixed: no longer regresses
    const secondRow = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    expect(`${secondRow!.peakTier}-${secondRow!.peakDivision}`).toBe(firstPeakOrdinal);
    expect(secondRow!.peakLp).toBe(firstRow!.peakLp);
    expect(secondRow!.peakE1rm).toBe(firstRow!.peakE1rm);
  });

  it("peak (R1) ratchets forward when a genuinely stronger, corroborated set is logged", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await establishCorroboratedPeak(ex.id, 60, 8, new Date(Date.now() - 4 * 24 * 60 * 60 * 1000));
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    const before = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });

    // A stronger performance, also corroborated on a second day, clears the athlete threshold.
    await establishCorroboratedPeak(ex.id, 90, 8, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    const after = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });

    expect(after!.peakTier).toBe("athlete");
    expect(after!.peakE1rm).toBeGreaterThan(before!.peakE1rm!);

    // A same-day genuine PR must be reflected in the *displayed current* band immediately, not
    // throttled through the buffed recovery-gain climb: that mechanic exists only for returning
    // from a real decay backlog. Here `before` was fully caught up (current == old peak, no
    // backlog), so the new peak this set just earned must show up right away, not gradually.
    expect(after!.tier).toBe(after!.peakTier);
    expect(after!.division).toBe(after!.peakDivision);
    expect(after!.lp).toBe(after!.peakLp);
  });

  /** Standards with three athlete divisions modeled, so a peak can land above division III and
   *  decay has somewhere real to soften to within the same tier. */
  async function seedMultiDivisionStandards(exerciseId: string) {
    await db.insert(standards).values([
      { exerciseId, sex: "male", metric: "load_ratio", tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
      { exerciseId, sex: "male", metric: "load_ratio", tier: "athlete", division: 3, threshold: 1.1, trust: "real" },
      { exerciseId, sex: "male", metric: "load_ratio", tier: "athlete", division: 2, threshold: 1.3, trust: "real" },
      { exerciseId, sex: "male", metric: "load_ratio", tier: "athlete", division: 1, threshold: 1.5, trust: "real" },
    ]);
  }

  it("current rank (R2) decays below peak once the exercise hasn't been trained in a long time", async () => {
    const ex = await insertTestExercise(db);
    await seedMultiDivisionStandards(ex.id);

    // 90kg x 8 at the 75kg fallback bodyweight -> ratio ~1.52 -> athlete/I (top division).
    // Two corroborating days, both well past grace + window, so decay is fully in effect "today"
    // and the peak is confirmed.
    const longAgo = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000);
    await establishCorroboratedPeak(ex.id, 90, 8, longAgo);
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);

    const row = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    expect(row!.peakTier).toBe("athlete");
    expect(row!.peakDivision).toBe(1); // peak itself is untouched by decay

    // Displayed current is floored at division III (athlete's actual weakest division per
    // TIER_DIVISION_COUNT, not the 3-division fixture below: they happen to coincide since
    // athlete also has 3 divisions under the current count) / 0 LP of the peak's own tier:
    // softened, but never a lower tier than peak. The row itself stores no decay.
    expect(result!.tier).toBe("athlete");
    expect(result!.division).toBe(3);
    expect(result!.lp).toBe(0);
    expect(bandOn(row!, new Date())).toEqual({ tier: "athlete", division: 3, lp: 0 });
    expect(row!.division).toBe(row!.peakDivision);
  });

  it("current rank (R2/v2) moves toward peak, faster than normal, not instantly, once a new set is logged", async () => {
    const ex = await insertTestExercise(db);
    await seedMultiDivisionStandards(ex.id);

    const longAgo = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000);
    await establishCorroboratedPeak(ex.id, 90, 8, longAgo);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    const stored = (await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) }))!;
    const decayed = bandOn(stored, new Date());
    expect(decayed.division).not.toBe(stored.peakDivision);

    // A fresh set today (even a weak one) resets daysSinceLastTrained to 0 -> a buffed
    // recovery-gain climb (rank engine v2), not the old instant full snap-back to peak.
    await logSet(ex.id, 10, 5);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    const afterReturn = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    expect(afterReturn!.tier).toBe("athlete");

    const decayedPos = ordinal(decayed.tier, decayed.division) * 100 + decayed.lp;
    const returnedPos = ordinal(afterReturn!.tier, afterReturn!.division) * 100 + afterReturn!.lp;
    const peakPos = ordinal(afterReturn!.peakTier!, afterReturn!.peakDivision!) * 100 + afterReturn!.peakLp!;
    expect(returnedPos).toBeGreaterThan(decayedPos); // climbed toward peak
    expect(returnedPos).toBeLessThan(peakPos); // but did not instantly snap all the way there
  });

  it("a decay-only recompute never writes a rank_events row (decay is not a rank-up)", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);

    const longAgo = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000);
    await establishCorroboratedPeak(ex.id, 90, 8, longAgo);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id); // corroborated peak establishes: genuine rank-up, 1 row
    let rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(1);

    // Recompute again with no new set (simulating "time passed, decay applied on next
    // recompute"): the current band moved, but peak did not, so no new event.
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(result!.rankedUp).toBe(false);
    rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(1);
  });

  it("returning after decay climbs gradually, not instantly, toward peak", async () => {
    const ex = await insertTestExercise(db);
    await seedMultiDivisionStandards(ex.id);

    // Two corroborating sets, both 200+ days ago: the peak is established and reads as fully
    // decayed today. Decay counts from the latest logged set, so both sets need to predate "today"
    // by the same wide margin.
    const longAgo = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000);
    await establishCorroboratedPeak(ex.id, 90, 8, longAgo); // 90kg x 8 at 75kg fallback -> ratio ~1.52 -> athlete/I
    const decayed = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(decayed).not.toBeNull();
    const storedRow = (await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) }))!;
    const decayedRow = { ...storedRow, ...bandOn(storedRow, new Date()) };
    expect(decayedRow!.peakTier).toBe("athlete");
    expect(decayedRow!.peakDivision).toBe(1); // peak untouched by decay
    expect(decayedRow!.tier).toBe("athlete");
    expect(decayedRow!.division).toBe(3); // fully decayed to the tier floor (TIER_DIVISION_COUNT.athlete)
    expect(decayedRow!.lp).toBe(0);

    // Now return: log a fresh, unremarkable set today (same weight, not a new peak).
    await logSet(ex.id, 90, 8);
    const afterReturn = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    expect(afterReturn).not.toBeNull();
    const returnedRow = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });

    // Gradual climb, not an instant snap: current should have moved toward peak (a stronger
    // position than the fully-decayed floor) but must NOT have reached peak's division in a
    // single session: that would be the old (pre-v2) instant-snap behavior this buffed-gain
    // mechanic replaced.
    const decayedPos = ordinal(decayedRow!.tier, decayedRow!.division) * 100 + decayedRow!.lp;
    const returnedPos = ordinal(returnedRow!.tier, returnedRow!.division) * 100 + returnedRow!.lp;
    const peakPos = ordinal(returnedRow!.peakTier!, returnedRow!.peakDivision!) * 100 + returnedRow!.peakLp!;
    expect(returnedPos).toBeGreaterThan(decayedPos); // moved toward peak
    expect(returnedPos).toBeLessThan(peakPos); // but did not instantly snap all the way there
  });

  it("a flagged (implausible) workout is blocked from advancing peak", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    // Establish a normal, corroborated peak (bodyweight-relative exercise, ratio-based).
    await establishCorroboratedPeak(ex.id, 60, 8, new Date(Date.now() - 3 * 24 * 60 * 60 * 1000));
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    const before = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });

    await logSet(ex.id, 400, 5); // a huge, implausible jump
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.02); // simulated flagged multiplier, below the peak-eligibility floor
    expect(result).not.toBeNull();
    const rank = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    // peak must not have advanced to reflect the 400kg set
    expect(rank!.peakE1rm).toBe(before!.peakE1rm);
    expect(rank!.peakTier).toBe(before!.peakTier);
    expect(rank!.peakDivision).toBe(before!.peakDivision);
  });

  it("a badly-flagged workout is hard-blocked from recording a PR at all (Phase 3 hard-block)", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await logSet(ex.id, 60, 8); // establishes a normal PR (PR detection is independent of peak corroboration)
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
    const before = await db.query.prs.findFirst({ where: eq(prs.exerciseId, ex.id) });
    expect(before).not.toBeUndefined();

    await logSet(ex.id, 90, 8); // a genuinely higher e1RM, would otherwise be a new PR
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.02); // far below PR_ELIGIBILITY_FLOOR
    expect(result!.newPr).toBeNull();
    const after = await db.query.prs.findFirst({
      where: eq(prs.exerciseId, ex.id),
      orderBy: desc(prs.value),
    });
    // no new PR row was written: the stored PR is still the original, lower value
    expect(after!.value).toBe(before!.value);
  });

  it("a moderately-flagged workout (below PR floor, at/above peak floor) blocks the PR but still advances a corroborated peak", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await establishCorroboratedPeak(ex.id, 60, 8, new Date(Date.now() - 4 * 24 * 60 * 60 * 1000));
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);

    // Genuinely higher e1RM, corroborated across two days so the peak-advance itself isn't what's
    // under test here: only whether the moderate flag still blocks the PR while letting a
    // corroborated peak through.
    await establishCorroboratedPeak(ex.id, 90, 8, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));
    // 0.4 sits between PEAK_ELIGIBILITY_FLOOR (0.3) and PR_ELIGIBILITY_FLOOR (0.5): peak-eligible,
    // PR-ineligible: this is exactly the gap the stricter PR floor is meant to create.
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.4);
    expect(result!.newPr).toBeNull(); // PR blocked
    const rank = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    expect(rank!.peakTier).toBe("athlete"); // peak still advanced
  });

  it("a session exactly at PR_ELIGIBILITY_FLOOR is still eligible for a PR (boundary is inclusive)", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await logSet(ex.id, 60, 8);
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.5); // == PR_ELIGIBILITY_FLOOR
    expect(result!.newPr).not.toBeNull();
  });

  it("a flagged workout still contributes a heavily-discounted recovery gain", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await logSet(ex.id, 60, 8);
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.5);
    expect(result).not.toBeNull(); // still recomputes, just discounted: never a no-op/error
  });

  it("a flagged first-ever session (no prior peak) does not establish a peak at all", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    // No prior recompute for this exercise -> storedPeak is null. A badly flagged session (below
    // PEAK_ELIGIBILITY_FLOOR) is exactly the case the plausibility ceiling check exists to catch
    // (an absurd first-ever session): but with no storedPeak, the improbable-jump check can't
    // even fire, so the ceiling check is the only safeguard. Peak must stay unestablished rather
    // than being seeded from this flagged data. (It also wouldn't be corroborated yet either way.)
    await logSet(ex.id, 400, 5); // huge, implausible for a brand-new exercise
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.02); // below PEAK_ELIGIBILITY_FLOOR
    expect(result).not.toBeNull();

    const row = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
    expect(row!.peakTier).toBeNull();
    expect(row!.peakDivision).toBeNull();
    expect(row!.peakLp).toBeNull();
    expect(row!.peakE1rm).toBeNull();
    expect(row!.peakAchievedAt).toBeNull();
    // With no peak, the displayed current band falls back to the plain freshly-resolved value.
    expect(row!.tier).toBe(result!.tier);
    expect(row!.division).toBe(result!.division);
  });

  it("a flagged first-ever session does not fire rankedUp or log a rank_events row", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await logSet(ex.id, 400, 5);
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.02);
    expect(result!.rankedUp).toBe(false);
    const rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(0);
  });

  it("stores the plausibility reason on the rank_events row for a moderately-flagged, corroborated rank-up", async () => {
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await establishCorroboratedPeak(ex.id, 60, 8, new Date(Date.now() - 4 * 24 * 60 * 60 * 1000));
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);

    // Genuinely higher e1RM, corroborated across two days -> a real peak advance.
    const day = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await logSet(ex.id, 90, 8, day);
    await logSet(ex.id, 90, 8, new Date(day.getTime() + 24 * 60 * 60 * 1000));
    // 0.4 is peak-eligible (>= PEAK_ELIGIBILITY_FLOOR 0.3) so this still fires rankedUp, but it
    // carries a reason: exactly the gap this task closes.
    const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id, 0.4, "improbable_jump");
    expect(result!.rankedUp).toBe(true);

    const rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
    expect(rows).toHaveLength(2); // the clean first rank-up + this flagged one
    expect(rows.some((r) => r.plausibilityReason === "improbable_jump")).toBe(true);
    expect(rows.some((r) => r.plausibilityReason === null)).toBe(true);
  });

  describe("peak corroboration (XP/rank balancing redesign §3)", () => {
    it("a normal, single first-ever session establishes NO peak: it takes a second day", async () => {
      const ex = await insertTestExercise(db);
      await seedStandards(ex.id);
      await logSet(ex.id, 60, 8);
      const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id); // default multiplier = 1, fully plausible
      expect(result!.rankedUp).toBe(false);
      const row = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
      expect(row!.peakTier).toBeNull();
      // The live current display is unaffected: it still shows the plain resolved value.
      expect(row!.tier).toBe(result!.tier);
      const rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
      expect(rows).toHaveLength(0);
    });

    it("a second day at the same performance corroborates and establishes the peak", async () => {
      const ex = await insertTestExercise(db);
      await seedStandards(ex.id);
      await establishCorroboratedPeak(ex.id, 60, 8, new Date(Date.now() - 24 * 60 * 60 * 1000));
      const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
      expect(result!.rankedUp).toBe(true);
      const row = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
      expect(row!.peakTier).not.toBeNull();
      expect(row!.peakTier).toBe(row!.tier);
      expect(row!.peakDivision).toBe(row!.division);
      const rows = await db.select().from(rankEvents).where(eq(rankEvents.exerciseId, ex.id));
      expect(rows).toHaveLength(1);
    });

    it("two sets logged on the SAME day do not corroborate each other", async () => {
      const ex = await insertTestExercise(db);
      await seedStandards(ex.id);
      // Fixed UTC-noon reference (not "now") so a two-hour spread can never straddle the UTC
      // day-key boundary this test is specifically about, regardless of when the suite runs.
      const midday = new Date();
      midday.setUTCHours(12, 0, 0, 0);
      await logSet(ex.id, 60, 8, midday);
      await logSet(ex.id, 60, 8, new Date(midday.getTime() + 60 * 60 * 1000)); // same day, an hour later
      const result = await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
      expect(result!.rankedUp).toBe(false);
      const row = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
      expect(row!.peakTier).toBeNull();
    });

    it("an established, confirmed peak is never taken away by a later uncorroborated weaker result", async () => {
      const ex = await insertTestExercise(db);
      await seedStandards(ex.id);
      await establishCorroboratedPeak(ex.id, 90, 8, new Date(Date.now() - 4 * 24 * 60 * 60 * 1000)); // athlete
      await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
      const before = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
      expect(before!.peakTier).toBe("athlete");

      // A weaker set doesn't touch the peak at all: it isn't even the new candidate.
      await logSet(ex.id, 40, 5);
      await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);
      const after = await db.query.ranks.findFirst({ where: eq(ranks.exerciseId, ex.id) });
      expect(after!.peakTier).toBe("athlete");
      expect(after!.peakDivision).toBe(before!.peakDivision);
    });
  });
});

describe("computeRankEventsByWeekday", () => {
  it("returns all 7 weekdays, zero-filled when nothing has happened", async () => {
    const result = await computeRankEventsByWeekday(db, OWNER_USER_ID);
    expect(result).toHaveLength(7);
    expect(result.every((r) => r.count === 0)).toBe(true);
    expect(result.map((r) => r.weekday).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("counts a genuine, corroborated rank-up on today's weekday", async () => {
    // A single Date captured once and reused for both the seeded event and the expected weekday:
    // two separate `new Date()` calls straddling the awaits below could tick past midnight between
    // them and land in different weekday buckets, which is exactly what made this test flaky.
    const now = new Date();
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await establishCorroboratedPeak(ex.id, 60, 8, now);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id);

    const result = await computeRankEventsByWeekday(db, OWNER_USER_ID);
    const todayWeekday = now.getDay();
    const total = result.reduce((sum, r) => sum + r.count, 0);
    expect(total).toBe(1);
    expect(result.find((r) => r.weekday === todayWeekday)!.count).toBe(1);
  });

  it("splits today's rank-ups into total vs. flagged counts", async () => {
    const now = new Date();
    const ex = await insertTestExercise(db);
    await seedStandards(ex.id);
    await establishCorroboratedPeak(ex.id, 60, 8, now);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex.id); // clean rank-up #1

    const ex2 = await insertTestExercise(db);
    await seedStandards(ex2.id);
    await establishCorroboratedPeak(ex2.id, 60, 8, now);
    await recomputeRankForExercise(db, OWNER_USER_ID, ex2.id, 0.4, "pace"); // flagged rank-up #2

    const result = await computeRankEventsByWeekday(db, OWNER_USER_ID);
    const todayWeekday = now.getDay();
    const today = result.find((r) => r.weekday === todayWeekday)!;
    expect(today.count).toBe(2);
    expect(today.flaggedCount).toBe(1);
  });
});

describe("getCurrentBodyweightKg", () => {
  it("falls back to the hardcoded default when nothing is logged", async () => {
    expect(await getCurrentBodyweightKg(db, OWNER_USER_ID)).toBe(75);
  });
});

describe("getUserSex", () => {
  it("defaults to male when the profile is unset", async () => {
    expect(await getUserSex(db, OWNER_USER_ID)).toBe("male");
  });

  it("reads the stored profile's sex once set", async () => {
    await writeJsonSetting(db, OWNER_USER_ID, "profile", { sex: "female" });
    expect(await getUserSex(db, OWNER_USER_ID)).toBe("female");
  });
});
