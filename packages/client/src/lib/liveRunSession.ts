/** The state of the one unsaved live run of a user, and the time arithmetic on it. Everything is
 *  derived from timestamps, because timers stop while the screen is off. */

import { haversineM } from "@liftr/shared";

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

/** The length of the track without the way covered during a pause, which the server does not count
 *  either. `points` are in time order. */
export function trackDistanceM(points: { t: string; lat: number; lon: number }[], pauses: PauseInterval[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const next = points[i]!;
    const from = Date.parse(prev.t);
    const to = Date.parse(next.t);
    if (!pauses.some((pause) => pause.from > from && pause.from <= to)) total += haversineM(prev, next);
  }
  return total;
}
