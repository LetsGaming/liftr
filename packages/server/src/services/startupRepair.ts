/**
 * One-off corrections of stored data that current input validation no longer lets in. Every repair
 * is idempotent and backs the database up before it changes a row.
 */
import { runs, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import path from "node:path";
import { backupDatabase } from "../backup.js";
import { RUN_LIMITS } from "../schemas.js";

export interface RepairLog {
  warn(details: object, message: string): void;
}

type RunRow = typeof runs.$inferSelect;
type RunValues = Pick<RunRow, "distanceM" | "durationS" | "elevationGainM" | "avgPaceSPerKm">;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The corrected values, or null for a run that needs no correction. */
function repairedRunValues(run: RunRow): RunValues | null {
  // The duration and climb of a file import are summed from its track, so a multi-day activity
  // legitimately exceeds the limits for values that a client states directly.
  const fromFile = run.source === "gpx" || run.source === "fit";
  const distanceM = clamp(run.distanceM, 0, RUN_LIMITS.importDistanceMaxM);
  const durationS = fromFile ? run.durationS : clamp(run.durationS, 0, RUN_LIMITS.durationMaxS);
  const elevationGainM =
    fromFile || run.elevationGainM == null
      ? run.elevationGainM
      : clamp(run.elevationGainM, RUN_LIMITS.elevationMinM, RUN_LIMITS.elevationMaxM);

  if (distanceM === run.distanceM && durationS === run.durationS && elevationGainM === run.elevationGainM) {
    return null;
  }
  const avgPaceSPerKm = distanceM > 0 ? durationS / (distanceM / 1000) : null;
  return { distanceM, durationS, elevationGainM, avgPaceSPerKm };
}

/** An impossible run value makes XP math meaningless and breaks the responses that carry it. */
export function repairImpossibleRunValues(db: LiftrDb, dbPath: string, log: RepairLog): void {
  const repairs = db
    .select()
    .from(runs)
    .all()
    .flatMap((run) => {
      const after = repairedRunValues(run);
      return after ? [{ run, after }] : [];
    });
  if (repairs.length === 0) return;

  const stamp = new Date().toISOString().replaceAll(":", "-");
  const backupPath = path.join(path.dirname(dbPath), "backups", `liftr-before-repair-${stamp}.db`);
  backupDatabase(dbPath, backupPath);
  log.warn({ backupPath, runCount: repairs.length }, "backed up the database before repairing run values");

  db.transaction((tx) => {
    for (const { run, after } of repairs) {
      tx.update(runs).set(after).where(eq(runs.id, run.id)).run();
    }
  });
  for (const { run, after } of repairs) {
    const { distanceM, durationS, elevationGainM, avgPaceSPerKm } = run;
    log.warn(
      { runId: run.id, before: { distanceM, durationS, elevationGainM, avgPaceSPerKm }, after },
      "repaired impossible run values",
    );
  }
}
