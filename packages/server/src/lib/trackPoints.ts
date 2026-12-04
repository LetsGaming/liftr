import { RUN_LIMITS, type RunPoint } from "@liftr/shared";

export function addTrackPoint(points: RunPoint[], point: RunPoint): void {
  if (points.length >= RUN_LIMITS.pointsMax) throw new Error(`more than ${RUN_LIMITS.pointsMax} track points`);
  points.push(point);
}
