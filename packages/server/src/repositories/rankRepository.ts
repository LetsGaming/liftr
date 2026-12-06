import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { exercises, prs, rankEvents, ranks, sets, standards, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import type { DbClient } from "./dbClient.js";

/** Every computed rank for this user, joined with its exercise (for display fields like slug/name). */
export function findAllRanksWithExercise(db: LiftrDb, userId: string) {
  return db.query.ranks.findMany({ where: eq(ranks.userId, userId), with: { exercise: true } });
}

/** Every computed rank for this user, bare: used where only the tier-by-exercise lookup matters (xp.ts). */
export function findAllRanks(db: DbClient, userId: string) {
  return db.query.ranks.findMany({ where: eq(ranks.userId, userId) });
}

/** Shared catalog: not user-scoped. */
export function findExerciseById(db: DbClient, exerciseId: string) {
  return db.query.exercises.findFirst({ where: eq(exercises.id, exerciseId) });
}

/**
 * `sex` defaults to "male": the population ANCHOR_STANDARDS was already calibrated against
 * before FEMALE_ANCHOR_STANDARDS existed, so an unset profile keeps today's behavior rather than
 * silently switching anyone's ranks. Every ingested exercise has rows for both sexes (see
 * ingestStandards.ts), so this is a real, sourced choice for "female," not a fallback standing in
 * for missing data. Shared catalog: not user-scoped.
 */
export function findStandardsForExercise(db: DbClient, exerciseId: string, sex: "male" | "female" = "male") {
  return db.query.standards.findMany({ where: and(eq(standards.exerciseId, exerciseId), eq(standards.sex, sex)) });
}

/** All non-warmup sets this user has ever logged for this exercise, across every workout, with
 *  their workout's plausibility verdict. */
export function findLoggedSetsForExercise(db: DbClient, userId: string, exerciseId: string) {
  return db
    .select({
      weightKg: sets.weightKg,
      reps: sets.reps,
      id: sets.id,
      loggedAt: sets.loggedAt,
      workoutId: workouts.id,
      endedAt: workouts.endedAt,
      plausibilityMultiplier: workouts.plausibilityMultiplier,
    })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
    .where(and(eq(workoutExercises.exerciseId, exerciseId), eq(sets.isWarmup, false), eq(sets.userId, userId)));
}

/**
 * The latest `loggedAt` among the sets that count toward the rank (`countedSets` in rankService.ts) as
 * two aggregate queries: a set of a finished workout, or a set of an open one that a finished
 * workout ends after. `notAfter` leaves out sets logged later.
 */
export function findLastCountedSetAt(db: DbClient, userId: string, exerciseId: string, notAfter?: Date): Date | null {
  const where = (...extra: (ReturnType<typeof and> | undefined)[]) =>
    and(
      eq(sets.userId, userId),
      eq(workoutExercises.exerciseId, exerciseId),
      eq(sets.isWarmup, false),
      notAfter ? lte(sets.loggedAt, notAfter) : undefined,
      ...extra,
    );
  const latest = (condition: ReturnType<typeof and>) =>
    db
      .select({ at: sql<number | null>`max(${sets.loggedAt})` })
      .from(sets)
      .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
      .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
      .where(condition)
      .get();

  const finished = latest(where(isNotNull(workouts.endedAt)));
  const lastEnd = db
    .select({ ended: sql<number | null>`max(${workouts.endedAt})` })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
    .where(
      and(
        eq(sets.userId, userId),
        eq(workoutExercises.exerciseId, exerciseId),
        eq(sets.isWarmup, false),
        isNotNull(workouts.endedAt),
      ),
    )
    .get()?.ended;
  const attached =
    lastEnd == null ? null : (latest(where(isNull(workouts.endedAt), lte(sets.loggedAt, new Date(lastEnd))))?.at ?? null);
  const times = [finished?.at, attached].filter((t): t is number => t != null);
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

export function findRankByExerciseId(db: DbClient, userId: string, exerciseId: string) {
  return db.query.ranks.findFirst({ where: and(eq(ranks.userId, userId), eq(ranks.exerciseId, exerciseId)) });
}

export interface RankUpsert {
  exerciseId: string;
  tier: (typeof ranks.$inferInsert)["tier"];
  division: number;
  lp: number;
  e1rm: number;
  trust: (typeof ranks.$inferInsert)["trust"];
  nextTargetWeightKg: number | null;
  nextTargetReps: number | null;
  /** Ratchet-only "best ever" snapshot: see tiers.ts's `ratchetPeak`.
   *  Nullable: a badly-flagged first-ever recompute (no prior peak to compare against) does not
   *  establish one: see rankService.ts's `peak` computation. */
  peakTier: (typeof ranks.$inferInsert)["peakTier"];
  peakDivision: number | null;
  peakLp: number | null;
  peakE1rm: number | null;
  peakAchievedAt: Date | null;
  lastTrainedAt: Date | null;
}

export function upsertRank(db: DbClient, userId: string, values: RankUpsert) {
  const row = { ...values, userId, computedAt: new Date() };
  return db
    .insert(ranks)
    .values(row)
    .onConflictDoUpdate({ target: [ranks.userId, ranks.exerciseId], set: row });
}

/** Rows from before `lastTrainedAt` was stored, of every user: for the start-up dating. */
export function findRankRowsWithoutTrainingDate(db: DbClient) {
  return db.query.ranks.findMany({ where: isNull(ranks.lastTrainedAt) });
}

/** Dates a row without touching `computedAt`: nothing is recomputed. */
export function setRankTraining(
  db: DbClient,
  userId: string,
  exerciseId: string,
  values: Pick<RankUpsert, "tier" | "division" | "lp" | "nextTargetWeightKg" | "nextTargetReps" | "lastTrainedAt">,
) {
  return db.update(ranks).set(values).where(and(eq(ranks.userId, userId), eq(ranks.exerciseId, exerciseId)));
}

export function findBestPrByKind(db: DbClient, userId: string, exerciseId: string, kind: (typeof prs.$inferInsert)["kind"]) {
  return db.query.prs.findFirst({
    where: and(eq(prs.userId, userId), eq(prs.exerciseId, exerciseId), eq(prs.kind, kind)),
    orderBy: desc(prs.value),
  });
}

export function insertPr(db: DbClient, userId: string, values: Omit<typeof prs.$inferInsert, "userId">) {
  return db.insert(prs).values({ ...values, userId });
}

/** History row for a genuine rank-up: mirrors `insertPr` above. */
export function insertRankEvent(db: DbClient, userId: string, values: Omit<typeof rankEvents.$inferInsert, "userId">) {
  return db.insert(rankEvents).values({ ...values, userId });
}

export function findRankEventsByExerciseId(db: DbClient, userId: string, exerciseId: string) {
  return db.query.rankEvents.findMany({ where: and(eq(rankEvents.userId, userId), eq(rankEvents.exerciseId, exerciseId)) });
}

export function findPrsByExerciseId(db: DbClient, userId: string, exerciseId: string) {
  return db.query.prs.findMany({ where: and(eq(prs.userId, userId), eq(prs.exerciseId, exerciseId)) });
}

export function deleteRank(db: DbClient, userId: string, exerciseId: string) {
  return db.delete(ranks).where(and(eq(ranks.userId, userId), eq(ranks.exerciseId, exerciseId)));
}

export function deleteRankEventsById(db: DbClient, userId: string, ids: string[]) {
  return db.delete(rankEvents).where(and(eq(rankEvents.userId, userId), inArray(rankEvents.id, ids)));
}

export function deletePrsById(db: DbClient, userId: string, ids: string[]) {
  return db.delete(prs).where(and(eq(prs.userId, userId), inArray(prs.id, ids)));
}

/** Raw rank-up timestamps (+ plausibility flag) within the window, for this user: the weekday
 *  reduction happens in the service layer (readinessService.ts's "repository fetches, service
 *  reduces" split). */
export function findRankEventsSince(db: LiftrDb, userId: string, since: Date) {
  return db
    .select({ occurredAt: rankEvents.occurredAt, plausibilityReason: rankEvents.plausibilityReason })
    .from(rankEvents)
    .where(and(eq(rankEvents.userId, userId), gte(rankEvents.occurredAt, since)));
}
