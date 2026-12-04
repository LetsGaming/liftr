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

/** Whether duration and climb were summed from a GPS track. A multi-day track legitimately exceeds
 *  the limits for values that a client states directly. A Health Connect run can have its summary
 *  and no stored points, so the summary counts as evidence of a track too. */
function isTrackDerived(run: RunRow, hasPoints: boolean): boolean {
  if (run.source === "manual") return false;
  if (run.source === "healthconnect") return hasPoints || run.elevationGainM != null || run.avgHr != null;
  return true;
}

/** The corrected values, or null for a run that needs no correction. */
function repairedRunValues(run: RunRow, hasPoints: boolean): RunValues | null {
  const trackDerived = isTrackDerived(run, hasPoints);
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
  return db
    .select()
    .from(runs)
    .all()
    .flatMap((run) => {
      const after = repairedRunValues(run, withPoints.has(run.id));
      return after ? [{ run, after }] : [];
    });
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
 *  that carry it. */
export function repairImpossibleRunValues(db: LiftrDb, dbPath: string, log: RepairLog): void {
  const runRepairs = findRunRepairs(db);
  const brokenPoints = findBrokenPoints(db);
  if (runRepairs.length === 0 && brokenPoints.length === 0) return;

  const stamp = new Date().toISOString().replaceAll(":", "-");
  const backupPath = path.join(path.dirname(dbPath), "backups", `liftr-before-repair-${stamp}.db`);
  backupDatabase(dbPath, backupPath);
  log.warn(
    { backupPath, runCount: runRepairs.length, pointCount: brokenPoints.length },
    "backed up the database before repairing run values",
  );

  db.transaction((tx) => {
    for (const { run, after } of runRepairs) {
      tx.update(runs).set(after).where(eq(runs.id, run.id)).run();
    }
    for (const point of brokenPoints) {
      tx.update(runPoints)
        .set({ ele: finiteOrNull(point.ele), hr: finiteOrNull(point.hr), cadence: finiteOrNull(point.cadence) })
        .where(and(eq(runPoints.runId, point.runId), eq(runPoints.idx, point.idx)))
        .run();
    }
  });

  for (const { run, after } of runRepairs) {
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
