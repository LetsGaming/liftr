/** The state of the one unsaved live run of a user, and the time arithmetic on it. Everything is
 *  derived from timestamps, because timers stop while the screen is off. */

import { haversineM, isMovingGap, MAX_PLAUSIBLE_SPEED_M_S } from "@liftr/shared";

export interface PauseInterval {
  from: number;
  /** null while the pause lasts. */
  to: number | null;
}

export interface LiveRunSession {
  /** Names the recording on this device, and makes its upload happen only once. */
  clientId: string;
  name: string | null;
  plannedRouteId: string | null;
  startedAtMs: number;
  pauses: PauseInterval[];
  /** Set from the finish tap until the server has the run or the user discards it. */
  finishedAtMs: number | null;
}

export const isPausedAt = (session: LiveRunSession, t: number) =>
  session.pauses.some((pause) => t >= pause.from && (pause.to === null || t < pause.to));

export const openPause = (session: LiveRunSession) => session.pauses.find((pause) => pause.to === null);

/** Whether a fix taken at `t` belongs to the run. */
export const isRecordedAt = (session: LiveRunSession, t: number) =>
  t >= session.startedAtMs && (session.finishedAtMs === null || t <= session.finishedAtMs) && !isPausedAt(session, t);

export function elapsedMsAt(session: LiveRunSession, now: number): number {
  const end = session.finishedAtMs ?? now;
  const pausedMs = session.pauses.reduce((sum, p) => sum + Math.max(0, Math.min(p.to ?? end, end) - p.from), 0);
  return Math.max(0, end - session.startedAtMs - pausedMs);
}

/** The length of the track as the server will store it, nearly: both apply `isMovingGap` to the raw
 *  fixes and skip an interval above the running speed ceiling, so a pause, a long gap and a jump
 *  add nothing here either. The one difference is that the server smooths the fixes before it adds
 *  the distance, so the stored figure can be a little different. `points` are in time order. */
export function trackDistanceM(points: { t: string; lat: number; lon: number }[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const next = points[i]!;
    const dtS = (Date.parse(next.t) - Date.parse(prev.t)) / 1000;
    if (dtS <= 0) continue;
    const dM = haversineM(prev, next);
    const speed = dM / dtS;
    if (isMovingGap(dtS, speed) && speed <= MAX_PLAUSIBLE_SPEED_M_S) total += dM;
  }
  return total;
}
