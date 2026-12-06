import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import staticFiles, { type FastifyStaticOptions } from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";
import { existsSync } from "node:fs";
import path from "node:path";
import { z, ZodError } from "zod";
import { syncCardioStandards } from "@liftr/db";
import { RUN_LIMITS } from "@liftr/shared";
import { registerAuthGate } from "./auth.js";
import { db } from "./db.js";
import { env } from "./env.js";
import { dbErrorReporter, fileErrorReporter } from "./lib/errorReporters.js";
import { reportError, type ErrorReporter } from "./lib/errorReporting.js";
import { COMMON_PASSWORD_MESSAGE } from "./lib/commonPasswords.js";
import { ConflictError, NotFoundError, ServerBusyError, UnknownExerciseError } from "./lib/errors.js";
import { recomputeAllCardioRanks } from "./services/runRankService.js";
import { rebuildAllHistoryWithRetry } from "./services/historyRebuildService.js";
import { backfillRankTrainingDates } from "./services/rankTrainingDates.js";
import { repairStoredRuns } from "./services/startupRepair.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerDiagnosticsRoutes } from "./routes/diagnostics.js";
import { registerBodyweightRoutes } from "./routes/bodyweight.js";
import { loggedUrl, registerExternalProxyRoutes, TILE_ROUTE_URL } from "./routes/externalProxy.js";
import { buildUserAgent, redactedUrl } from "./lib/upstreamFetch.js";
import { registerExerciseRoutes } from "./routes/exercises.js";
import { registerExportRoutes } from "./routes/export.js";
import { registerHistoryRoutes } from "./routes/history.js";
import { registerMemberRoutes } from "./routes/members.js";
import { registerMesocycleRoutes } from "./routes/mesocycles.js";
import { registerOverallRankRoutes } from "./routes/overallRank.js";
import { registerPlannedRouteRoutes } from "./routes/plannedRoutes.js";
import { registerPrRoutes } from "./routes/prs.js";
import { registerRankEventsRoutes } from "./routes/rankEvents.js";
import { registerRankRoutes } from "./routes/ranks.js";
import { registerReadinessRoutes } from "./routes/readiness.js";
import { registerRoutineRoutes } from "./routes/routines.js";
import { registerRoutineSuggestionRoutes } from "./routes/routineSuggestions.js";
import { registerOverallRunnerRankRoutes } from "./routes/runOverallRank.js";
import { registerRunPrRoutes } from "./routes/runPrs.js";
import { registerRunRankRoutes } from "./routes/runRanks.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerStreakRoutes } from "./routes/streak.js";
import { registerSyncRoutes } from "./routes/sync.js";
import { registerWorkoutRoutes } from "./routes/workouts.js";
import { registerXpRoutes } from "./routes/xp.js";

/** The client sends one file and no fields, so the field limits are tight. */
export const MULTIPART_LIMITS = {
  fileSize: RUN_LIMITS.importFileMaxMiB * 1024 * 1024,
  files: 1,
  fields: 10,
  fieldSize: 1024,
};

/**
 * Validation/serialization + the one error handler: typed failures map to responses here,
 * nothing else leaks internals. Factored out of buildApp() so tests can get a real, isolated app
 * instance (`registerXRoutes(app, testDb)` on a bare Fastify()) that exercises the same
 * validation/error behavior as production, without the singleton db/static-file wiring below.
 */
/** Called only for the genuinely-unexpected (500) branch below. Every typed/expected error above
 *  it (validation, not-found, conflict, rate-limit, other client errors) returns before reaching this,
 *  same as it never reaching `request.log.error`. Defaults to a no-op so every test file that
 *  builds its own bare `configureApp(Fastify())` (see this function's own doc comment) keeps
 *  working unchanged; `buildApp` below is the only caller that passes a real one. */
/** The native app's WebView origin is Capacitor's own localhost (android: https, ios: capacitor:),
 *  never the deployment's domain, so a locked-down LIFTR_ALLOWED_ORIGINS would otherwise silently
 *  break every APK. Safe to always allow: auth is a bearer header out of localStorage, which no
 *  other origin can read regardless of CORS. */
export const NATIVE_APP_ORIGINS = ["https://localhost", "capacitor://localhost"];

export function corsOrigin(allowed: string[] | null): string[] | true {
  return allowed ? [...allowed, ...NATIVE_APP_ORIGINS] : true;
}

/** Collapses repeated validation issues (e.g. one bad field on every point of a 1000+ point
 *  route) into a single "(xN)" summary per distinct path shape + message, so one malformed array
 *  field can't blow up the log line or the 400 body sent back to the client. `error.validation`
 *  is fastify-type-provider-zod's per-issue array (instancePath/message, ajv-shaped); a raw
 *  ZodError's `.issues` is handled too for anywhere still throwing one directly. */
export function summarizeValidationError(error: FastifyError | ZodError): string {
  const issues =
    "validation" in error && Array.isArray(error.validation)
      ? error.validation.map((v) => ({ path: String(v.instancePath ?? "").replace(/^\//, ""), message: String(v.message) }))
      : error instanceof ZodError
        ? error.issues.map((i) => ({ path: i.path.join("/"), message: i.message }))
        : null;
  if (!issues) return error.message;

  const counts = new Map<string, number>();
  for (const issue of issues) {
    const path = issue.path.replace(/\/\d+(?=\/|$)/g, "/*");
    const key = `${path}: ${issue.message}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, count]) => (count > 1 ? `${key} (x${count})` : key)).join(", ");
}

/** Same raw-issues source `summarizeValidationError` uses, checked before that function's
 *  path-shape collapsing so the exact refine message can still be matched 1:1. */
function hasCommonPasswordIssue(error: FastifyError | ZodError): boolean {
  const messages =
    "validation" in error && Array.isArray(error.validation)
      ? error.validation.map((v) => String(v.message))
      : error instanceof ZodError
        ? error.issues.map((i) => i.message)
        : [];
  return messages.includes(COMMON_PASSWORD_MESSAGE);
}

/** Applies when someone opens an image file directly. An img tag or a CSS background ignores it. */
export const IMAGES_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export function imagesStaticOptions(root: string): FastifyStaticOptions {
  return {
    root,
    prefix: "/images/",
    decorateReply: false,
    setHeaders: (res) => {
      res.header("Content-Security-Policy", IMAGES_CSP);
      res.header("X-Content-Type-Options", "nosniff");
    },
  };
}

export function configureApp(
  app: FastifyInstance,
  opts?: { onUnexpectedError?: (error: FastifyError, request: FastifyRequest) => void },
) {
  const onUnexpectedError = opts?.onUnexpectedError ?? (() => {});
  const typedApp = app.withTypeProvider<ZodTypeProvider>();
  typedApp.setValidatorCompiler(validatorCompiler);
  typedApp.setSerializerCompiler(serializerCompiler);

  // Behind a proxy that is not trusted, every client has the proxy's address, so the login limit
  // is shared by everyone. One warning per start tells the operator, with no header value in it.
  let warnedAboutForwarding = false;
  typedApp.addHook("onRequest", async (request) => {
    if (warnedAboutForwarding || request.ips !== undefined || !request.headers["x-forwarded-for"]) return;
    warnedAboutForwarding = true;
    request.log.warn(
      "a request carries X-Forwarded-For but no proxy is trusted, so all clients share the proxy address and its login limit; set LIFTR_TRUST_PROXY to the proxy address",
    );
  });

  // API answers hold private data, so no browser or proxy may store one. It decides on the matched
  // route, like the auth gate (auth.ts).
  typedApp.addHook("onSend", async (request, reply, payload) => {
    const route = request.routeOptions.url;
    // A tile may be kept by the browser. Every other answer of the tile route may not.
    if (route?.startsWith("/api/") && !(route === TILE_ROUTE_URL && reply.statusCode === 200)) reply.header("Cache-Control", "no-store");
    return payload;
  });

  // Zod validation failures (now thrown by the compiler above instead of each route's own
  // `.parse()`) and the service layer's typed NotFoundError/ConflictError map to a clean status
  // + body; anything else is a genuinely unexpected failure, logged with its real stack
  // server-side but returned to the client as a bare 500 with no internal detail.
  typedApp.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ZodError || error.code === "FST_ERR_VALIDATION") {
      // The passwordSchema refine (routes/auth.ts) fails validation the same way any other Zod
      // issue does: it is recognized here by its exact message so the client can show a dedicated
      // "password too weak" message via a real error code instead of string-matching the
      // generic `invalid_request` detail text.
      if (hasCommonPasswordIssue(error)) {
        return reply.code(400).send({ error: "password_too_common" });
      }
      // Always logged, not gated behind env.verboseLogging like the onResponse hook below. A
      // 400 body reaches the client with this same `detail`, but without this, the *server*
      // side of a validation failure was otherwise unlogged entirely by default, making a
      // recurring client-side bug (a bad request shape from a real device) undiagnosable from
      // server logs alone. Issues are collapsed by path shape (summarizeValidationError) since a
      // single bad field on every point of a long route would otherwise produce one issue per
      // point.
      const detail = summarizeValidationError(error);
      request.log.warn({ method: request.method, url: loggedUrl(request), detail }, "request validation failed");
      return reply.code(400).send({ error: "invalid_request", detail });
    }
    if (error instanceof NotFoundError) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (error instanceof UnknownExerciseError) {
      return reply.code(400).send({ error: "unknown_exercise" });
    }
    if (error instanceof ConflictError) {
      return reply.code(409).send({ error: "conflict", detail: error.message });
    }
    if (error instanceof ServerBusyError) {
      // Its own code: this clears in seconds, unlike a spent rate limit.
      return reply.code(429).send({ error: "server_busy" });
    }
    if (error.statusCode === 429) {
      // Thrown by @fastify/rate-limit (see routes/auth.ts's per-route config): a real client
      // condition, not a server failure, so it must not fall through to the generic 500 below.
      return reply.code(429).send({ error: "rate_limited" });
    }
    // Fastify and its plugins (body parser, multipart, static) mark a bad request with a 4xx
    // statusCode. Reporting those would let anyone fill the error log.
    const status = error.statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      request.log.warn({ code: error.code, statusCode: status, message: error.message }, "client error");
      return reply.code(status).send({ error: status === 413 ? "payload_too_large" : "bad_request" });
    }
    request.log.error(error);
    onUnexpectedError(error, request);
    return reply.code(500).send({ error: "internal_error" });
  });

  return typedApp;
}

export async function buildApp() {
  // Both reporters are free (no external service): a capped DB table (backs the owner-only
  // Diagnostics panel, routes/diagnostics.ts) and a JSON-lines file in the same persistent volume
  // as the DB (see errorReporters.ts). See lib/errorReporting.ts's doc comment for how a future
  // self-hosted Sentry-compatible sink would slot into this same array.
  const errorReporters: ErrorReporter[] = [
    dbErrorReporter(db),
    fileErrorReporter(path.join(path.dirname(path.resolve(process.cwd(), env.dbPath)), "logs", "errors.log")),
  ];

  // Fastify's built-in per-request logging (incoming + completed, both at 'info') logs
  // unconditionally regardless of status code: fine in production, but it turns a dev/seed run
  // into a log line per asset/API call. Muted by default (env.verboseLogging): disable the
  // built-in logging and replace it with a targeted onResponse hook that only logs 4xx/5xx, so a
  // real failure still shows up without the noise of every 200.
  const app = configureApp(
    Fastify({
      // The tile token sits in the query of every tile url, so no log line may carry the raw url.
      logger: {
        level: env.verboseLogging ? "info" : "warn",
        serializers: {
          req: (req: { method?: string; url?: string; hostname?: string; remoteAddress?: string }) => ({
            method: req.method,
            url: redactedUrl(req.url ?? ""),
            hostname: req.hostname,
            remoteAddress: req.remoteAddress,
          }),
        },
      },
      disableRequestLogging: !env.verboseLogging,
      // 1MB, Fastify's own default, made explicit rather than implicit so an oversized request
      // cleanly 413s instead of surfacing as a bare, unexplained 500.
      bodyLimit: 1_048_576,
      trustProxy: env.trustProxy,
    }),
    {
      onUnexpectedError: (error, request) => {
        void reportError(
          errorReporters,
          error,
          { method: request.method, url: loggedUrl(request), statusCode: 500 },
          (err) => request.log.error({ err }, "error reporter failed"),
        );
      },
    },
  );
  if (!env.verboseLogging) {
    app.addHook("onResponse", async (request, reply) => {
      if (reply.statusCode >= 400) {
        request.log.warn({ statusCode: reply.statusCode, method: request.method, url: loggedUrl(request) }, "request failed");
      }
    });
  }

  await app.register(cors, { origin: corsOrigin(env.allowedOrigins) });
  await app.register(helmet, {
    // This server also directly serves the built client PWA as static files (see the
    // clientDistRoot wiring below). Helmet's default CSP would block that app's own inline
    // styles/scripts if left at full strictness. contentSecurityPolicy: false here keeps the
    // scope of this task to the two headers the audit specifically flagged as missing
    // (X-Content-Type-Options, X-Frame-Options) plus HSTS; a hand-tuned CSP for the client bundle
    // is a separate, larger task if wanted later.
    contentSecurityPolicy: false,
    // Helmet's default CORP ("same-origin") would block the native/Capacitor client from loading
    // exercise-catalog images, which it fetches from this server's own absolute (cross-origin, from
    // the app's point of view) URL; see apiBase() in packages/client/src/lib/api.ts. Auth here is
    // a bearer header, not cookies, so CORP's ambient-credential protection doesn't apply anyway.
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });
  await app.register(rateLimit, { global: false }); // opt-in per route below, not applied by default
  await app.register(multipart, { limits: MULTIPART_LIMITS });

  // Paths in env.ts are resolved relative to process.cwd() (the package's own directory when
  // run via `pnpm --filter @liftr/server dev/start`), matching how LIFTR_DB_PATH already
  // works; they are NOT relative to this file's location, which differs between tsx (src/) and the
  // built output (dist/) and previously produced wrong double-nested paths.
  const imagesRoot = path.resolve(process.cwd(), env.imagesDir);
  const clientDistRoot = path.resolve(process.cwd(), env.clientDistDir);

  // Mirrored catalog images; never hotlink third parties at runtime.
  // Missing in a fresh checkout until `pnpm ingest --images` has run, so don't fail startup.
  if (existsSync(imagesRoot)) {
    await app.register(staticFiles, imagesStaticOptions(imagesRoot));
  } else {
    app.log.warn(`images dir ${imagesRoot} does not exist yet, run \`pnpm ingest --images\``);
  }

  // serves the built PWA client in production (single self-hosted origin). In dev, the client
  // runs on its own Vite server and proxies /api here instead, so this dir won't exist yet.
  if (existsSync(clientDistRoot)) {
    await app.register(staticFiles, { root: clientDistRoot, prefix: "/", decorateReply: true });
  } else {
    app.log.warn(`client dist ${clientDistRoot} does not exist yet, run \`pnpm --filter @liftr/client build\``);
  }

  registerAuthGate(app, db);

  // A failed repair leaves the rows as they are and must not take the app down.
  try {
    repairStoredRuns(db, env.dbPath, app.log);
  } catch (err) {
    app.log.error({ err }, "startup repair of runs failed");
  }

  // Before anything recomputes a rank: a row without a training date shows no decay.
  try {
    backfillRankTrainingDates(db);
  } catch (err) {
    app.log.error({ err }, "dating stored ranks failed, so they show no decay until the next start dates them");
  }

  // Self-heals `run_standards`: an install that predates walk/hike becoming rankable activities
  // never got those rows (the ingest bootstrap only fills an empty `run_standards` table),
  // leaving every walk/hike rank recompute silently returning null forever.
  // Cheap no-op on the overwhelmingly common already-in-sync boot; a failure here must never take
  // the app down, since run_standards/run_ranks are derived caches, never the source of truth.
  try {
    const { changed } = await syncCardioStandards(db);
    if (changed) {
      app.log.info("run_standards was out of sync at boot, resyncing and recomputing cardio ranks");
      const { recomputed, skipped } = await recomputeAllCardioRanks(db);
      app.log.info({ recomputed, skipped }, "cardio rank recompute after run_standards resync complete");
    }
  } catch (err) {
    app.log.error({ err }, "cardio standards self-heal failed");
  }

  registerAuthRoutes(app, db, { setupCode: env.setupCode });
  registerMemberRoutes(app, db);
  registerDiagnosticsRoutes(app, db, imagesRoot);
  registerExerciseRoutes(app, db, imagesRoot);
  registerRoutineRoutes(app, db);
  registerRoutineSuggestionRoutes(app, db);
  registerMesocycleRoutes(app, db);
  registerWorkoutRoutes(app, db);
  registerSyncRoutes(app, db);
  registerHistoryRoutes(app, db);
  registerRankRoutes(app, db);
  registerRankEventsRoutes(app, db);
  registerOverallRankRoutes(app, db);
  registerPrRoutes(app, db);
  registerReadinessRoutes(app, db);
  registerBodyweightRoutes(app, db);
  registerStreakRoutes(app, db);
  registerSettingsRoutes(app, db);
  registerRunRoutes(app, db);
  registerRunRankRoutes(app, db);
  registerRunPrRoutes(app, db);
  registerOverallRunnerRankRoutes(app, db);
  registerPlannedRouteRoutes(app, db);
  registerExportRoutes(app, db);
  registerXpRoutes(app, db);
  registerExternalProxyRoutes(app, db, {
    cacheDir: env.tileCacheDir ?? path.join(path.dirname(path.resolve(process.cwd(), env.dbPath)), "tile-cache"),
    cacheMaxBytes: env.tileCacheMb * 1024 * 1024,
    userAgent: buildUserAgent(env.version, env.operatorContact),
    devReleaseFile: env.devReleaseFile,
    nodeEnv: process.env.NODE_ENV,
  });

  // `service: "liftr"` lets the native app's server-connection picker (ServerGate.vue) tell a
  // real Liftr instance apart from any other server that happens to answer on the same path.
  // `version` lets the client detect it and this self-hosted server were upgraded independently
  // (see useServerConnection.ts's checkServerIdentity).
  const healthResponse = z.object({ ok: z.literal(true), service: z.literal("liftr"), version: z.string() });
  app.get("/api/health", { schema: { response: { 200: healthResponse } } }, async () => ({
    ok: true as const,
    service: "liftr" as const,
    version: env.version,
  }));

  return app;
}

/**
 * Starts the one-time recalculation of stored history. Call it after the server listens, so that
 * the health check does not wait for it. It never throws and is not awaited by the caller.
 */
export function scheduleHistoryRebuild(app: Pick<FastifyInstance, "log">): void {
  rebuildAllHistoryWithRetry(db, { dbPath: env.dbPath, log: app.log }).catch((err) => {
    app.log.error({ err }, "recalculating stored history failed");
  });
}
