/**
 * One-off corrections of stored data that current input validation no longer lets in. Every repair
 * is idempotent and backs the database up before it changes a row.
 */
import { runPoints, runs, type LiftrDb } from "@liftr/db";
import { RUN_LIMITS } from "@liftr/shared";
import { and, eq, or, sql, type AnyColumn } from "drizzle-orm";
import path from "node:path";
import { backupDatabase } from "../backup.js";
import { finiteOrNull } from "../lib/finite.js";

export interface RepairLog {
  warn(details: object, message: string): void;
}

type RunRow = typeof runs.$inferSelect;
type RunValues = Pick<RunRow, "distanceM" | "durationS" | "elevationGainM" | "avgPaceSPerKm" | "avgHr">;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The plausibility multiplier is written only after the points, so it proves that they were
 *  stored. */
const hadStoredTrack = (run: RunRow) => run.plausibilityMultiplier != null;

/** Whether a run without points lost them to a failed import. An earlier version stored the run row
 *  before the points. A run that had its points stored lost them in some other way (a damaged
 *  restore, manual SQL) and is not this repair's to delete. A file import always has points. A Health
 *  Connect run without a route stores neither climb nor heart rate, so either one proves a route.
 *  A routed run with neither looks like a route-less one and is kept. */
function hasLostTrack(run: RunRow): boolean {
  if (run.source === "manual" || hadStoredTrack(run)) return false;
  if (run.source === "healthconnect") return run.elevationGainM != null || run.avgHr != null;
  return true;
}

/** The corrected values, or null for a run that needs no correction. Duration and climb that were
 *  summed from a GPS track can legitimately exceed the limits for values that a client states. */
function repairedRunValues(run: RunRow, trackDerived: boolean): RunValues | null {
  const distanceM = clamp(run.distanceM, 0, RUN_LIMITS.importDistanceMaxM);
  const durationS =
    trackDerived && Number.isFinite(run.durationS) ? run.durationS : clamp(run.durationS, 0, RUN_LIMITS.durationMaxS);
  const climb = finiteOrNull(run.elevationGainM);
  const elevationGainM =
    trackDerived || climb == null ? climb : clamp(climb, RUN_LIMITS.elevationMinM, RUN_LIMITS.elevationMaxM);
  const resized = distanceM !== run.distanceM || durationS !== run.durationS;
  const pace = resized ? durationS / (distanceM / 1000) : run.avgPaceSPerKm;
  const after = {
    distanceM,
    durationS,
    elevationGainM,
    avgPaceSPerKm: finiteOrNull(pace),
    avgHr: finiteOrNull(run.avgHr),
  };

  const changed = (Object.keys(after) as (keyof RunValues)[]).some((key) => after[key] !== run[key]);
  return changed ? after : null;
}

function findRunRepairs(db: LiftrDb) {
  const withPoints = new Set(
    db
      .selectDistinct({ runId: runPoints.runId })
      .from(runPoints)
      .all()
      .map((p) => p.runId),
  );
  const lostTracks: RunRow[] = [];
  const valueRepairs: { run: RunRow; after: RunValues }[] = [];
  for (const run of db.select().from(runs).all()) {
    const hasPoints = withPoints.has(run.id);
    if (!hasPoints && hasLostTrack(run)) {
      lostTracks.push(run);
      continue;
    }
    const after = repairedRunValues(run, hasPoints || hadStoredTrack(run));
    if (after) valueRepairs.push({ run, after });
  }
  return { lostTracks, valueRepairs };
}

// SQLite reads 9e999 as Infinity. It stores NaN as NULL, so no other non-finite value exists.
const isInfinite = (column: AnyColumn) => sql`abs(${column}) = 9e999`;

function findBrokenPoints(db: LiftrDb) {
  return db
    .select()
    .from(runPoints)
    .where(or(isInfinite(runPoints.ele), isInfinite(runPoints.hr), isInfinite(runPoints.cadence)))
    .all();
}

/** An impossible run value makes XP math meaningless, and a non-finite one breaks the responses
 *  that carry it. A run that lost its track earns XP for a result that cannot be checked, and
 *  blocks a Health Connect workout from being imported again.
 *
 *  Deleting such a run needs no other correction: it failed before its streak day and rank were
 *  written, XP is computed from the stored runs, and run_prs cascades. */
export function repairStoredRuns(db: LiftrDb, dbPath: string, log: RepairLog): void {
  const { lostTracks, valueRepairs } = findRunRepairs(db);
  const brokenPoints = findBrokenPoints(db);
  if (lostTracks.length === 0 && valueRepairs.length === 0 && brokenPoints.length === 0) return;

  const stamp = new Date().toISOString().replaceAll(":", "-");
  const backupPath = path.join(path.dirname(dbPath), "backups", `liftr-before-repair-${stamp}.db`);
  backupDatabase(dbPath, backupPath);
  log.warn(
    { backupPath, deleteCount: lostTracks.length, runCount: valueRepairs.length, pointCount: brokenPoints.length },
    "backed up the database before repairing runs",
  );

  db.transaction((tx) => {
    for (const run of lostTracks) {
      tx.delete(runs).where(eq(runs.id, run.id)).run();
    }
    for (const { run, after } of valueRepairs) {
      tx.update(runs).set(after).where(eq(runs.id, run.id)).run();
    }
    for (const point of brokenPoints) {
      tx.update(runPoints)
        .set({ ele: finiteOrNull(point.ele), hr: finiteOrNull(point.hr), cadence: finiteOrNull(point.cadence) })
        .where(and(eq(runPoints.runId, point.runId), eq(runPoints.idx, point.idx)))
        .run();
    }
  });

  for (const { id: runId, userId, source, startedAt, distanceM, durationS } of lostTracks) {
    log.warn({ runId, userId, source, startedAt, distanceM, durationS }, "deleted a run that lost its GPS track");
  }
  for (const { run, after } of valueRepairs) {
    const { distanceM, durationS, elevationGainM, avgPaceSPerKm, avgHr } = run;
    log.warn(
      { runId: run.id, before: { distanceM, durationS, elevationGainM, avgPaceSPerKm, avgHr }, after },
      "repaired impossible run values",
    );
  }
  const pointsPerRun = new Map<string, number>();
  for (const { runId } of brokenPoints) pointsPerRun.set(runId, (pointsPerRun.get(runId) ?? 0) + 1);
  for (const [runId, pointCount] of pointsPerRun) {
    log.warn({ runId, pointCount }, "removed non-finite values from run points");
  }
}
