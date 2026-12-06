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

export interface RunsPage {
  items: RunSummary[];
  nextCursor: string | null;
}

const RUNS_PAGE_SIZE = 50;

/** The first page has an offline copy under the old path; later pages are online only, like
 *  the history feed. A copy that an older version stored is a plain array: it is the last page. */
export async function getRuns(cursor?: string | null): Promise<RunsPage> {
  const size = `/api/runs?limit=${RUNS_PAGE_SIZE}`;
  const answer = cursor
    ? await api.get<RunsPage | RunSummary[]>(`${size}&cursor=${encodeURIComponent(cursor)}`)
    : await getWithCopy<RunsPage | RunSummary[]>("/api/runs", size);
  return Array.isArray(answer) ? { items: answer, nextCursor: null } : answer;
}

export function getRunDetail(id: string): Promise<RunDetail> {
  return api.get<RunDetail>(`/api/runs/${id}`);
}

/** Multipart upload: the one call in this service that can't go through the shared `api`
 *  wrapper (JSON-only), so it builds the request directly, same auth-header convention as
 *  every other call. */
export async function importRunFile(file: File, fields: Record<string, string> = {}): Promise<RunImportResult> {
  assertSecureServer(apiBase());
  const token = getToken();
  const form = new FormData();
  // The server reads only the fields that come before the file.
  // With it, the server finds the local day of the start time that the file holds.
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  if (timeZone) form.append("timeZone", timeZone);
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  // A run with its own upload id keeps it. The server hashes the file too and checks this value.
  const fileHash = fields.clientId ? null : await sha256Hex(file);
  if (fileHash) form.append("fileHash", fileHash);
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
  return (await res.json()) as RunImportResult;
}

/** `alreadyImported` is true when the server held this file or upload id before. */
export type RunImportResult = RunSummary & { alreadyImported?: boolean };

/** Null where Web Crypto is missing (an insecure context): the server hashes the file itself. */
async function sha256Hex(file: File): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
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

export function submitLiveRun({ clientId, name, plannedRouteId, points }: LiveRunUpload): Promise<RunImportResult> {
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

/** The server rebuilds the run's rank bucket in the same request. */
export function deleteRun(id: string): Promise<void> {
  return api.del(`/api/runs/${id}`);
}
