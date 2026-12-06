import { localDateString } from "@liftr/shared";
import { api, apiBase, getToken } from "../lib/api";
import { assertSecureServer } from "../lib/serverSecurity";
import { beginEdit } from "../lib/copyInvalidation";
import { getWithCopy } from "../lib/offlineCopy";

export interface RunPoint {
  idx: number;
  t: string;
  lat: number;
  lon: number;
  ele: number | null;
  hr: number | null;
  cadence: number | null;
}

/** One accepted fix of a live run (useLiveRun.ts): same shape as RunPoint minus the
 *  server-assigned `idx` (ordering is implicit: array order === recording order). */
export interface PhoneGpsRunPoint {
  t: string;
  lat: number;
  lon: number;
  ele: number | null;
  hr: number | null;
  cadence: number | null;
}

export interface RunSummary {
  id: string;
  source: "gpx" | "fit" | "manual" | "healthconnect";
  /** "run"/"walk"/"hike" get their own rank ladder; "other" earns XP + streak only. See
   *  @liftr/shared's cardioActivities.ts for the full registry. */
  activityType: "run" | "walk" | "hike" | "other";
  name: string | null;
  startedAt: string;
  distanceM: number;
  durationS: number;
  avgPaceSPerKm: number | null;
  avgHr: number | null;
  elevationGainM: number | null;
  plannedRouteId: string | null;
}

export interface RunDetail extends RunSummary {
  points: RunPoint[];
}

export function getRuns(): Promise<RunSummary[]> {
  return getWithCopy<RunSummary[]>("/api/runs");
}

export function getRunDetail(id: string): Promise<RunDetail> {
  return api.get<RunDetail>(`/api/runs/${id}`);
}

/** Multipart upload: the one call in this service that can't go through the shared `api`
 *  wrapper (JSON-only), so it builds the request directly, same auth-header convention as
 *  every other call. */
export async function importRunFile(file: File, fields: Record<string, string> = {}): Promise<RunSummary> {
  assertSecureServer(apiBase());
  const token = getToken();
  const form = new FormData();
  // The server reads only the fields that come before the file.
  // With it, the server finds the local day of the start time that the file holds.
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  if (timeZone) form.append("timeZone", timeZone);
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  form.append("file", file);
  const edit = beginEdit("POST", "/api/runs/import");
  const res = await fetch(apiBase() + "/api/runs/import", {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  await edit?.(res.ok || res.status === 504);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail ?? body.error ?? `import failed: ${res.status}`);
  }
  return (await res.json()) as RunSummary;
}

/** Keeps the upload far below the server's size limit: more digits than this are noise. */
const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

/** Turns a live-tracked point buffer into a minimal single-segment GPX 1.1 document, so a
 *  phone-GPS live run can go through the exact same server-side import pipeline (parse ->
 *  plausibility gate -> rank recompute) a real GPX file upload does, instead of a second,
 *  parallel ingestion path that would need to re-implement all of that gating itself. */
function buildGpxFromPoints(points: PhoneGpsRunPoint[]): string {
  const trkpts = points
    .map((p) => {
      const ele = p.ele != null ? `<ele>${round(p.ele, 1)}</ele>` : "";
      return `<trkpt lat="${round(p.lat, 7)}" lon="${round(p.lon, 7)}">${ele}<time>${p.t}</time></trkpt>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="liftr"><trk><trkseg>${trkpts}</trkseg></trk></gpx>`;
}

export interface LiveRunUpload {
  /** The same value on every retry, so the server stores the run once. */
  clientId: string;
  name: string | null;
  plannedRouteId: string | null;
  points: PhoneGpsRunPoint[];
}

export function submitLiveRun({ clientId, name, plannedRouteId, points }: LiveRunUpload): Promise<RunSummary> {
  const file = new File([buildGpxFromPoints(points)], "live-run.gpx", { type: "application/gpx+xml" });
  return importRunFile(file, { clientId, name: name ?? "", ...(plannedRouteId ? { plannedRouteId } : {}) });
}

export function logManualRun(input: {
  name: string | null;
  startedAt: string;
  distanceM: number;
  durationS: number;
  plannedRouteId?: string | null;
  elevationGainM?: number | null;
}): Promise<RunSummary> {
  return api.post("/api/runs", { ...input, localDate: localDateString(new Date(input.startedAt)) });
}

/** Runs *do* feed rank now (see server's `services/runRankService.ts`), but deleting one still
 *  doesn't need a client-side recompute trigger, unlike logging one: `runRanks`/`runPrs` are
 *  caches of the *current* best derived from the surviving history, not an append-only ledger
 *  that needs pruning on delete. The next run logged in that category recomputes from whatever
 *  history remains: see runRankStore.ts. */
export function deleteRun(id: string): Promise<void> {
  return api.del(`/api/runs/${id}`);
}
