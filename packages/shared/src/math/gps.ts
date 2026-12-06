/**
 * GPS trackpoint math for run import: smoothing, distance, and pause-gap detection over a
 * stored per-point trackpoint array. Pure functions, no I/O: used by the server on import
 * and reusable by the client for replay math.
 */

export interface RunPoint {
  /** unix ms timestamp */
  t: number;
  lat: number;
  lon: number;
  ele?: number;
  hr?: number;
  cadence?: number;
}

const EARTH_RADIUS_M = 6_371_000;

/** Great-circle distance between two points, in meters. */
export function haversineM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/** Sum of haversineM over consecutive waypoints: the straight-line distance through an ordered
 *  point list. Used both as the server-side fallback when ORS is unavailable, and client-side for
 *  an instant provisional distance while the user is still placing waypoints on the map. */
export function pathDistanceM(points: { lat: number; lon: number }[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineM(points[i - 1]!, points[i]!);
  }
  return total;
}

/** The raw straight-line length of timed fixes, leaving out the gaps that `isMovingGap` rejects: the
 *  independent check of a stored distance, which leaves those gaps out too. */
export function movingPathDistanceM(points: { t: number; lat: number; lon: number }[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    const dtS = (cur.t - prev.t) / 1000;
    const dM = haversineM(prev, cur);
    if (dtS > 0 && isMovingGap(dtS, dM / dtS)) total += dM;
  }
  return total;
}

/** Same positive-delta-sum rule already inlined in summarizeRun, extracted since a planned route
 *  has no timestamps and so can't reuse summarizeRun directly. Returns null when no point in the
 *  array carries elevation at all (same "unknown, not zero" convention summarizeRun uses). */
export function elevationGainFrom(points: { ele?: number | null }[]): number | null {
  if (!points.some((p) => p.ele != null)) return null;
  let gain = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!.ele;
    const cur = points[i]!.ele;
    if (prev != null && cur != null && cur > prev) {
      gain += cur - prev;
    }
  }
  return gain;
}

/** Implausible for a run: points faster than this are dropped as GPS jitter/error. */
export const MAX_PLAUSIBLE_SPEED_M_S = 8;

/** An interval longer than this is a gap: it counts as movement only under the rule of
 *  `isMovingGap`. Shorter intervals are ordinary samples. */
export const PAUSE_GAP_S = 10;

/** The longest gap that can still be movement. Phones and watches record every 1 to 10 s, and
 *  battery-saving modes (ultra-trace or UltraTrac style) every 15 to 60 s, so 120 s covers those
 *  modes plus one missed fix, and a short tunnel or a GPS dropout. A longer gap is a pause, or
 *  carries the runner across a distance nobody measured (a stop and a bus ride), so it never
 *  counts, at any speed. The intervals come from general knowledge of devices, not from Liftr
 *  measurements. */
export const MAX_MOVING_GAP_S = 120;

/** Below this implied speed (m/s), a gap is a standing pause: the runner did not move, and the
 *  few metres of drift the fix shows are GPS noise. Set under any walking pace (~1 m/s). */
export const PAUSE_SPEED_M_S = 0.5;

/** Whether the interval between two raw fixes that are `dtS` seconds and `speedMps` apart (implied
 *  speed over the raw straight line) is movement. Intervals up to `PAUSE_GAP_S` always are. A
 *  longer one is when it is at most `MAX_MOVING_GAP_S` long and its speed lies between
 *  `PAUSE_SPEED_M_S` and the running ceiling. The server (`summarizeRun`) and the live screen
 *  both call this on raw points, so smoothing cannot change the verdict. */
export function isMovingGap(dtS: number, speedMps: number): boolean {
  if (dtS <= PAUSE_GAP_S) return true;
  return dtS <= MAX_MOVING_GAP_S && speedMps >= PAUSE_SPEED_M_S && speedMps <= MAX_PLAUSIBLE_SPEED_M_S;
}

/** 5-point centered moving average on lat/lon to reduce GPS jitter before distance accumulation. */
export function smoothPoints(points: RunPoint[], window = 5): RunPoint[] {
  if (points.length <= window) return points;
  const half = Math.floor(window / 2);
  return points.map((p, i) => {
    const lo = Math.max(0, i - half);
    const hi = Math.min(points.length - 1, i + half);
    const slice = points.slice(lo, hi + 1);
    const lat = slice.reduce((s, q) => s + q.lat, 0) / slice.length;
    const lon = slice.reduce((s, q) => s + q.lon, 0) / slice.length;
    return { ...p, lat, lon };
  });
}

/** `smoothPoints` per stretch of fixes that are at most `PAUSE_GAP_S` apart. A window that spans a
 *  gap would pull the fixes on both sides towards each other and shorten the way across it, and on
 *  a sparse track one window covers minutes of running. */
function smoothSegments(points: RunPoint[]): RunPoint[] {
  const out: RunPoint[] = [];
  let start = 0;
  for (let i = 1; i <= points.length; i++) {
    if (i === points.length || points[i]!.t - points[i - 1]!.t > PAUSE_GAP_S * 1000) {
      out.push(...smoothPoints(points.slice(start, i)));
      start = i;
    }
  }
  return out;
}

export interface RunSummary {
  distanceM: number;
  durationS: number;
  avgPaceSPerKm: number | null;
  avgHr: number | null;
  elevationGainM: number | null;
}

/**
 * Compute a run summary from a (possibly raw, un-smoothed) trackpoint array.
 * Drops implausible-speed jumps and excludes pauses (a gap that `isMovingGap` rejects) from both
 * distance and duration. A short gap at running speed is movement.
 * The caller is responsible for persisting `points` in full (run_points): this function
 * only derives the cached summary; it never discards the source array.
 */
export function summarizeRun(rawPoints: RunPoint[]): RunSummary {
  if (rawPoints.length < 2) {
    return { distanceM: 0, durationS: 0, avgPaceSPerKm: null, avgHr: null, elevationGainM: null };
  }
  const points = smoothSegments(rawPoints);
  let distanceM = 0;
  let movingS = 0;
  let elevationGainM = 0;
  let hrSum = 0;
  let hrCount = 0;

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    const dtS = (cur.t - prev.t) / 1000;
    if (dtS <= 0) continue;

    // The gap verdict uses the raw fixes: the smoothed ones spread a jump over several intervals.
    const rawPrev = rawPoints[i - 1]!;
    const rawCur = rawPoints[i]!;
    const rawDtS = (rawCur.t - rawPrev.t) / 1000;
    if (rawDtS > PAUSE_GAP_S && !isMovingGap(rawDtS, haversineM(rawPrev, rawCur) / rawDtS)) {
      // a pause: skip this interval's distance and time entirely
      continue;
    }

    const dM = haversineM(prev, cur);
    const speed = dM / dtS;
    if (speed > MAX_PLAUSIBLE_SPEED_M_S) {
      // GPS jitter/error spike: skip this interval's distance, but keep the time
      movingS += dtS;
      continue;
    }

    distanceM += dM;
    movingS += dtS;
    if (prev.ele != null && cur.ele != null && cur.ele > prev.ele) {
      elevationGainM += cur.ele - prev.ele;
    }
  }

  for (const p of points) {
    if (p.hr != null) {
      hrSum += p.hr;
      hrCount++;
    }
  }

  const avgPaceSPerKm = distanceM > 0 ? movingS / (distanceM / 1000) : null;

  return {
    distanceM,
    durationS: movingS,
    avgPaceSPerKm,
    avgHr: hrCount > 0 ? hrSum / hrCount : null,
    elevationGainM: rawPoints.some((p) => p.ele != null) ? elevationGainM : null,
  };
}
