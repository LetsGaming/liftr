import { runPoints, runs, type LiftrDb } from "@liftr/db";
import { and, desc, eq, lt, or } from "drizzle-orm";
import type { ActivityType, RunPoint } from "@liftr/shared";
import { insertChunks } from "./chunk.js";
import type { DbClient } from "./dbClient.js";

export function findRecentRuns(db: LiftrDb, userId: string, limit = 50) {
  return db.query.runs.findMany({ where: eq(runs.userId, userId), orderBy: [desc(runs.startedAt), desc(runs.id)], limit });
}

/** Newest first, ties on startedAt broken by id, so a page edge never skips or repeats a run.
 *  `after` is the last run of the page before. */
export function findRunsPage(db: LiftrDb, userId: string, limit: number, after?: { startedAt: Date; id: string }) {
  const olderThanCursor = after
    ? or(lt(runs.startedAt, after.startedAt), and(eq(runs.startedAt, after.startedAt), lt(runs.id, after.id)))
    : undefined;
  return db.query.runs.findMany({
    where: and(eq(runs.userId, userId), olderThanCursor),
    orderBy: [desc(runs.startedAt), desc(runs.id)],
    limit,
  });
}

export function findRunById(db: DbClient, userId: string, id: string) {
  return db.query.runs.findFirst({ where: and(eq(runs.userId, userId), eq(runs.id, id)) });
}

export function findRunByClientId(db: DbClient, userId: string, clientId: string) {
  return db.query.runs.findFirst({ where: and(eq(runs.userId, userId), eq(runs.clientId, clientId)) });
}

/** `run_points` has no `user_id` of its own (child-via-parent, like `sets`/`workout_exercises`)
 * : callers must already have resolved/authorized `runId` via `findRunById` before calling this. */
export function findRunPoints(db: LiftrDb, runId: string) {
  return db.query.runPoints.findMany({ where: eq(runPoints.runId, runId), orderBy: runPoints.idx });
}

export function deleteRun(db: DbClient, userId: string, id: string) {
  return db.delete(runs).where(and(eq(runs.userId, userId), eq(runs.id, id)));
}

export interface NewRun {
  source: "gpx" | "fit" | "manual" | "healthconnect";
  /** "run"/"walk"/"hike" get their own rank ladder; "other" earns XP + streak only. See
   *  cardioActivities.ts for the full registry. */
  activityType: ActivityType;
  name: string | null;
  startedAt: Date;
  clientId: string;
  distanceM: number;
  durationS: number;
  avgPaceSPerKm: number | null;
  avgHr?: number | null;
  elevationGainM?: number | null;
  plannedRouteId?: string | null;
}

export function insertRun(db: DbClient, userId: string, values: NewRun) {
  const run = db
    .insert(runs)
    .values({ ...values, userId })
    .returning()
    .get();
  if (!run) throw new Error("run insert failed");
  return run;
}

/** Patches in the plausibility gate's verdict once it's computed (Task 4/7/8): the run row is
 *  already persisted by the time `computeRunPlausibility` can run (it needs the row's own
 *  `run_points`), so this is a follow-up patch, not part of the original insert. Mirrors
 *  `workouts.plausibilityMultiplier`'s frozen-at-finish convention: written once, never revised
 *  after. Never called for a manual run: the column stays `null` for those. */
export function updateRunPlausibilityMultiplier(db: DbClient, runId: string, plausibilityMultiplier: number) {
  const updated = db.update(runs).set({ plausibilityMultiplier }).where(eq(runs.id, runId)).returning().get();
  if (!updated) throw new Error("run plausibility update failed");
  return updated;
}

/** The replay-enabling table: never discard points after computing the summary. Call it in one
 *  transaction with the run row, or a failure leaves a partial track. */
export function insertRunPoints(db: DbClient, runId: string, points: (RunPoint & { idx: number })[]) {
  const rows = points.map((p) => ({
    runId,
    idx: p.idx,
    t: new Date(p.t),
    lat: p.lat,
    lon: p.lon,
    ele: p.ele ?? null,
    hr: p.hr ?? null,
    cadence: p.cadence ?? null,
  }));
  for (const chunk of insertChunks(rows)) db.insert(runPoints).values(chunk).run();
}
