import { readFileSync } from "node:fs";
import { z } from "zod";
import type { LiftrDb } from "@liftr/db";
import {
  STATE_IMAGERY,
  stateTileRequest,
  tileCenter,
  tileStatePlan,
  TILE_MAX_Z,
  TILE_PROVIDERS,
  type StateId,
  type TileProvider,
} from "@liftr/shared";
import { judgeStateTile } from "../lib/tileImage.js";
import { createTileCache, type CachedTile } from "../lib/tileCache.js";
import { createTileTokens } from "../lib/tileToken.js";
import {
  createCoalescer,
  createFetchBudget,
  createLimiter,
  fetchUpstream,
  MAX_JSON_BYTES,
  MAX_PNG_TILE_BYTES,
  MAX_TILE_BYTES,
  sniffImage,
  redactedUrl,
  UpstreamError,
  type UpstreamBody,
} from "../lib/upstreamFetch.js";
import type { ZodFastifyInstance } from "../types.js";

/** The one `/api/` route without a bearer header: its image tags carry a signed token instead.
 *  Used by the auth gate and the no-store header hook. */
export const TILE_ROUTE_URL = "/api/tiles/:provider/:z/:x/:y";

/** The url of a request for a log line. A request that matched the tile route logs its path only. */
export function loggedUrl(request: { url: string; routeOptions?: { url?: string } }): string {
  if (request.routeOptions?.url === TILE_ROUTE_URL) return request.url.split("?")[0]!;
  return redactedUrl(request.url);
}

const RELEASE_REPO = "LetsGaming/liftr";
const RELEASE_TTL_MS = 3 * 3600_000;
const DAY_MS = 24 * 3600_000;
/** OSM asks for at least 7 days when a cache cannot read the headers; every provider gets it. */
const MIN_TILE_TTL_MS = 7 * DAY_MS;
const MAX_TILE_TTL_MS = 30 * DAY_MS;
/** A fallback that follows a failure of a state service or a bad answer is kept briefly, so a recovered service is used again. */
const FALLBACK_TTL_MS = 10 * 60_000;
/** An EOX tile that replaces an answer the state gave (blank, partly empty, not found) is kept this long. */
const SETTLED_TTL_MS = DAY_MS;
/** After the service is unreachable (timeout, network, 5xx, 429) the server skips that state for this long instead of waiting for it on every tile. */
const STATE_SKIP_MS = 60_000;
/** A tile asks at most this many state services (its own, then neighbours) before EOX answers. */
const MAX_STATE_ATTEMPTS = 3;
const RETRY_AFTER_S = 5;
const DEFAULT_CACHE_BYTES = 500 * 1024 * 1024;

export interface RateSetting {
  max: number;
  timeWindow: string;
}

export interface ExternalProxyOptions {
  cacheDir: string;
  userAgent: string;
  cacheMaxBytes?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  tileRateLimit?: RateSetting;
  releaseRateLimit?: RateSetting;
  maxUpstreamConcurrency?: number;
  /** Requests to one state service at once, and per minute (a WMS renders every tile at the state). */
  stateLimits?: { concurrency: number; perMinute: number };
  /** Longest wait for a free upstream slot. */
  queueWaitMs?: number;
  /** Uncached upstream fetches per minute: for each user and for all users together. */
  fetchBudget?: { perUser: number; global: number; floor?: number };
  evictIntervalMs?: number;
  /** Development only: a JSON file in the shape of the /api/app-release answer, served instead of the
   *  GitHub release. Honoured only when `nodeEnv` is exactly "development" or "test". */
  devReleaseFile?: string;
  nodeEnv?: string;
}

const params = z.object({
  provider: z.enum(TILE_PROVIDERS),
  z: z.string().regex(/^(0|[1-9]\d?)$/),
  x: z.string().regex(/^(0|[1-9]\d{0,6})$/),
  y: z.string().regex(/^(0|[1-9]\d{0,6})$/),
});

const releaseResponse = z.object({
  tag: z.string(),
  notes: z.string(),
  publishedAt: z.string().nullable(),
  pageUrl: z.string(),
  apkUrl: z.string().nullable(),
  apkDigest: z.string().nullable(),
  apkSize: z.number().int().nonnegative().nullable(),
});
const errorBody = z.object({ error: z.string() });
type Release = z.infer<typeof releaseResponse>;

const githubRelease = z.object({
  tag_name: z.string().regex(/^v?\d+\.\d+\.\d+$/),
  body: z.string().nullish(),
  published_at: z.string().nullish(),
  assets: z
    .array(
      z.object({
        name: z.string(),
        browser_download_url: z.string(),
        digest: z.string().nullish(),
        size: z.number().int().nonnegative().nullish(),
      }),
    )
    .default([]),
});

function parseRelease(raw: unknown): Release | null {
  const parsed = githubRelease.safeParse(raw);
  if (!parsed.success) return null;
  const r = parsed.data;
  const apk = r.assets.find(
    (a) => a.name.endsWith(".apk") && a.browser_download_url.startsWith(`https://github.com/${RELEASE_REPO}/releases/download/`),
  );
  return {
    tag: r.tag_name,
    notes: (r.body ?? "").slice(0, 4000),
    publishedAt: r.published_at ?? null,
    pageUrl: `https://github.com/${RELEASE_REPO}/releases/tag/${r.tag_name}`,
    apkUrl: apk?.browser_download_url ?? null,
    apkDigest: apk?.digest && /^sha256:[0-9a-f]{64}$/.test(apk.digest) ? apk.digest : null,
    apkSize: apk?.size ?? null,
  };
}

/** Upstream URL of one tile. EOX serves `{z}/{row}/{col}` (y before x). The state services are
 *  built by packages/shared/src/map/stateImagery.ts. */
function osmUrl(z: number, x: number, y: number): string {
  return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
}
function eoxUrl(z: number, x: number, y: number): string {
  return `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2017_3857/default/GoogleMapsCompatible/${z}/${y}/${x}.jpg`;
}

class TileNotFound extends Error {}
class TileUnavailable extends Error {}
class TileBusy extends Error {}

interface FetchedTile extends UpstreamBody {
  /** Set for a stand-in that should not live as long as a real tile. */
  ttlMs?: number;
}

export function registerExternalProxyRoutes(app: ZodFastifyInstance, db: LiftrDb, opts: ExternalProxyOptions): void {
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const tokens = createTileTokens(db, now);
  const cache = createTileCache({
    dir: opts.cacheDir,
    maxBytes: opts.cacheMaxBytes ?? DEFAULT_CACHE_BYTES,
    now,
    evictIntervalMs: opts.evictIntervalMs ?? 60_000,
  });
  const limit = createLimiter(opts.maxUpstreamConcurrency ?? 6, 200, opts.queueWaitMs);
  const budget = createFetchBudget(opts.fetchBudget?.perUser ?? 120, opts.fetchBudget?.global ?? 300, opts.fetchBudget?.floor ?? 30, now);
  const skipUntil = new Map<StateId, number>();
  const stateLimits = opts.stateLimits ?? { concurrency: 3, perMinute: 120 };
  const stateRate = createFetchBudget(stateLimits.perMinute, Number.MAX_SAFE_INTEGER, 0, now);
  const stateSlots = new Map<StateId, ReturnType<typeof createLimiter>>();
  const slotsOf = (id: StateId) => {
    let l = stateSlots.get(id);
    if (!l) stateSlots.set(id, (l = createLimiter(stateLimits.concurrency, 50, opts.queueWaitMs)));
    return l;
  };
  const coalesceTile = createCoalescer<{ tile: CachedTile; stale: boolean }>();
  const coalesceRelease = createCoalescer<void>();

  const tileRate = opts.tileRateLimit ?? { max: 600, timeWindow: "1 minute" };
  const releaseRate = opts.releaseRateLimit ?? { max: 20, timeWindow: "1 minute" };
  const rateConfig = (r: RateSetting) => ({
    rateLimit: { ...r, hook: "preHandler" as const, keyGenerator: (req: { userId: string }) => req.userId },
  });

  async function getImage(url: string, user: string, etag?: string, maxBytes = MAX_TILE_BYTES): Promise<UpstreamBody> {
    const got = await limit(() =>
      fetchUpstream(url, {
        fetchImpl,
        userAgent: opts.userAgent,
        accept: "image/png,image/jpeg",
        etag,
        maxBytes,
      }),
      user,
    );
    const sniffed = sniffImage(got.body);
    if (!sniffed || sniffed !== got.contentType) throw new UpstreamError("rejected");
    return got;
  }

  type StateAnswer =
    | { tile: UpstreamBody }
    // The service answered and has no usable imagery here: the next candidate or EOX is asked, and
    // the answer is remembered for about a day.
    | { miss: "none" }
    // Nothing was asked (no layer covers the tile).
    | { miss: "unasked" }
    // This tile failed, or the state is over its own cap: the stand-in is kept only briefly.
    | { miss: "short" };

  /** The global upstream queue refusing a request. It differs from a state's own queue refusing. */
  class GlobalBusy extends Error {}

  async function askState(
    id: StateId,
    z: number,
    x: number,
    y: number,
    border: boolean,
    user: string,
  ): Promise<StateAnswer> {
    const entry = STATE_IMAGERY[id];
    if (!entry.enabled) return { miss: "unasked" };
    if (border && entry.kind === "xyz" && entry.fillsOutside) return { miss: "unasked" };
    if (now() < (skipUntil.get(id) ?? 0)) return { miss: "short" };
    const c = tileCenter(z, x, y);
    // Only a WMS can be asked for a transparent PNG; the XYZ services send JPEG or an empty answer.
    const transparent = border && entry.kind === "wms";
    const url = stateTileRequest(entry, z, x, y, c.lat, c.lng, transparent);
    if (!url) return { miss: "unasked" };
    if (!stateRate.take(id)) return { miss: "short" };
    try {
      const got = await slotsOf(id)(async () => {
        try {
          return await getImage(url, user, undefined, transparent ? MAX_PNG_TILE_BYTES : MAX_TILE_BYTES);
        } catch (err) {
          if (err instanceof UpstreamError && err.kind === "busy") throw new GlobalBusy();
          throw err;
        }
      }, user);
      if (entry.kind === "xyz" && entry.pngMeansEmpty && got.contentType === "image/png") return { miss: "none" };
      return judgeStateTile(got.body, got.contentType as "image/png" | "image/jpeg", border) === "good" ? { tile: got } : { miss: "none" };
    } catch (err) {
      if (err instanceof GlobalBusy) throw new UpstreamError("busy", 503);
      if (err instanceof UpstreamError) {
        // The state's own queue is full: EOX answers this tile, the state is not at fault.
        if (err.kind === "busy") return { miss: "short" };
        if (err.kind === "not_found") return { miss: "none" };
        // An exception document, a wrong or oversized body: a bad answer for this tile only.
        if (err.kind === "rejected") return { miss: "short" };
      }
      // Timeout, network error, 5xx, 429: the service is down, skip it for a minute.
      skipUntil.set(id, now() + STATE_SKIP_MS);
      return { miss: "short" };
    }
  }

  async function fetchTile(
    provider: TileProvider,
    z: number,
    x: number,
    y: number,
    user: string,
    etag: string | undefined,
  ): Promise<FetchedTile> {
    if (provider === "osm") return getImage(osmUrl(z, x, y), user, etag);
    let short = false;
    let settled = false;
    const plan = tileStatePlan(z, x, y);
    for (const id of plan.states.slice(0, MAX_STATE_ATTEMPTS)) {
      const answer = await askState(id, z, x, y, plan.border, user);
      if ("tile" in answer) return answer.tile;
      if (answer.miss === "short") short = true;
      if (answer.miss === "none") settled = true;
    }
    const eox = await getImage(eoxUrl(z, x, y), user);
    if (short) return { ...eox, ttlMs: FALLBACK_TTL_MS };
    return settled ? { ...eox, ttlMs: SETTLED_TTL_MS } : eox;
  }

  function resolveTile(provider: TileProvider, z: number, x: number, y: number, user: string) {
    return coalesceTile(`${provider}/${z}/${x}/${y}`, async () => {
      const cached = await cache.get(provider, z, x, y).catch(() => null);
      if (cached && cached.expiresAt > now()) return { tile: cached, stale: false };
      // The budget is spent on the first of the requests that share a tile, by that request's user.
      if (!budget.take(user)) {
        if (cached) return { tile: cached, stale: true };
        throw new TileBusy();
      }
      try {
        const got = await fetchTile(provider, z, x, y, user, provider === "osm" ? (cached?.etag ?? undefined) : undefined);
        const ttl = got.ttlMs
          ? got.ttlMs
          : Math.min(MAX_TILE_TTL_MS, Math.max(MIN_TILE_TTL_MS, (got.maxAgeSeconds ?? 0) * 1000));
        const tile: CachedTile = {
          body: got.body,
          contentType: got.contentType,
          etag: provider === "osm" ? got.etag : null,
          expiresAt: now() + ttl,
        };
        await cache.put(provider, z, x, y, tile).catch(() => undefined);
        return { tile, stale: false };
      } catch (err) {
        if (err instanceof UpstreamError && err.kind === "not_modified" && cached) {
          const renewed = { ...cached, expiresAt: now() + MIN_TILE_TTL_MS };
          await cache.put(provider, z, x, y, renewed).catch(() => undefined);
          return { tile: renewed, stale: false };
        }
        if (err instanceof UpstreamError && err.kind === "not_found") throw new TileNotFound();
        if (cached) return { tile: cached, stale: true };
        if (err instanceof UpstreamError && err.kind === "busy") throw new TileBusy();
        throw new TileUnavailable();
      }
    });
  }

  app.get(
    "/api/tiles/token",
    {
      config: rateConfig({ max: 120, timeWindow: "1 minute" }),
      schema: { response: { 200: z.object({ token: z.string(), expiresAt: z.number() }) } },
    },
    async (req) => tokens.issue(req.userId),
  );

  app.get(
    TILE_ROUTE_URL,
    {
      onRequest: async (req, reply) => {
        const userId = await tokens.verify((req.query as { t?: unknown } | undefined)?.t);
        if (!userId) return reply.code(401).send({ error: "unauthorized" });
        req.userId = userId;
      },
      config: rateConfig(tileRate),
      schema: { params, querystring: z.object({ t: z.string() }).loose() },
    },
    async (req, reply) => {
      const provider = req.params.provider;
      const z0 = Number(req.params.z);
      const x = Number(req.params.x);
      const y = Number(req.params.y);
      if (z0 > TILE_MAX_Z[provider] || x >= 2 ** z0 || y >= 2 ** z0) {
        return reply.code(400).send({ error: "invalid_request" });
      }
      try {
        const { tile, stale } = await resolveTile(provider, z0, x, y, req.userId);
        const maxAge = stale ? 60 : Math.min(86_400, Math.max(0, Math.floor((tile.expiresAt - now()) / 1000)));
        return reply
          .header("Content-Type", tile.contentType)
          .header("Cache-Control", `private, max-age=${maxAge}`)
          .header("X-Content-Type-Options", "nosniff")
          .send(tile.body);
      } catch (err) {
        if (err instanceof TileNotFound) return reply.code(404).send({ error: "not_found" });
        if (err instanceof TileBusy) return reply.code(503).header("Retry-After", String(RETRY_AFTER_S)).send({ error: "busy" });
        return reply.code(502).send({ error: "upstream_unavailable" });
      }
    },
  );

  let release: { value: Release | null; etag: string | null; fetchedAt: number } | null = null;
  let lastFailure = 0;
  const FAILURE_BACKOFF_MS = 10 * 60_000;

  // Never in production, and only when a file is named. It lets a test session serve a release that
  // GitHub does not have. The phone still checks the download URL itself (AppUpdatePlugin).
  // Fails closed: an unset or unknown NODE_ENV does not count as development.
  const devReleaseFile = (opts.nodeEnv === "development" || opts.nodeEnv === "test") && opts.devReleaseFile ? opts.devReleaseFile : null;
  if (devReleaseFile) app.log.warn("app-release: serving a development release file instead of GitHub");

  async function refreshRelease(): Promise<void> {
    try {
      const got = await fetchUpstream(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`, {
        fetchImpl,
        userAgent: opts.userAgent,
        accept: "application/vnd.github+json",
        extraHeaders: { "X-GitHub-Api-Version": "2022-11-28" },
        etag: release?.etag ?? undefined,
        maxBytes: MAX_JSON_BYTES,
      });
      let json: unknown;
      try {
        json = JSON.parse(got.body.toString("utf8"));
      } catch {
        lastFailure = now();
        return;
      }
      const value = parseRelease(json);
      if (value) {
        release = { value, etag: got.etag, fetchedAt: now() };
        lastFailure = 0;
      } else {
        lastFailure = now();
      }
    } catch (err) {
      if (err instanceof UpstreamError && err.kind === "not_modified" && release) {
        release = { ...release, fetchedAt: now() };
        lastFailure = 0;
      } else if (err instanceof UpstreamError && err.kind === "not_found") {
        release = { value: null, etag: null, fetchedAt: now() };
      } else {
        // GitHub is down, rate limited or refused: keep the last answer and ask again later.
        lastFailure = now();
      }
    }
  }

  app.get(
    "/api/app-release",
    {
      config: rateConfig(releaseRate),
      schema: { response: { 200: releaseResponse, 404: errorBody, 502: errorBody } },
    },
    async (_req, reply) => {
      if (devReleaseFile) {
        try {
          const fake = releaseResponse.safeParse(JSON.parse(readFileSync(devReleaseFile, "utf8")));
          if (fake.success) return fake.data;
        } catch {
          // falls through to the 502 below
        }
        return reply.code(502).send({ error: "upstream_unavailable" });
      }
      const due = !release || now() - release.fetchedAt >= RELEASE_TTL_MS;
      if (due && (lastFailure === 0 || now() - lastFailure >= FAILURE_BACKOFF_MS)) {
        await coalesceRelease("release", refreshRelease);
      }
      if (!release) return reply.code(502).send({ error: "upstream_unavailable" });
      if (!release.value) return reply.code(404).send({ error: "no_release" });
      return release.value;
    },
  );
}
