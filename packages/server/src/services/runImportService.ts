import { createHash } from "node:crypto";
import {
  cardioActivity,
  classifyHealthConnectWorkoutType,
  computeRunPlausibility,
  creditedDay,
  isRankEligible,
  dayInTimeZone,
  runRankValue,
  summarizeRun,
  type ActivityType,
  type RankBucket,
  type RankedActivityType,
  type RunPlausibilityResult,
  type RunPoint,
} from "@liftr/shared";
import type { LiftrDb } from "@liftr/db";
import { NotFoundError, RunParseError } from "../lib/errors.js";
import { finiteOrNull } from "../lib/finite.js";
import { parseRunFile } from "../lib/parseRunFile.js";
import { findPlannedRouteById } from "../repositories/plannedRouteRepository.js";
import {
  findRunByClientId,
  insertRun,
  insertRunPoints,
  updateRunPlausibilityMultiplier,
  type NewRun,
} from "../repositories/runRepository.js";
import { creditStreak } from "../repositories/streakRepository.js";
import type { RecomputeResult } from "./rankService.js";
import { recomputeRunRankInTransaction } from "./runRankService.js";

/**
 * Running: import a GPX you own, or log a run manually with no file. All three write paths below
 * converge on the same `runs` + `run_points` tables and the same history/streak/rank plumbing: a
 * manual entry and an imported one are indistinguishable downstream except for the rank step
 * itself. Factored here (not left as three near-identical route handlers) because that
 * convergence is exactly the kind of duplicated-across-a-boundary shape that drifts if repeated.
 *
 * This is the run-analog of workoutService.ts's `applyFinishWorkout`: insert -> streak -> (for a
 * GPS-tracked run only) plausibility gate -> rank recompute. A manual run has no `run_points` to
 * independently check its claimed distance/duration against, so it's XP-only: it skips both the
 * plausibility computation and the rank recompute entirely, and `plausibilityMultiplier` stays
 * `null` on that row forever (never defaulted to 1, which would be a silent lie about a check that
 * never ran).
 */
/** `localDate` is the device's day at the run's start, if the client stated one. */
function persistRun(
  db: LiftrDb,
  userId: string,
  run: NewRun,
  points: (RunPoint & { idx: number })[],
  localDate?: string,
  distanceFromDevice = false,
) {
  const rankMode = cardioActivity(run.activityType).rank.mode;
  let ranked: { activityType: RankedActivityType; bucket: RankBucket; plausibility: RunPlausibilityResult } | null = null;
  // A run under the ranking minimum keeps its plausibility multiplier (it feeds XP) but never
  // reaches the rank recompute: it makes no rank event and no record.
  if (rankMode !== "none" && run.source !== "manual" && points.length > 0) {
    // "other" is the only ActivityType with rank.mode "none", so rankMode !== "none" above
    // narrows run.activityType to RankedActivityType for every other activity, walk/hike
    // included: this cast is safe regardless of which ranked activity reaches here.
    const activityType = run.activityType as RankedActivityType;
    ranked = {
      activityType,
      // Distance-ladder (running) picks its bucket from distance; single-speed (walk/hike) has
      // exactly one bucket, "all": see cardioActivities.ts's RankMode.
      bucket: rankMode === "distance-ladder" ? runRankValue(run.distanceM, run.durationS).category : "all",
      plausibility: computeRunPlausibility({
        distanceM: run.distanceM,
        durationS: run.durationS,
        points,
        activityType,
        distanceFromDevice,
      }),
    };
  }

  // One transaction, so that a failure leaves no run behind that a retry would take for done.
  return db.transaction(
    (tx) => {
      // Finite input can still overflow into a non-finite summary.
      let inserted = insertRun(tx, userId, {
        ...run,
        avgPaceSPerKm: finiteOrNull(run.avgPaceSPerKm),
        avgHr: finiteOrNull(run.avgHr),
        elevationGainM: finiteOrNull(run.elevationGainM),
      });
      insertRunPoints(tx, inserted.id, points);
      creditStreak(tx, userId, creditedDay(localDate, run.startedAt), "run").run();

      let rankResult: RecomputeResult | null = null;
      if (ranked) {
        const { activityType, bucket, plausibility } = ranked;
        inserted = updateRunPlausibilityMultiplier(tx, inserted.id, plausibility.multiplier);
        if (isRankEligible(activityType, run.distanceM, run.durationS)) {
          rankResult = recomputeRunRankInTransaction(
            tx,
            userId,
            bucket,
            activityType,
            plausibility.multiplier,
            plausibility.reason,
          );
        }
      }

      return { ...inserted, rankResult };
    },
    { behavior: "immediate" },
  );
}

export class UnsupportedFileFormatError extends Error {}
export { RunParseError };

/** What the app's own recorder sends beside the file. A plain file import sends none of it. */
export interface RunImportDetails {
  /** One upload id per recorded run: a second upload with it returns the stored run. */
  clientId?: string;
  /** "" stands for a run without a name. Absent, the file name is the name. */
  name?: string;
  plannedRouteId?: string;
  /** The device's IANA time zone. The client does not read the file, so it cannot state the day. */
  timeZone?: string;
  /** SHA-256 (hex) the device computed over the file. The server hashes the file itself and
   *  rejects a value that differs, so a client cannot choose the dedupe key. */
  fileHash?: string;
}

export class FileHashMismatchError extends Error {}

const NAME_MAX_LENGTH = 200;

/** A Health Connect track under this fraction of the watch's distance gives way to the watch. */
const DEVICE_TOTAL_FALLBACK_FRACTION = 0.1;

/** POST /api/runs/import: GPX or FIT file bytes in, a stored run + full point array out.
 *  A clientId that was stored before returns that run unchanged. */
export async function importRunFile(
  db: LiftrDb,
  userId: string,
  filename: string,
  buffer: Buffer,
  details: RunImportDetails = {},
) {
  const lower = filename.toLowerCase();
  const isGpx = lower.endsWith(".gpx");
  const isFit = lower.endsWith(".fit");
  if (!isGpx && !isFit) throw new UnsupportedFileFormatError("only .gpx and .fit are supported");

  const fileHash = createHash("sha256").update(buffer).digest("hex");
  if (details.fileHash && details.fileHash.toLowerCase() !== fileHash) {
    throw new FileHashMismatchError("fileHash does not match the file");
  }

  const points = await parseRunFile(isGpx ? "gpx" : "fit", buffer);
  const summary = summarizeRun(points);
  const startedAt = new Date(points[0]!.t);
  const name = details.name ?? filename.replace(/\.(gpx|fit)$/i, "");
  // A route that is gone or belongs to another user must not stop the run from being saved.
  const route = details.plannedRouteId ? await findPlannedRouteById(db, userId, details.plannedRouteId) : undefined;

  const clientId = details.clientId ? `upload:${details.clientId}` : `file:${fileHash}`;
  // No await may separate this check from persistRun, or two requests both pass it.
  const existing = findRunByClientId(db, userId, clientId).sync();
  if (existing) return { ...existing, alreadyImported: true };

  const created = await persistRun(
    db,
    userId,
    {
      source: isGpx ? "gpx" : "fit",
      activityType: "run",
      name: name.trim().slice(0, NAME_MAX_LENGTH) || null,
      startedAt,
      clientId,
      plannedRouteId: route?.id ?? null,
      distanceM: summary.distanceM,
      durationS: summary.durationS,
      avgPaceSPerKm: summary.avgPaceSPerKm,
      avgHr: summary.avgHr,
      elevationGainM: summary.elevationGainM,
    },
    points.map((p, idx) => ({ ...p, idx })),
    dayInTimeZone(startedAt, details.timeZone),
  );
  return { ...created, alreadyImported: false };
}

export interface HealthConnectPoint {
  t: Date;
  lat: number;
  lon: number;
  ele?: number | null;
  hr?: number | null;
}

export interface HealthConnectImportInput {
  platformId: string;
  name: string | null;
  /** Health Connect's own raw exercise-type string, classified via
   *  `classifyHealthConnectWorkoutType` below. */
  rawWorkoutType: string;
  /** Required when `points` is empty: there's no first point to derive it from. */
  startedAt: Date | null;
  /** The watch's own aggregate distance/duration (READ_DISTANCE), used only when `points` is
   *  empty: a workout Health Connect withheld the route for (consent gate, or none recorded)
   *  still gets XP + streak credit from these, just never a rank (persistRun's rank gate
   *  requires points, matching the existing "manual runs never earn rank" rule: no GPS trace
   *  means no independent check against a claimed distance). */
  distanceM: number | null;
  durationS: number | null;
  points: HealthConnectPoint[];
  localDate?: string;
}

/** POST /api/runs/healthconnect: native in-app import via capacitor-health. */
export async function importHealthConnectRun(db: LiftrDb, userId: string, input: HealthConnectImportInput) {
  const clientId = `healthconnect:${input.platformId}`;
  // No await may separate this check from persistRun, or two requests both pass it.
  const existing = findRunByClientId(db, userId, clientId).sync();
  if (existing) return existing; // already imported this workout: idempotent, not an error

  const activityType: ActivityType = classifyHealthConnectWorkoutType(input.rawWorkoutType);
  const rawPoints = input.points.map((p) => ({
    t: p.t.getTime(),
    lat: p.lat,
    lon: p.lon,
    ele: p.ele ?? undefined,
    hr: p.hr ?? undefined,
  }));

  if (rawPoints.length > 0) {
    const trackSummary = summarizeRun(rawPoints);
    // A track that holds under 10 percent of the watch's own distance (a few fixes of a long
    // workout, or none that moved) cannot describe the run; the watch's totals can.
    const useDeviceTotals =
      input.distanceM != null &&
      input.distanceM > 0 &&
      input.durationS != null &&
      input.durationS > 0 &&
      trackSummary.distanceM < input.distanceM * DEVICE_TOTAL_FALLBACK_FRACTION;
    const summary = useDeviceTotals
      ? {
          ...trackSummary,
          distanceM: input.distanceM!,
          durationS: input.durationS!,
          avgPaceSPerKm: input.durationS! / (input.distanceM! / 1000),
        }
      : trackSummary;
    const startedAt = new Date(rawPoints[0]!.t);
    return persistRun(
      db,
      userId,
      {
        source: "healthconnect",
        activityType,
        name: input.name,
        startedAt,
        clientId,
        distanceM: summary.distanceM,
        durationS: summary.durationS,
        avgPaceSPerKm: summary.avgPaceSPerKm,
        avgHr: summary.avgHr,
        elevationGainM: summary.elevationGainM,
      },
      rawPoints.map((p, idx) => ({ ...p, idx })),
      input.localDate,
      useDeviceTotals,
    );
  }

  // Route-less fallback: no GPS trace, so no independent plausibility check and no rank (the
  // `points.length > 0` gate in persistRun already handles that): XP + streak credit only, from
  // the watch's own reported distance/duration.
  if (input.distanceM == null || input.durationS == null || input.startedAt == null) {
    // Machine-readable code, not prose: routes/runs.ts forwards this verbatim as `detail`, and
    // the client maps it to a translated message via lib/errorMessages.ts's serverErrorMessage().
    throw new RunParseError("no_route_or_distance");
  }
  return persistRun(
    db,
    userId,
    {
      source: "healthconnect",
      activityType,
      name: input.name,
      startedAt: input.startedAt,
      clientId,
      distanceM: input.distanceM,
      durationS: input.durationS,
      avgPaceSPerKm: input.durationS / (input.distanceM / 1000),
      avgHr: null,
      elevationGainM: null,
    },
    [],
    input.localDate,
  );
}

/** POST /api/runs: manual fallback for runs without a file. */
export async function logManualRun(
  db: LiftrDb,
  userId: string,
  input: {
    name: string | null;
    startedAt: Date;
    distanceM: number;
    durationS: number;
    plannedRouteId?: string | null;
    elevationGainM?: number | null;
    activityType: ActivityType;
    localDate?: string;
  },
) {
  let elevationGainM = input.elevationGainM ?? null;
  if (input.plannedRouteId) {
    const route = await findPlannedRouteById(db, userId, input.plannedRouteId);
    if (!route) throw new NotFoundError(); // prevents a cross-user FK write
    if (elevationGainM == null) elevationGainM = route.elevationGainM;
  }

  return persistRun(
    db,
    userId,
    {
      source: "manual",
      activityType: input.activityType,
      name: input.name,
      startedAt: input.startedAt,
      clientId: crypto.randomUUID(),
      distanceM: input.distanceM, // always from the body: adjusting the real result is the point
      durationS: input.durationS,
      avgPaceSPerKm: input.distanceM > 0 ? input.durationS / (input.distanceM / 1000) : null,
      elevationGainM,
      plannedRouteId: input.plannedRouteId ?? null,
    },
    [],
    input.localDate,
  );
}
