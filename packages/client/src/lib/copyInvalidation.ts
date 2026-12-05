/**
 * Which offline copies (lib/offlineCopy.ts) each edit of the user makes wrong. A path here also
 * covers the paths and queries below it. Writes that are not listed keep every copy: above all
 * /api/sync, which only adds entries, so that a weak signal with unsent entries changes nothing.
 */
import { deleteResponseCopies } from "./idb";

const PROFILE = "/api/settings/profile";
const RUNS = ["/api/runs", "/api/history", "/api/xp", "/api/streak"];

const EDITS: [RegExp, string[]][] = [
  [/^POST \/api\/routines$/, ["/api/routines"]],
  // The history shows the routine's name.
  [/^PATCH \/api\/routines\/[^/]+$/, ["/api/routines", "/api/history"]],
  [/^DELETE \/api\/routines\/[^/]+$/, ["/api/routines"]],
  [/^(POST|DELETE) \/api\/routines\/[^/]+\/mesocycle(\/advance)?$/, ["/api/routines"]],
  [/^POST \/api\/planned-routes$/, ["/api/planned-routes"]],
  [/^(PATCH|DELETE) \/api\/planned-routes\/[^/]+$/, ["/api/planned-routes"]],
  // The profile also holds the bodyweight of today and the workouts per week of the streak.
  [/^PUT \/api\/settings\/profile$/, [PROFILE, "/api/bodyweight", "/api/streak"]],
  [/^PUT \/api\/settings\/equipment$/, ["/api/settings/equipment"]],
  [/^PUT \/api\/settings\/gym$/, ["/api/settings/gym"]],
  [/^POST \/api\/bodyweight$/, ["/api/bodyweight"]],
  [/^POST \/api\/runs(\/import|\/healthconnect)?$/, RUNS],
  [/^DELETE \/api\/runs\/[^/]+$/, RUNS],
  [
    /^(PATCH|DELETE) \/api\/workouts\/[^/]+$/,
    [
      "/api/history",
      "/api/exercises",
      "/api/ranks",
      "/api/overall-rank",
      "/api/prs",
      "/api/rank-events",
      "/api/xp",
      "/api/streak",
      "/api/readiness",
    ],
  ],
];

const covers = (edited: string, path: string) => path === edited || path.startsWith(`${edited}/`) || path.startsWith(`${edited}?`);

let sequence = 0;
const editedAt = new Map<string, number>();

/** Take it before a read, for `editedSince`. */
export const readMark = () => sequence;

/** True if an edit of `path` ran at any time after `mark`: the answer of that read can be older. */
export function editedSince(path: string, mark: number): boolean {
  return [...editedAt].some(([edited, at]) => at > mark && covers(edited, path));
}

/**
 * Call it before a write, and the returned function after it. `applied` is false only if the server
 * surely did not make the change: a write without an answer has an unknown result.
 */
export function beginEdit(method: string, requestPath: string): ((applied: boolean) => Promise<void>) | undefined {
  const route = `${method} ${requestPath.split("?")[0]}`;
  const affected = EDITS.find(([pattern]) => pattern.test(route))?.[1];
  if (!affected) return undefined;
  const mark = () => {
    sequence++;
    for (const path of affected) editedAt.set(path, sequence);
  };
  mark();
  return async (applied) => {
    mark();
    if (!applied) return;
    // A copy key is `<scope>|<path>`.
    await deleteResponseCopies((key) => affected.some((path) => covers(path, key.slice(key.indexOf("|/api/") + 1)))).catch((err) =>
      console.warn("removing offline copies failed", err),
    );
  };
}
