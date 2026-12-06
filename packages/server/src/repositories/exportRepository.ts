import {
  bodyweightLogs,
  exerciseMuscles,
  exercises,
  muscles,
  mesocycles,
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
  runRanks,
  runs,
  settings,
  sets,
  streaks,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";
import { and, asc, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

/**
 * Every read the data export makes. Each query is scoped to one user, and none selects a
 * `userId` column: an export row never names an owner. Large tables come in pages by primary key
 * (`pagesById`), so a long history never sits in memory at once.
 *
 * Ids of exercises are never exported: a catalog exercise is named by its slug, which means the
 * same in every installation.
 */
const PAGE_ROWS = 500;
export const RUN_POINT_PAGE_ROWS = 5000;

function* pagesById<Row extends { id: string }>(fetchPage: (afterId: string | null) => Row[]): Generator<Row[]> {
  let after: string | null = null;
  for (;;) {
    const page = fetchPage(after);
    if (page.length === 0) return;
    yield page;
    if (page.length < PAGE_ROWS) return;
    after = page[page.length - 1]!.id;
  }
}

interface Cursor {
  key: string | number;
  id: string;
}

/** Pages ordered by a date-like column, then by id as the tiebreak: the export lists newest
 *  workouts and runs first (and sets oldest first), and a page boundary must not move a row. */
function* pagesByCursor<Row extends { id: string }>(
  fetchPage: (cursor: Cursor | null) => Row[],
  keyOf: (row: Row) => string | number,
): Generator<Row[]> {
  let cursor: Cursor | null = null;
  for (;;) {
    const page = fetchPage(cursor);
    if (page.length === 0) return;
    yield page;
    if (page.length < PAGE_ROWS) return;
    const last = page[page.length - 1]!;
    cursor = { key: keyOf(last), id: last.id };
  }
}

function afterCursor(
  key: SQLiteColumn,
  id: SQLiteColumn,
  direction: "asc" | "desc",
  cursor: Cursor | null,
): SQL | undefined {
  if (cursor === null) return undefined;
  return direction === "asc"
    ? sql`(${key}, ${id}) > (${cursor.key}, ${cursor.id})`
    : sql`(${key}, ${id}) < (${cursor.key}, ${cursor.id})`;
}

function afterId(column: Parameters<typeof gt>[0], after: string | null): SQL | undefined {
  return after === null ? undefined : gt(column, after);
}

export function exportWorkoutPages(db: LiftrDb, userId: string) {
  return pagesByCursor(
    (cursor) =>
      db
        .select({
          id: workouts.id,
          routineId: workouts.routineId,
          startedAt: workouts.startedAt,
          endedAt: workouts.endedAt,
          pausedSeconds: workouts.pausedSeconds,
          plausibilityMultiplier: workouts.plausibilityMultiplier,
          consistencyBonusXp: workouts.consistencyBonusXp,
          varietyBonusXp: workouts.varietyBonusXp,
          notes: workouts.notes,
          clientId: workouts.clientId,
        })
        .from(workouts)
        .where(and(eq(workouts.userId, userId), afterCursor(workouts.startedAt, workouts.id, "desc", cursor)))
        .orderBy(desc(workouts.startedAt), desc(workouts.id))
        .limit(PAGE_ROWS)
        .all(),
    (w) => w.startedAt.getTime(),
  );
}

export function exportWorkoutExercisePages(db: LiftrDb, userId: string) {
  return pagesById((after) =>
    db
      .select({
        id: workoutExercises.id,
        workoutId: workoutExercises.workoutId,
        exerciseSlug: exercises.slug,
        orderIndex: workoutExercises.orderIndex,
      })
      .from(workoutExercises)
      .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
      .innerJoin(exercises, eq(workoutExercises.exerciseId, exercises.id))
      .where(and(eq(workouts.userId, userId), afterId(workoutExercises.id, after)))
      .orderBy(asc(workoutExercises.id))
      .limit(PAGE_ROWS)
      .all(),
  );
}

export function exportSetPages(db: LiftrDb, userId: string) {
  return pagesByCursor(
    (cursor) =>
      db
        .select({
          id: sets.id,
          workoutExerciseId: sets.workoutExerciseId,
          workoutId: workoutExercises.workoutId,
          exerciseSlug: exercises.slug,
          setIndex: sets.setIndex,
          weightKg: sets.weightKg,
          reps: sets.reps,
          rpe: sets.rpe,
          isWarmup: sets.isWarmup,
          kind: sets.kind,
          notes: sets.notes,
          loggedAt: sets.loggedAt,
          clientId: sets.clientId,
        })
        .from(sets)
        .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
        .innerJoin(exercises, eq(workoutExercises.exerciseId, exercises.id))
        .where(and(eq(sets.userId, userId), afterCursor(sets.loggedAt, sets.id, "asc", cursor)))
        .orderBy(asc(sets.loggedAt), asc(sets.id))
        .limit(PAGE_ROWS)
        .all(),
    (r) => r.loggedAt.getTime(),
  );
}

export function exportRunPages(db: LiftrDb, userId: string) {
  return pagesByCursor(
    (cursor) =>
      db
        .select({
          id: runs.id,
          source: runs.source,
          activityType: runs.activityType,
          name: runs.name,
          startedAt: runs.startedAt,
          distanceM: runs.distanceM,
          durationS: runs.durationS,
          avgPaceSPerKm: runs.avgPaceSPerKm,
          avgHr: runs.avgHr,
          elevationGainM: runs.elevationGainM,
          plannedRouteId: runs.plannedRouteId,
          plausibilityMultiplier: runs.plausibilityMultiplier,
          clientId: runs.clientId,
        })
        .from(runs)
        .where(and(eq(runs.userId, userId), afterCursor(runs.startedAt, runs.id, "desc", cursor)))
        .orderBy(desc(runs.startedAt), desc(runs.id))
        .limit(PAGE_ROWS)
        .all(),
    (r) => r.startedAt.getTime(),
  );
}

export function exportBodyweightPages(db: LiftrDb, userId: string) {
  return pagesByCursor(
    (cursor) =>
      db
        .select({
          id: bodyweightLogs.id,
          date: bodyweightLogs.date,
          weightKg: bodyweightLogs.weightKg,
        })
        .from(bodyweightLogs)
        .where(
          and(eq(bodyweightLogs.userId, userId), afterCursor(bodyweightLogs.date, bodyweightLogs.id, "desc", cursor)),
        )
        .orderBy(desc(bodyweightLogs.date), desc(bodyweightLogs.id))
        .limit(PAGE_ROWS)
        .all(),
    (b) => b.date,
  );
}

export function exportPrPages(db: LiftrDb, userId: string) {
  return pagesById((after) =>
    db
      .select({
        id: prs.id,
        exerciseSlug: exercises.slug,
        kind: prs.kind,
        value: prs.value,
        setId: prs.setId,
        achievedAt: prs.achievedAt,
      })
      .from(prs)
      .innerJoin(exercises, eq(prs.exerciseId, exercises.id))
      .where(and(eq(prs.userId, userId), afterId(prs.id, after)))
      .orderBy(asc(prs.id))
      .limit(PAGE_ROWS)
      .all(),
  );
}

export function exportRankEventPages(db: LiftrDb, userId: string) {
  return pagesById((after) =>
    db
      .select({
        id: rankEvents.id,
        exerciseSlug: exercises.slug,
        tier: rankEvents.tier,
        division: rankEvents.division,
        occurredAt: rankEvents.occurredAt,
        plausibilityReason: rankEvents.plausibilityReason,
      })
      .from(rankEvents)
      .innerJoin(exercises, eq(rankEvents.exerciseId, exercises.id))
      .where(and(eq(rankEvents.userId, userId), afterId(rankEvents.id, after)))
      .orderBy(asc(rankEvents.id))
      .limit(PAGE_ROWS)
      .all(),
  );
}

export function exportRunPrPages(db: LiftrDb, userId: string) {
  return pagesById((after) =>
    db
      .select({
        id: runPrs.id,
        activityType: runPrs.activityType,
        category: runPrs.category,
        kind: runPrs.kind,
        value: runPrs.value,
        runId: runPrs.runId,
        achievedAt: runPrs.achievedAt,
      })
      .from(runPrs)
      .where(and(eq(runPrs.userId, userId), afterId(runPrs.id, after)))
      .orderBy(asc(runPrs.id))
      .limit(PAGE_ROWS)
      .all(),
  );
}

export function exportRunRankEventPages(db: LiftrDb, userId: string) {
  return pagesById((after) =>
    db
      .select({
        id: runRankEvents.id,
        activityType: runRankEvents.activityType,
        category: runRankEvents.category,
        tier: runRankEvents.tier,
        division: runRankEvents.division,
        occurredAt: runRankEvents.occurredAt,
        plausibilityReason: runRankEvents.plausibilityReason,
      })
      .from(runRankEvents)
      .where(and(eq(runRankEvents.userId, userId), afterId(runRankEvents.id, after)))
      .orderBy(asc(runRankEvents.id))
      .limit(PAGE_ROWS)
      .all(),
  );
}

/** A run's points in order, one page at a time, so a very long run never loads whole. */
export function* exportRunPointPages(db: LiftrDb, runId: string) {
  let after = -1;
  for (;;) {
    const page = db
      .select({
        idx: runPoints.idx,
        t: runPoints.t,
        lat: runPoints.lat,
        lon: runPoints.lon,
        ele: runPoints.ele,
        hr: runPoints.hr,
        cadence: runPoints.cadence,
      })
      .from(runPoints)
      .where(and(eq(runPoints.runId, runId), gt(runPoints.idx, after)))
      .orderBy(asc(runPoints.idx))
      .limit(RUN_POINT_PAGE_ROWS)
      .all();
    if (page.length === 0) return;
    yield page;
    if (page.length < RUN_POINT_PAGE_ROWS) return;
    after = page[page.length - 1]!.idx;
  }
}

/** Runs of this user that have a stored GPS track, as the ids the GPX files are written for. */
export function exportRunIdsWithPoints(
  db: LiftrDb,
  userId: string,
): {
  id: string;
  startedAt: Date;
  name: string | null;
  activityType: string;
}[] {
  return db
    .selectDistinct({
      id: runs.id,
      startedAt: runs.startedAt,
      name: runs.name,
      activityType: runs.activityType,
    })
    .from(runs)
    .innerJoin(runPoints, eq(runPoints.runId, runs.id))
    .where(eq(runs.userId, userId))
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .all();
}

export function exportRanks(db: LiftrDb, userId: string) {
  return db
    .select({
      exerciseSlug: exercises.slug,
      tier: ranks.tier,
      division: ranks.division,
      lp: ranks.lp,
      e1rm: ranks.e1rm,
      trust: ranks.trust,
      nextTargetWeightKg: ranks.nextTargetWeightKg,
      nextTargetReps: ranks.nextTargetReps,
      computedAt: ranks.computedAt,
      lastTrainedAt: ranks.lastTrainedAt,
      peakTier: ranks.peakTier,
      peakDivision: ranks.peakDivision,
      peakLp: ranks.peakLp,
      peakE1rm: ranks.peakE1rm,
      peakAchievedAt: ranks.peakAchievedAt,
    })
    .from(ranks)
    .innerJoin(exercises, eq(ranks.exerciseId, exercises.id))
    .where(eq(ranks.userId, userId))
    .orderBy(asc(exercises.slug))
    .all();
}

export function exportRunRanks(db: LiftrDb, userId: string) {
  return db
    .select({
      activityType: runRanks.activityType,
      category: runRanks.category,
      tier: runRanks.tier,
      division: runRanks.division,
      lp: runRanks.lp,
      bestSpeedMps: runRanks.bestSpeedMps,
      trust: runRanks.trust,
      nextTargetSpeedMps: runRanks.nextTargetSpeedMps,
      computedAt: runRanks.computedAt,
      lastTrainedAt: runRanks.lastTrainedAt,
      peakTier: runRanks.peakTier,
      peakDivision: runRanks.peakDivision,
      peakLp: runRanks.peakLp,
      peakSpeedMps: runRanks.peakSpeedMps,
      peakAchievedAt: runRanks.peakAchievedAt,
    })
    .from(runRanks)
    .where(eq(runRanks.userId, userId))
    .orderBy(asc(runRanks.activityType), asc(runRanks.category))
    .all();
}

export function exportStreaks(db: LiftrDb, userId: string) {
  return db
    .select({
      date: streaks.date,
      kind: streaks.kind,
      protectionUsed: streaks.protectionUsed,
    })
    .from(streaks)
    .where(eq(streaks.userId, userId))
    .orderBy(asc(streaks.date), asc(streaks.kind))
    .all();
}

/** Only these keys leave the server. A settings key not listed here is never exported, so a
 *  future key that holds something private stays out until someone decides it may go. */
const EXPORTABLE_SETTING_KEYS = ["profile", "ownedEquipment", "gymSetup"] as const;

export function exportSettings(db: LiftrDb, userId: string): Record<string, unknown> {
  const rows = db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(and(eq(settings.userId, userId), inArray(settings.key, [...EXPORTABLE_SETTING_KEYS])))
    .orderBy(asc(settings.key))
    .all();
  return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value) as unknown]));
}

export function exportCustomExercises(db: LiftrDb, userId: string) {
  const rows = db
    .select({
      id: exercises.id,
      slug: exercises.slug,
      name: exercises.name,
      equipment: exercises.equipment,
      requiredEquipment: exercises.requiredEquipment,
      movementPattern: exercises.movementPattern,
      isBodyweight: exercises.isBodyweight,
      bodyweightLeverage: exercises.bodyweightLeverage,
      createdAt: exercises.createdAt,
    })
    .from(exercises)
    .where(and(eq(exercises.isCustom, true), eq(exercises.createdByUserId, userId)))
    .orderBy(asc(exercises.slug))
    .all();
  if (rows.length === 0) return [];
  const muscleRows = db
    .select({
      exerciseId: exerciseMuscles.exerciseId,
      slug: muscles.slug,
      role: exerciseMuscles.role,
    })
    .from(exerciseMuscles)
    .innerJoin(muscles, eq(exerciseMuscles.muscleId, muscles.id))
    .where(
      inArray(
        exerciseMuscles.exerciseId,
        rows.map((r) => r.id),
      ),
    )
    .all();
  return rows.map(({ id, requiredEquipment, ...rest }) => ({
    ...rest,
    requiredEquipment: JSON.parse(requiredEquipment) as unknown,
    muscles: muscleRows.filter((m) => m.exerciseId === id).map((m) => ({ slug: m.slug, role: m.role })),
  }));
}

export function exportRoutines(db: LiftrDb, userId: string) {
  const routineRows = db
    .select({
      id: routines.id,
      name: routines.name,
      orderIndex: routines.orderIndex,
      archivedAt: routines.archivedAt,
      createdAt: routines.createdAt,
    })
    .from(routines)
    .where(eq(routines.userId, userId))
    .orderBy(asc(routines.orderIndex), asc(routines.createdAt), asc(routines.id))
    .all();
  if (routineRows.length === 0) return [];
  const ids = routineRows.map((r) => r.id);
  const exerciseRows = db
    .select({
      routineId: routineExercises.routineId,
      exerciseSlug: exercises.slug,
      orderIndex: routineExercises.orderIndex,
      targetSets: routineExercises.targetSets,
      supersetGroup: routineExercises.supersetGroup,
      restBetweenSetsSeconds: routineExercises.restBetweenSetsSeconds,
      restAfterExerciseSeconds: routineExercises.restAfterExerciseSeconds,
    })
    .from(routineExercises)
    .innerJoin(exercises, eq(routineExercises.exerciseId, exercises.id))
    .where(inArray(routineExercises.routineId, ids))
    .orderBy(asc(routineExercises.orderIndex))
    .all();
  const mesocycleRows = db.select().from(mesocycles).where(inArray(mesocycles.routineId, ids)).all();
  return routineRows.map((r) => {
    const meso = mesocycleRows.find((m) => m.routineId === r.id);
    return {
      ...r,
      exercises: exerciseRows
        .filter((e) => e.routineId === r.id)
        .map(({ routineId: _routineId, targetSets, ...e }) => ({
          ...e,
          targetSets: JSON.parse(targetSets) as unknown,
        })),
      mesocycle: meso
        ? {
            totalWeeks: meso.totalWeeks,
            currentWeek: meso.currentWeek,
            weekPercents: JSON.parse(meso.weekPercents) as unknown,
            createdAt: meso.createdAt,
          }
        : null,
    };
  });
}

/** One route at a time with its full geometry, so many long routes never load together. */
export function* exportPlannedRoutes(db: LiftrDb, userId: string) {
  const routeRows = db
    .select({
      id: plannedRoutes.id,
      name: plannedRoutes.name,
      orderIndex: plannedRoutes.orderIndex,
      waypoints: plannedRoutes.waypoints,
      distanceM: plannedRoutes.distanceM,
      elevationGainM: plannedRoutes.elevationGainM,
      geometrySource: plannedRoutes.geometrySource,
      computedAt: plannedRoutes.computedAt,
      archivedAt: plannedRoutes.archivedAt,
      createdAt: plannedRoutes.createdAt,
    })
    .from(plannedRoutes)
    .where(eq(plannedRoutes.userId, userId))
    .orderBy(asc(plannedRoutes.orderIndex), asc(plannedRoutes.createdAt), asc(plannedRoutes.id))
    .all();
  for (const { waypoints, ...route } of routeRows) {
    yield {
      ...route,
      waypoints: JSON.parse(waypoints) as unknown,
      points: db
        .select({
          idx: plannedRoutePoints.idx,
          lat: plannedRoutePoints.lat,
          lon: plannedRoutePoints.lon,
          ele: plannedRoutePoints.ele,
        })
        .from(plannedRoutePoints)
        .where(eq(plannedRoutePoints.routeId, route.id))
        .orderBy(asc(plannedRoutePoints.idx))
        .all(),
    };
  }
}

export function countExportGpxRuns(db: LiftrDb, userId: string): number {
  const row = db
    .select({ n: sql<number>`count(distinct ${runs.id})` })
    .from(runs)
    .innerJoin(runPoints, eq(runPoints.runId, runs.id))
    .where(eq(runs.userId, userId))
    .get();
  return row?.n ?? 0;
}
