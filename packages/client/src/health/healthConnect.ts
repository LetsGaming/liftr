/**
 * Health Connect import. Runs entirely in the app itself via `capacitor-health`
 * (mley/capacitor-health): its `queryWorkouts({includeRoute, includeHeartRate})` reads Health
 * Connect's real `ExerciseSessionRecord.exerciseRouteResult` API (verified against its native
 * Kotlin source, not just its TypeScript types), unlike other Capacitor Health Connect plugins.
 * No separate companion app, no WorkManager background job: this checks for new workouts on app
 * resume instead, which is enough to remove the manual GPX/FIT export step without the
 * complexity of a true background service.
 *
 * Every returned workout that was not imported before gets an outcome recorded: imported, skipped (with a
 * reason), or failed: never silently dropped. `patches/capacitor-health.patch` extends the
 * plugin's Kotlin side to report `routeStatus` (`"data"` / `"consent_required"` / `"no_data"`) per
 * workout, which is what makes "the route was withheld by consent" distinguishable from "there
 * never was a route": the ambiguity that originally let a real watch-recorded walk vanish with
 * no trace anywhere. `syncLog.ts` persists these reports client-side (a skipped workout never
 * reaches the server, so there's nothing for a server-side log to show).
 */
import { localDateString, RUN_LIMITS } from "@liftr/shared";
import { Health } from "capacitor-health";
import { ApiError, api } from "../lib/api";
import { serverErrorMessage } from "../lib/errorMessages";
import {
  currentScope,
  FAILED_WORKOUTS_KEY,
  IMPORTED_WORKOUTS_KEY,
  LAST_CHECK_KEY,
  REJECTED_WORKOUTS_KEY,
  scopedKey,
} from "../lib/ownerScope";
import { isAndroid } from "../lib/platform";
import { recordSyncReport, type SyncTrigger } from "../lib/syncLog";
import { t } from "../i18n";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A watch can add a workout to Health Connect days after it took place, and the query filters by
 *  workout time. */
const SCAN_OVERLAP_DAYS = 7;
/** A route of up to 10 MiB needs about 3 minutes on a 0.5 Mbit/s uplink. */
const UPLOAD_TIMEOUT_MS = 180_000;
const HR_MAX_GAP_MS = 30_000;
const PROBE_TIMEOUT_MS = 5000;

/** Only meaningful on Android: Health Connect doesn't exist on iOS/web. Also initializes the
 *  plugin's native `healthConnectClient` (a Kotlin `lateinit`), which nothing else in this file
 *  did before: `queryWorkouts`/`checkHealthPermissions` throw if it was never touched. */
export async function isHealthConnectAvailable(): Promise<boolean> {
  if (!isAndroid()) return false;
  const { available } = await Health.isHealthAvailable();
  return available;
}

export const HEALTH_CONNECT_PERMISSIONS = [
  "READ_WORKOUTS",
  "READ_ROUTE",
  "READ_HEART_RATE",
  "READ_DISTANCE",
] as const;

/** Keys into `healthConnect.permissionLabels.*` (i18n.ts's t()), not the translated labels
 *  themselves: resolved at the point of use in toPermissionResult() below so a locale switch is
 *  reflected wherever this is read next. */
export const HEALTH_CONNECT_PERMISSION_LABEL_KEYS: Record<
  (typeof HEALTH_CONNECT_PERMISSIONS)[number],
  string
> = {
  READ_WORKOUTS: "healthConnect.permissionLabels.workouts",
  READ_ROUTE: "healthConnect.permissionLabels.route",
  READ_HEART_RATE: "healthConnect.permissionLabels.heartRate",
  // Only used for the route-less fallback (a workout Health Connect withheld the route for):
  // an already-connected user shows this as "missing" until they re-grant, same as any other
  // permission added after their first connect; the existing `missing` list already surfaces and
  // explains that (see useHealthConnectImport.ts).
  READ_DISTANCE: "healthConnect.permissionLabels.distance",
};

export type HealthConnectPermissionResult = {
  granted: boolean;
  missing: string[];
};

/** Shared with `checkHealthConnectPermissions` below: both `request`/`checkHealthPermissions`
 *  return the same flat `{ PERMISSION: boolean }` shape (see this file's header comment on the
 *  real native return type diverging from the plugin's own declared array type). */
function toPermissionResult(res: { permissions: unknown }): HealthConnectPermissionResult {
  const granted = res.permissions as Record<string, boolean>;
  const missing = HEALTH_CONNECT_PERMISSIONS.filter((permission) => granted[permission] !== true).map((permission) =>
    t(HEALTH_CONNECT_PERMISSION_LABEL_KEYS[permission]),
  );
  return { granted: missing.length === 0, missing };
}

export async function requestHealthConnectPermissions(): Promise<HealthConnectPermissionResult> {
  if (!(await isHealthConnectAvailable())) {
    return { granted: false, missing: [] };
  }
  return toPermissionResult(await Health.requestHealthPermissions({ permissions: [...HEALTH_CONNECT_PERMISSIONS] }));
}

/** Non-prompting check (no native permission dialog): used to tell whether the app is already
 *  connected, so the UI can offer "sync now" instead of "connect" once it is (see
 *  useHealthConnectImport.ts). */
export async function checkHealthConnectPermissions(): Promise<HealthConnectPermissionResult> {
  if (!(await isHealthConnectAvailable())) {
    return { granted: false, missing: [] };
  }
  return toPermissionResult(await Health.checkHealthPermissions({ permissions: [...HEALTH_CONNECT_PERMISSIONS] }));
}

function getLastCheck(scope: string): string {
  return localStorage.getItem(scopedKey(LAST_CHECK_KEY, scope)) ?? new Date(Date.now() - 30 * DAY_MS).toISOString();
}

function setLastCheck(scope: string, iso: string) {
  localStorage.setItem(scopedKey(LAST_CHECK_KEY, scope), iso);
}

/** The overlapping window returns the same workouts again. The app remembers those that the server
 *  already has, because a new upload would count them as imported once more, use up the rate limit
 *  and restore deleted runs. It also remembers those that the server rejects for good. */
function readList(key: string, scope: string): unknown[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(scopedKey(key, scope)) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** A full storage must not turn the result of an upload into a failure. */
function writeList(key: string, scope: string, list: Iterable<unknown>) {
  try {
    localStorage.setItem(scopedKey(key, scope), JSON.stringify([...list]));
  } catch (err) {
    console.warn("storing the Health Connect workout list failed", err);
  }
}

/** Re-scan control for the Diagnostics page: winds `lastCheck` back so a workout skipped once
 *  (including the walk that originally prompted this whole feature) re-enters a future scan
 *  window instead of staying permanently excluded: without this, nothing short of reinstalling
 *  the app would ever let it be reconsidered. */
export function resetHealthConnectScanWindow(daysBack: 30 | 90): void {
  const scope = currentScope();
  // Without a known user the import does not run, so there is no window to change.
  if (!scope) return;
  setLastCheck(scope, new Date(Date.now() - daysBack * DAY_MS).toISOString());
  localStorage.removeItem(scopedKey(IMPORTED_WORKOUTS_KEY, scope));
  localStorage.removeItem(scopedKey(REJECTED_WORKOUTS_KEY, scope));
}

/**
 * The bpm of the nearest heart-rate sample for each route point time: Health Connect doesn't return
 * HR pre-merged onto route points. A sample more than 30 s away does not count, and of two equally
 * near samples the one listed first wins. Both lists are walked once in time order, because an hour
 * at 1 Hz has thousands of each and this runs on the UI thread.
 */
function pairHeartRate(samples: { timestamp: string; bpm: number }[], pointTimes: number[]): (number | undefined)[] {
  const sorted = samples
    .map((s, order) => ({ at: Date.parse(s.timestamp), bpm: s.bpm, order }))
    .filter((s) => Number.isFinite(s.at))
    .sort((a, b) => a.at - b.at || a.order - b.order)
    .filter((s, i, all) => s.at !== all[i - 1]?.at);
  const result = new Array<number | undefined>(pointTimes.length);
  let nearest = 0;
  for (const { at, index } of pointTimes.map((at, index) => ({ at, index })).sort((a, b) => a.at - b.at)) {
    for (let next = sorted[nearest + 1]; next; next = sorted[nearest + 1]) {
      const current = sorted[nearest]!;
      const closer = Math.abs(next.at - at) - Math.abs(current.at - at);
      if (closer > 0 || (closer === 0 && next.order > current.order)) break;
      nearest++;
    }
    const best = sorted[nearest];
    if (best && Math.abs(best.at - at) <= HR_MAX_GAP_MS) result[index] = best.bpm;
  }
  return result;
}

/** The server rejects the whole workout for one point with a missing coordinate or an unparseable
 *  timestamp, so such a point is dropped. The plugin's types declare these fields as required, but
 *  the native bridge does not always agree with them. */
function isValidPoint(r: { timestamp: string; lat: number; lng: number }): boolean {
  return (
    Number.isFinite(r.lat) &&
    Number.isFinite(r.lng) &&
    Number.isFinite(new Date(r.timestamp).getTime())
  );
}

/** The server rejects the whole workout for one value outside its limits, so such a value is sent as
 *  unknown instead. */
function withinOrNull(value: number | null | undefined, min: number, max: number): number | null {
  return value != null && value >= min && value <= max ? value : null;
}

/** The server's limits for a workout that is sent without a route. */
function isUsableAggregate(distanceM: number | undefined, durationS: number | undefined): boolean {
  return (
    withinOrNull(distanceM, RUN_LIMITS.distanceMinM, RUN_LIMITS.importDistanceMaxM) !== null &&
    withinOrNull(durationS, 0, RUN_LIMITS.durationMaxS) !== null &&
    durationS !== 0
  );
}

/** The plugin's own `.d.ts` under-declares this shape (see this file's header comment): `title`
 *  and `routeStatus` are both real fields the patched Kotlin side emits but the types don't know
 *  about yet. `routeStatus` is `undefined` only if the app is running against an unpatched build
 *  of the plugin (shouldn't happen once `patches/capacitor-health.patch` is applied, but handled
 *  defensively rather than assumed). */
interface RawHealthConnectWorkout {
  id?: string;
  sourceName: string;
  title?: string;
  workoutType: string;
  startDate: string;
  endDate: string;
  duration?: number;
  distance?: number;
  route?: { timestamp: string; lat: number; lng: number; alt?: number | null }[];
  heartRate?: { timestamp: string; bpm: number }[];
  routeStatus?: "data" | "consent_required" | "no_data";
}

export type HealthConnectSkipReason =
  | "route_consent_required"
  | "route_missing"
  | "no_usable_data"
  | "invalid_points"
  | "upload_rejected"
  | "upload_too_large";

type SkippedOutcome = { kind: "skipped"; reason: HealthConnectSkipReason; message?: string };

export type HealthConnectWorkoutOutcome =
  | { kind: "imported"; runId: string }
  | SkippedOutcome
  | { kind: "failed"; message: string };

/** One workout's full sync report row: enough to render a plain-German explanation of what
 *  happened and why (DiagnosticsPage.vue), plus a raw-data toggle for power users. */
export interface HealthConnectWorkoutReport {
  workoutId: string;
  rawWorkoutType: string;
  title: string | null;
  startDate: string;
  endDate: string;
  durationS: number;
  distanceM: number | null;
  routePointCount: number;
  routeStatus: "data" | "consent_required" | "no_data" | "unknown";
  hrSampleCount: number;
  outcome: HealthConnectWorkoutOutcome;
}

export interface HealthConnectImportResult {
  imported: number;
  skipped: number;
  /** Workouts whose upload failed (e.g. the server was unreachable). They hold back the scan time,
   *  so the next check sends them again. */
  failed: number;
  workouts: HealthConnectWorkoutReport[];
}

/** A 400 or 413 is the answer to this workout itself, so every new upload would get it again. */
function rejectionOf(err: unknown, message: string): SkippedOutcome | null {
  if (!(err instanceof ApiError)) return null;
  if (err.status === 413) return { kind: "skipped", reason: "upload_too_large" };
  return err.status === 400 ? { kind: "skipped", reason: "upload_rejected", message } : null;
}

/** fetch rejects with a TypeError if no answer arrives, and api.ts reports a timeout as status 0. */
function isUnanswered(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof ApiError && err.status === 0);
}

/** An unanswered upload can be the fault of that one workout, for example behind a proxy that cuts
 *  off a large body, so only a second request tells whether the server is gone. */
async function serverAnswers(): Promise<boolean> {
  try {
    await api.get("/api/health", { timeoutMs: PROBE_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

let inFlightImport: Promise<HealthConnectImportResult> | null = null;

/** Checks Health Connect for workouts since 7 days before the last check, and records an outcome
 *  for every workout that was not imported before. The scan time advances only if no upload failed;
 *  an upload that the server rejects for good counts as skipped.
 *  `trigger` is only shown in the sync log. A second concurrent caller gets the result of the run
 *  in flight, so that two runs never race on the same scan time. */
export function importNewHealthConnectWorkouts(trigger: SyncTrigger = "resume"): Promise<HealthConnectImportResult> {
  if (inFlightImport) return inFlightImport;
  inFlightImport = runImport(trigger).finally(() => {
    inFlightImport = null;
  });
  return inFlightImport;
}

/** Lets a caller that's about to change state `importNewHealthConnectWorkouts` reads (e.g.
 *  `resetHealthConnectScanWindow`) wait out a run it doesn't control instead of racing it:
 *  starting that change while one is in flight would let the other run's own `getLastCheck()`/
 *  `setLastCheck()` (captured before the change) clobber it. Resolves once the in-flight run
 *  settles, regardless of its outcome; a no-op if nothing is in flight. */
export async function waitForInFlightHealthConnectImport(): Promise<void> {
  if (!inFlightImport) return;
  await inFlightImport.catch(() => undefined);
}

async function runImport(trigger: SyncTrigger): Promise<HealthConnectImportResult> {
  const empty: HealthConnectImportResult = { imported: 0, skipped: 0, failed: 0, workouts: [] };
  const scope = currentScope();
  if (!scope || !(await isHealthConnectAvailable())) return empty;

  const lastCheck = getLastCheck(scope);
  const startDate = new Date(Date.parse(lastCheck) - SCAN_OVERLAP_DAYS * DAY_MS).toISOString();
  const endDate = new Date().toISOString();
  const { workouts } = (await Health.queryWorkouts({
    startDate,
    endDate,
    includeHeartRate: true,
    includeRoute: true,
    includeSteps: false,
  })) as { workouts: RawHealthConnectWorkout[] };

  let imported = 0;
  let skipped = 0;
  let failed = 0;
  const reports: HealthConnectWorkoutReport[] = [];
  const done = new Set(readList(IMPORTED_WORKOUTS_KEY, scope) as string[]);
  const rejected = new Map(readList(REJECTED_WORKOUTS_KEY, scope) as [string, SkippedOutcome][]);
  let unreachable: unknown;
  const failedBefore = new Set(readList(FAILED_WORKOUTS_KEY, scope) as string[]);
  // Those that failed before go last, so that one that always fails does not hold up the others.
  const ordered = [...workouts].sort((a, b) => Number(failedBefore.has(a.id ?? "")) - Number(failedBefore.has(b.id ?? "")));

  for (const workout of ordered) {
    // A logout or user switch during the run: the rest belongs to the next run of this user.
    if (currentScope() !== scope) return { imported, skipped, failed, workouts: reports };
    if (workout.id && done.has(workout.id)) continue;
    const heartRate = workout.heartRate ?? [];
    const rawRoute = workout.route ?? [];
    const validPoints = rawRoute.filter(isValidPoint);
    const pairedHr = pairHeartRate(heartRate, validPoints.map((r) => Date.parse(r.timestamp)));
    const points = validPoints.map((r, i) => ({
      t: r.timestamp,
      lat: r.lat,
      lon: r.lng,
      ele: withinOrNull(r.alt != null ? Number(r.alt) : null, RUN_LIMITS.elevationMinM, RUN_LIMITS.elevationMaxM),
      hr: withinOrNull(pairedHr[i], 0, RUN_LIMITS.heartRateMaxBpm),
    }));

    const routeStatus = workout.routeStatus ?? (rawRoute.length > 0 ? "data" : "no_data");
    const base = {
      workoutId: workout.id ?? "",
      rawWorkoutType: workout.workoutType,
      title: workout.title ?? workout.sourceName ?? null,
      startDate: workout.startDate,
      endDate: workout.endDate,
      durationS: workout.duration ?? 0,
      distanceM: workout.distance ?? null,
      routePointCount: points.length,
      routeStatus,
      hrSampleCount: heartRate.length,
    };

    if (!workout.id) {
      skipped++;
      reports.push({ ...base, outcome: { kind: "skipped", reason: "no_usable_data" } });
      continue;
    }

    const rejection = rejected.get(workout.id);
    if (rejection) {
      skipped++;
      reports.push({ ...base, outcome: rejection });
      continue;
    }

    const hasUsableRoute = points.length > 0;
    const hasFallbackAggregate = isUsableAggregate(workout.distance, workout.duration);

    if (!hasUsableRoute && !hasFallbackAggregate) {
      const reason: HealthConnectSkipReason =
        routeStatus === "consent_required"
          ? "route_consent_required"
          : rawRoute.length > 0
            ? "invalid_points" // every point failed isValidPoint
            : "route_missing"; // Health Connect never recorded a route for this workout
      skipped++;
      reports.push({ ...base, outcome: { kind: "skipped", reason } });
      continue;
    }

    try {
      const body: Record<string, unknown> = {
        platformId: workout.id,
        name: workout.title ?? workout.sourceName ?? null,
        workoutType: workout.workoutType,
      };
      if (hasUsableRoute) {
        body.points = points;
      } else {
        // Route-less fallback: Health Connect withheld or never recorded a route, but the watch's
        // own aggregate distance/duration (READ_DISTANCE) is usable: XP + streak credit, no rank
        // (see runImportService.ts's persistRun: no points means no independent check against the
        // claimed distance).
        body.distanceM = workout.distance;
        body.durationS = workout.duration;
        body.startedAt = workout.startDate;
      }
      // The server takes the start of the run from the first point, if there is one.
      body.localDate = localDateString(new Date(points[0]?.t ?? workout.startDate));
      // Each further upload could wait for the full timeout again.
      if (unreachable) throw unreachable;
      const run = await api.post<{ id: string }>("/api/runs/healthconnect", body, { timeoutMs: UPLOAD_TIMEOUT_MS });
      done.add(workout.id);
      failedBefore.delete(workout.id);
      writeList(IMPORTED_WORKOUTS_KEY, scope, done);
      imported++;
      reports.push({ ...base, outcome: { kind: "imported", runId: run.id } });
    } catch (err) {
      const sent = !unreachable;
      if (sent && isUnanswered(err) && !(await serverAnswers())) unreachable = err;
      // POST /api/runs/healthconnect's `detail` is either a machine-readable code (e.g.
      // "no_route_or_distance": see runImportService.ts) or plain prose for other parse
      // failures; serverErrorMessage() only translates the codes it recognizes and otherwise
      // falls back to `detail` itself, so this is safe for both.
      const message =
        err instanceof ApiError
          ? serverErrorMessage(err.detail, err.detail ?? err.message)
          : err instanceof Error
            ? err.message
            : t("healthConnect.unknownError");
      const refused = rejectionOf(err, message);
      if (refused) {
        skipped++;
        rejected.set(workout.id, refused);
        writeList(REJECTED_WORKOUTS_KEY, scope, rejected);
      } else {
        failed++;
      }
      if (sent) {
        if (refused) failedBefore.delete(workout.id);
        else failedBefore.add(workout.id);
        writeList(FAILED_WORKOUTS_KEY, scope, failedBefore);
      }
      reports.push({ ...base, outcome: refused ?? { kind: "failed", message } });
    }
  }

  // Also stored after a failure, because the default of a first check moves with the clock.
  setLastCheck(scope, failed > 0 ? lastCheck : endDate);
  const returned = new Set(workouts.map((w) => w.id));
  writeList(IMPORTED_WORKOUTS_KEY, scope, [...done].filter((id) => returned.has(id)));
  writeList(REJECTED_WORKOUTS_KEY, scope, [...rejected].filter(([id]) => returned.has(id)));
  writeList(FAILED_WORKOUTS_KEY, scope, [...failedBefore].filter((id) => returned.has(id)));
  const result: HealthConnectImportResult = { imported, skipped, failed, workouts: reports };
  recordSyncReport(trigger, startDate, endDate, result, scope);
  return result;
}
