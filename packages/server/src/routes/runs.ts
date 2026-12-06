import { localDateSchema, RUN_LIMITS } from "@liftr/shared";
import { z } from "zod";
import type { AppDb } from "../db.js";
import { NotFoundError } from "../lib/errors.js";
import { userRateLimit } from "../lib/rateLimit.js";
import { findRecentRuns, findRunById, findRunPoints, findRunsPage } from "../repositories/runRepository.js";
import {
  importHealthConnectRun,
  importRunFile,
  logManualRun,
  RunParseError,
  UnsupportedFileFormatError,
  FileHashMismatchError,
} from "../services/runImportService.js";
import { deleteRunAndRebuild } from "../services/runRankService.js";
import type { ZodFastifyInstance } from "../types.js";
import { activityTypeSchema, boundedNumber } from "../schemas.js";

/**
 * Running: import a GPX you own, or log a run manually with no file. Both paths converge on the
 * same `runs` + `run_points` tables and the same history/streak plumbing: a manual entry and an
 * imported one are indistinguishable downstream. See services/runImportService.ts for the shared
 * write path all three creation routes share.
 */

const manualRunInput = z.object({
  name: z.string().nullable().optional(),
  startedAt: z.coerce.date(),
  // Far beyond any real run, but finite so that XP and level math stay in range.
  distanceM: boundedNumber(RUN_LIMITS.distanceMinM, RUN_LIMITS.manualDistanceMaxM),
  durationS: boundedNumber(0, RUN_LIMITS.durationMaxS).positive(),
  plannedRouteId: z.string().nullable().optional(),
  elevationGainM: boundedNumber(RUN_LIMITS.elevationMinM, RUN_LIMITS.elevationMaxM).nullable().optional(),
  activityType: activityTypeSchema.default("run"),
  localDate: localDateSchema,
});

const healthConnectPointSchema = z.object({
  t: z.coerce.date(),
  lat: boundedNumber(-90, 90),
  lon: boundedNumber(-180, 180),
  ele: boundedNumber(RUN_LIMITS.elevationMinM, RUN_LIMITS.elevationMaxM).nullable().optional(),
  hr: boundedNumber(0, RUN_LIMITS.heartRateMaxBpm).nullable().optional(),
});

// Health Connect import: the client (capacitor-health's queryWorkouts, called from the app
// itself: no separate companion app needed) already resolved a workout's route + HR samples
// into this shape. `platformId` is Health Connect's own record id, reused as the idempotency key
// (same clientId-uniqueness pattern as every other write path) so re-checking on app resume never
// creates duplicate runs for a workout already imported. `workoutType` is Health Connect's own
// raw exercise-type string (e.g. "RUNNING", "WALKING", "BIKING"): classified server-side, see
// runImportService.ts's `classifyHealthConnectWorkoutType`.
//
// `points` may be empty for a workout Health Connect withheld the route for (consent gate not
// granted, or no route recorded at all): in that case `distanceM`/`durationS` (the watch's own
// aggregate, requested via READ_DISTANCE) are the fallback, and `startedAt` is required since
// there's no first point to derive it from. At least one of "points" or "distanceM+durationS"
// must be present; the service rejects a payload with neither.
export const healthConnectRunInput = z.object({
  platformId: z.string().min(1),
  name: z.string().nullable().optional(),
  workoutType: z.string().min(1),
  startedAt: z.coerce.date().optional(),
  distanceM: boundedNumber(RUN_LIMITS.distanceMinM, RUN_LIMITS.importDistanceMaxM).optional(),
  durationS: boundedNumber(0, RUN_LIMITS.durationMaxS).positive().optional(),
  points: z.array(healthConnectPointSchema).max(RUN_LIMITS.pointsMax).default([]),
  localDate: localDateSchema,
});

/** A long watch route is far larger than the app-wide body limit. */
const HEALTH_CONNECT_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

/** The text fields that the app's live recorder sends before the file. */
const importFields = z.object({
  clientId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
  name: z.string().optional(),
  plannedRouteId: z.string().min(1).optional(),
  timeZone: z.string().optional(),
  fileHash: z.string().regex(/^[A-Fa-f0-9]{64}$/).optional(),
});

/** The values of the multipart text fields. A repeated field counts as absent. */
function textFields(fields: Record<string, unknown>) {
  const values = Object.entries(fields).flatMap(([key, field]) => {
    const part = field as { type?: string; value?: unknown } | undefined;
    return part?.type === "field" ? [[key, part.value] as const] : [];
  });
  return Object.fromEntries(values);
}

const runIdParams = z.object({ id: z.string() });
const okResponse = z.object({ ok: z.literal(true) });

const runResponse = z.object({
  id: z.string(),
  source: z.enum(["gpx", "fit", "manual", "healthconnect"]),
  activityType: activityTypeSchema,
  name: z.string().nullable(),
  startedAt: z.date(),
  distanceM: z.number(),
  durationS: z.number(),
  avgPaceSPerKm: z.number().nullable(),
  avgHr: z.number().nullable(),
  elevationGainM: z.number().nullable(),
  plannedRouteId: z.string().nullable(),
  clientId: z.string(),
});

const runPointResponse = z.object({
  runId: z.string(),
  idx: z.number(),
  t: z.date(),
  lat: z.number(),
  lon: z.number(),
  ele: z.number().nullable(),
  hr: z.number().nullable(),
  cadence: z.number().nullable(),
});

const RUNS_PAGE_DEFAULT = 50;
const RUNS_PAGE_MAX = 100;

const encodeRunCursor = (run: { startedAt: Date; id: string }) =>
  Buffer.from(`${run.startedAt.getTime()}.${run.id}`).toString("base64url");

function decodeRunCursor(cursor: string): { startedAt: Date; id: string } | null {
  const match = /^(\d{1,16})\.([\w-]{1,64})$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  return match ? { startedAt: new Date(Number(match[1])), id: match[2]! } : null;
}

const runsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(RUNS_PAGE_MAX).optional(),
  cursor: z.string().refine((c) => decodeRunCursor(c) !== null, "invalid cursor").optional(),
});

export function registerRunRoutes(app: ZodFastifyInstance, db: AppDb) {
  // Without `limit` and `cursor` the answer stays the plain array of the newest 50 runs, which
  // is what older clients read. With either one it is a page: `{ items, nextCursor }`.
  app.get(
    "/api/runs",
    {
      schema: {
        querystring: runsQuery,
        response: { 200: z.union([z.array(runResponse), z.object({ items: z.array(runResponse), nextCursor: z.string().nullable() })]) },
      },
    },
    async (req) => {
      const { limit, cursor } = req.query;
      if (limit === undefined && cursor === undefined) return findRecentRuns(db, req.userId);
      const size = limit ?? RUNS_PAGE_DEFAULT;
      const rows = await findRunsPage(db, req.userId, size + 1, cursor ? decodeRunCursor(cursor)! : undefined);
      const items = rows.slice(0, size);
      const last = items.at(-1);
      return { items, nextCursor: rows.length > size && last ? encodeRunCursor(last) : null };
    },
  );

  // GET /api/runs/:id: includes the full point array, needed for both the route map and replay.
  app.get(
    "/api/runs/:id",
    { schema: { params: runIdParams, response: { 200: runResponse.extend({ points: z.array(runPointResponse) }) } } },
    async (req) => {
      const run = await findRunById(db, req.userId, req.params.id);
      if (!run) throw new NotFoundError();
      const points = await findRunPoints(db, req.params.id);
      return { ...run, points };
    },
  );

  // POST /api/runs/import: multipart GPX or FIT file upload. Multipart bodies aren't JSON, so
  // this can't carry a `schema.body` the way the JSON routes do: validation happens inline.
  // Rate-limited: parsing a file is real CPU work, unlike the plain JSON routes above.
  app.post("/api/runs/import", { config: userRateLimit(20, "1 minute") }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.code(400).send({ error: "no_file" });
    const buffer = await file.toBuffer();
    // toBuffer() returns a cut file without an error when a chunk ends exactly at the size limit.
    if (file.file.truncated) throw new req.server.multipartErrors.RequestFileTooLargeError();
    const details = importFields.safeParse(textFields(file.fields));
    if (!details.success) return reply.code(400).send({ error: "invalid_request" });

    try {
      const run = await importRunFile(db, req.userId, file.filename, buffer, details.data);
      // A file that was stored before is not an error: the same run comes back, marked.
      reply.code(run.alreadyImported ? 200 : 201);
      return run;
    } catch (err) {
      if (err instanceof FileHashMismatchError) {
        return reply.code(400).send({ error: "file_hash_mismatch" });
      }
      if (err instanceof UnsupportedFileFormatError) {
        return reply.code(400).send({ error: "unsupported_format", detail: err.message });
      }
      if (err instanceof RunParseError) {
        req.log.warn({ detail: err.message, fileBytes: buffer.length }, "run file rejected");
        return reply.code(400).send({ error: "parse_failed", detail: err.message });
      }
      throw err;
    }
  });

  // POST /api/runs/healthconnect: native in-app import via capacitor-health. Rate-limited like
  // the other run-creation routes for generic abuse prevention (not an external paid API, but
  // still a DB write triggering rank/streak/XP recompute).
  app.post(
    "/api/runs/healthconnect",
    {
      bodyLimit: HEALTH_CONNECT_BODY_LIMIT_BYTES,
      config: userRateLimit(20, "1 minute"),
      schema: { body: healthConnectRunInput },
    },
    async (req, reply) => {
      try {
        return await importHealthConnectRun(db, req.userId, {
          platformId: req.body.platformId,
          name: req.body.name ?? null,
          rawWorkoutType: req.body.workoutType,
          startedAt: req.body.startedAt ?? null,
          distanceM: req.body.distanceM ?? null,
          durationS: req.body.durationS ?? null,
          points: req.body.points,
          localDate: req.body.localDate,
        });
      } catch (err) {
        if (err instanceof RunParseError) {
          return reply.code(400).send({ error: "parse_failed", detail: err.message });
        }
        throw err;
      }
    },
  );

  /**
   * DELETE /api/runs/:id. Cascades to run_points via FK and rebuilds the rank bucket the run counted
   * in. Leaves that date's streak credit alone even if this was the day's only run.
   */
  app.delete(
    "/api/runs/:id",
    { schema: { params: runIdParams, response: { 200: okResponse } } },
    async (req) => {
      await deleteRunAndRebuild(db, req.userId, req.params.id);
      return { ok: true as const };
    },
  );

  // POST /api/runs: manual fallback for runs without a file. Rate-limited for generic abuse
  // prevention, matching /api/runs/import's limit.
  app.post("/api/runs", { config: userRateLimit(20, "1 minute"), schema: { body: manualRunInput } }, async (req, reply) => {
    const run = await logManualRun(db, req.userId, {
      name: req.body.name ?? null,
      startedAt: req.body.startedAt,
      distanceM: req.body.distanceM,
      durationS: req.body.durationS,
      plannedRouteId: req.body.plannedRouteId ?? null,
      elevationGainM: req.body.elevationGainM ?? null,
      activityType: req.body.activityType,
      localDate: req.body.localDate,
    });
    reply.code(201);
    return run;
  });
}
