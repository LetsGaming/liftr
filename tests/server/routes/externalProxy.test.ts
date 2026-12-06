import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_USER_ID, type LiftrDb } from "@liftr/db";
import { configureApp } from "~server/app.js";
import { registerExternalProxyRoutes, type ExternalProxyOptions } from "~server/routes/externalProxy.js";
import { buildUserAgent } from "~server/lib/upstreamFetch.js";
import { redactedUrl } from "~server/lib/upstreamFetch.js";
import { loggedUrl, TILE_ROUTE_URL } from "~server/routes/externalProxy.js";
async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
}

import { insertTestUser, createTestDb } from "../helpers/testDb.js";
import { makePng } from "../helpers/png.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2000, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 3)]);
const EMPTY_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 0)]);

function imageResponse(body: Buffer, type = "image/png", headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(body), { status: 200, headers: { "content-type": type, ...headers } });
}

let db: LiftrDb;
let cacheDir: string;
let now: number;
let fetchMock: ReturnType<typeof vi.fn>;
let app: FastifyInstance;

async function build(overrides: Partial<ExternalProxyOptions> = {}) {
  const instance = configureApp(Fastify({ logger: false }));
  await instance.register(rateLimit, { global: false });
  instance.addHook("onRequest", async (request) => {
    request.userId = String(request.headers["x-test-user"] ?? OWNER_USER_ID);
    request.role = "owner";
  });
  registerExternalProxyRoutes(instance, db, {
    cacheDir,
    userAgent: "Liftr/test (+https://example.test; contact: ops@example.test)",
    fetchImpl: fetchMock as unknown as typeof fetch,
    now: () => now,
    ...overrides,
  });
  await instance.ready();
  return instance;
}

async function tokenFor(user?: string): Promise<string> {
  const res = await app.inject({ method: "GET", url: "/api/tiles/token", headers: user ? { "x-test-user": user } : {} });
  expect(res.statusCode).toBe(200);
  return res.json<{ token: string }>().token;
}

beforeEach(async () => {
  db = createTestDb();
  cacheDir = mkdtempSync(path.join(tmpdir(), "liftr-tiles-"));
  now = Date.UTC(2026, 11, 6, 12, 0, 0);
  fetchMock = vi.fn(async () => imageResponse(PNG));
  app = await build();
});

afterEach(async () => {
  await app.close();
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("tile token", () => {
  it("is issued for the signed-in user and expires in about an hour", async () => {
    const res = await app.inject({ method: "GET", url: "/api/tiles/token" });
    const body = res.json<{ token: string; expiresAt: number }>();
    expect(body.expiresAt - now).toBeGreaterThan(30 * 60_000);
    expect(body.expiresAt - now).toBeLessThanOrEqual(60 * 60_000);
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("GET /api/tiles/:provider/:z/:x/:y", () => {
  it("rejects an unknown provider and out-of-range z, x, y", async () => {
    const t = await tokenFor();
    const bad = [
      "/api/tiles/bing/1/0/0",
      "/api/tiles/osm/20/0/0",
      "/api/tiles/osm/-1/0/0",
      "/api/tiles/osm/2/4/0",
      "/api/tiles/osm/2/0/4",
      "/api/tiles/osm/2/1.5/0",
      "/api/tiles/osm/2/a/0",
      "/api/tiles/osm/2/0/0%2F..%2F..",
      "/api/tiles/osm/02/0/0",
      "/api/tiles/satellite/19/0/0",
    ];
    for (const url of bad) {
      const res = await app.inject({ method: "GET", url: `${url}?t=${t}` });
      expect(res.statusCode, url).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a request without a valid token", async () => {
    const t = await tokenFor();
    const [exp, user, sig] = t.split(".");
    const flipped = sig!.slice(0, -1) + (sig!.endsWith("A") ? "B" : "A");
    const otherUser = Buffer.from("someone-else").toString("base64url");
    const cases: Array<[string, string]> = [
      ["missing", ""],
      ["empty", "?t="],
      ["malformed", "?t=abc"],
      ["tampered signature", `?t=${exp}.${user}.${flipped}`],
      ["swapped user", `?t=${exp}.${otherUser}.${sig}`],
      ["extended expiry", `?t=${Number(exp) + 3_600_000}.${user}.${sig}`],
      ["extra part", `?t=${t}.x`],
    ];
    for (const [label, query] of cases) {
      const res = await app.inject({ method: "GET", url: `/api/tiles/osm/1/0/0${query}` });
      expect(res.statusCode, label).toBe(401);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    now += 61 * 60_000;
    const expired = await app.inject({ method: "GET", url: `/api/tiles/osm/1/0/0?t=${t}` });
    expect(expired.statusCode).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a token that another installation signed", async () => {
    const t = await tokenFor();
    const otherDb = createTestDb();
    // a fresh db holds a different secret
    const foreign = configureApp(Fastify({ logger: false }));
    await foreign.register(rateLimit, { global: false });
    registerExternalProxyRoutes(foreign, otherDb, {
      cacheDir,
      userAgent: "Liftr/test",
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => now,
    });
    await foreign.ready();
    const res = await foreign.inject({ method: "GET", url: `/api/tiles/osm/1/0/0?t=${t}` });
    expect(res.statusCode).toBe(401);
    await foreign.close();
  });

  it("rejects the token of a deleted user", async () => {
    const member = await insertTestUser(db);
    const t = await tokenFor(member.id);
    const { users } = await import("@liftr/db");
    const { eq } = await import("drizzle-orm");
    await db.delete(users).where(eq(users.id, member.id));
    const res = await app.inject({ method: "GET", url: `/api/tiles/osm/1/0/0?t=${t}` });
    expect(res.statusCode).toBe(401);
  });

  it("rate limits per user", async () => {
    await app.close();
    app = await build({ tileRateLimit: { max: 3, timeWindow: "1 minute" } });
    const a = await insertTestUser(db);
    const b = await insertTestUser(db);
    const ta = await tokenFor(a.id);
    const tb = await tokenFor(b.id);
    for (let i = 0; i < 3; i++) {
      const ok = await app.inject({ method: "GET", url: `/api/tiles/osm/2/${i}/0?t=${ta}` });
      expect(ok.statusCode).toBe(200);
    }
    const limited = await app.inject({ method: "GET", url: `/api/tiles/osm/2/3/0?t=${ta}` });
    expect(limited.statusCode).toBe(429);
    const other = await app.inject({ method: "GET", url: `/api/tiles/osm/2/0/0?t=${tb}` });
    expect(other.statusCode).toBe(200);
  });

  it("serves the png with image headers and a private cache lifetime", async () => {
    const t = await tokenFor();
    const res = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toMatch(/^private, max-age=\d+$/);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.rawPayload.equals(PNG)).toBe(true);
  });

  it("serves the stale tile when upstream fails", async () => {
    const t = await tokenFor();
    const first = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    expect(first.statusCode).toBe(200);

    now += 30 * 24 * 3600_000;
    const t2 = await tokenFor();
    for (const failure of [
      () => Promise.reject(new Error("network down")),
      () => Promise.resolve(new Response("busy", { status: 503 })),
      () => Promise.resolve(new Response("blocked", { status: 429 })),
    ]) {
      fetchMock.mockImplementationOnce(failure);
      const res = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t2}` });
      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.equals(PNG)).toBe(true);
    }
  });

  it("answers 502 when upstream fails and nothing is cached", async () => {
    const t = await tokenFor();
    fetchMock.mockRejectedValueOnce(new Error("down"));
    const res = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    expect(res.statusCode).toBe(502);
  });

  it("answers 404 for a tile upstream does not have", async () => {
    const t = await tokenFor();
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 404 }));
    const res = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    expect(res.statusCode).toBe(404);
  });

  it("serves a fresh tile from the disk cache without asking upstream again", async () => {
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await app.close();
    app = await build();
    const t3 = await tokenFor();
    const again = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t3}` });
    expect(again.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps an OSM tile for at least 7 days even when upstream says less", async () => {
    fetchMock.mockResolvedValue(imageResponse(PNG, "image/png", { "cache-control": "max-age=60" }));
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    now += 6 * 24 * 3600_000;
    const t2 = await tokenFor();
    await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t2}` });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("revalidates an expired tile with its ETag and keeps the cached bytes on 304", async () => {
    fetchMock.mockResolvedValueOnce(imageResponse(PNG, "image/png", { etag: '"abc"' }));
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    now += 8 * 24 * 3600_000;
    const t2 = await tokenFor();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
    const res = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t2}` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(PNG)).toBe(true);
    const init = fetchMock.mock.calls[1]![1] as RequestInit;
    expect((init.headers as Record<string, string>)["If-None-Match"]).toBe('"abc"');
  });

  it("coalesces concurrent requests for the same tile into one upstream request", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fetchMock.mockImplementation(async () => {
      await gate;
      return imageResponse(PNG);
    });
    const t = await tokenFor();
    const all = Promise.all(
      [1, 2, 3, 4].map(() => app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` })),
    );
    await new Promise((r) => setTimeout(r, 50));
    release();
    const results = await all;
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("caps concurrent upstream requests", async () => {
    await app.close();
    app = await build({ maxUpstreamConcurrency: 2 });
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return imageResponse(PNG);
    });
    const t = await tokenFor();
    const results = await Promise.all(
      [0, 1, 2, 3, 4, 5].map((x) => app.inject({ method: "GET", url: `/api/tiles/osm/3/${x}/2?t=${t}` })),
    );
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("never lets one provider's tile answer for another", async () => {
    fetchMock.mockImplementation(async (url: string | URL) =>
      String(url).includes("openstreetmap") ? imageResponse(PNG) : imageResponse(JPEG, "image/jpeg"),
    );
    const t = await tokenFor();
    const osm = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    const sat = await app.inject({ method: "GET", url: `/api/tiles/satellite/3/4/2?t=${t}` });
    expect(osm.rawPayload.equals(PNG)).toBe(true);
    expect(sat.rawPayload.equals(JPEG)).toBe(true);
    const again = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    expect(again.rawPayload.equals(PNG)).toBe(true);
  });

  it("the satellite route uses NRW inside its box and EOX outside", async () => {
    fetchMock.mockImplementation(async () => imageResponse(JPEG, "image/jpeg"));
    const t = await tokenFor();
    // Cologne at z15 is in NRW, Paris is outside Germany
    const inside = await app.inject({ method: "GET", url: `/api/tiles/satellite/15/17017/10978?t=${t}` });
    expect(inside.statusCode).toBe(200);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://www.wmts.nrw.de/geobasis/wmts_nw_dop/tiles/nw_dop/EPSG_3857_16/10/17017/10978",
    );
    const outside = await app.inject({ method: "GET", url: `/api/tiles/satellite/15/16597/11270?t=${t}` });
    expect(outside.statusCode).toBe(200);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2017_3857/default/GoogleMapsCompatible/15/11270/16597.jpg",
    );
  });

  it("uses EOX for zoom levels below the NRW matrix", async () => {
    fetchMock.mockImplementation(async () => imageResponse(JPEG, "image/jpeg"));
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `/api/tiles/satellite/4/8/5?t=${t}` });
    expect(String(fetchMock.mock.calls[0]![0])).toContain("tiles.maps.eox.at");
  });

  it("falls back to EOX when NRW answers with an empty tile", async () => {
    fetchMock.mockImplementation(async (url: string | URL) =>
      String(url).includes("wmts.nrw.de") ? imageResponse(EMPTY_PNG) : imageResponse(JPEG, "image/jpeg"),
    );
    const t = await tokenFor();
    const res = await app.inject({ method: "GET", url: `/api/tiles/satellite/15/17017/10978?t=${t}` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(JPEG)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fetches from fixed https hosts only, refuses redirects and sends no user data", async () => {
    const t = await tokenFor("00000000-0000-4000-8000-000000000001");
    await app.inject({
      method: "GET",
      url: `/api/tiles/osm/3/4/2?t=${t}`,
      headers: { cookie: "session=secret", authorization: "Bearer secret-bearer", referer: "https://phone.example/app", "x-forwarded-for": "203.0.113.9" },
    });
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(String(url)).toBe("https://tile.openstreetmap.org/3/4/2.png");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = init.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe("Liftr/test (+https://example.test; contact: ops@example.test)");
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toEqual(
      expect.arrayContaining(["cookie"]),
    );
    expect(JSON.stringify(init)).not.toMatch(/secret|203\.0\.113\.9|phone\.example/);
    expect(String(url)).not.toContain(t);
  });

  it("refuses an oversized body, also when upstream hides its length", async () => {
    const t = await tokenFor();
    const big = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(300 * 1024, 1)]);
    fetchMock.mockResolvedValueOnce(imageResponse(big));
    const a = await app.inject({ method: "GET", url: `/api/tiles/osm/3/0/0?t=${t}` });
    expect(a.statusCode).toBe(502);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 20; i++) controller.enqueue(new Uint8Array(20 * 1024).fill(1));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(stream, { status: 200, headers: { "content-type": "image/png" } }));
    const b = await app.inject({ method: "GET", url: `/api/tiles/osm/3/1/0?t=${t}` });
    expect(b.statusCode).toBe(502);
  });

  it("refuses other content types and bytes that are not the declared image", async () => {
    const t = await tokenFor();
    fetchMock.mockResolvedValueOnce(imageResponse(PNG, "text/html"));
    expect((await app.inject({ method: "GET", url: `/api/tiles/osm/3/0/0?t=${t}` })).statusCode).toBe(502);
    fetchMock.mockResolvedValueOnce(imageResponse(PNG, "image/svg+xml"));
    expect((await app.inject({ method: "GET", url: `/api/tiles/osm/3/1/0?t=${t}` })).statusCode).toBe(502);
    fetchMock.mockResolvedValueOnce(imageResponse(Buffer.from("<html>not an image</html>"), "image/png"));
    expect((await app.inject({ method: "GET", url: `/api/tiles/osm/3/2/0?t=${t}` })).statusCode).toBe(502);
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it("writes cache files only below the cache folder, named from validated numbers", async () => {
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    await app.inject({ method: "GET", url: `/api/tiles/osm/3/..%2F..%2Fx/2?t=${t}` });
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else files.push(path.relative(cacheDir, full).split(path.sep).join("/"));
      }
    };
    walk(cacheDir);
    expect(files).toEqual(["osm/3/4_2.tile"]);
  });

  it("evicts the oldest tiles when the cache exceeds its size cap", async () => {
    await app.close();
    app = await build({ cacheMaxBytes: 5000, evictIntervalMs: 0 });
    fetchMock.mockImplementation(async () => imageResponse(PNG));
    const t = await tokenFor();
    for (let x = 0; x < 6; x++) {
      now += 1000;
      await app.inject({ method: "GET", url: `/api/tiles/osm/3/${x}/2?t=${t}` });
    }
    const sizeNow = () => {
      let sum = 0;
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const full = path.join(dir, name);
          if (statSync(full).isDirectory()) walk(full);
          else sum += statSync(full).size;
        }
      };
      walk(cacheDir);
      return sum;
    };
    await until(() => sizeNow() <= 5000);
    const total = sizeNow();
    expect(total).toBeLessThanOrEqual(5000);
    expect(existsSync(path.join(cacheDir, "osm/3/5_2.tile"))).toBe(true);
  });
});

describe("GET /api/app-release", () => {
  const release = {
    tag_name: "v1.11.0",
    html_url: "https://github.com/LetsGaming/liftr/releases/tag/v1.11.0",
    body: "Notes",
    published_at: "2026-12-01T10:00:00Z",
    assets: [
      {
        name: "liftr-1.11.0.apk",
        browser_download_url: "https://github.com/LetsGaming/liftr/releases/download/v1.11.0/liftr-1.11.0.apk",
        digest: "sha256:7b4b0742a2b535c9606dd82c0b6248795d16f23be0ced8e449ec7c392c1a01aa",
        size: 6773895,
      },
    ],
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  it("returns the release, caches it for 3 hours and sends the user agent", async () => {
    fetchMock.mockResolvedValue(json(release, 200, { etag: 'W/"r1"' }));
    const res = await app.inject({ method: "GET", url: "/api/app-release" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tag: "v1.11.0",
      notes: "Notes",
      publishedAt: "2026-12-01T10:00:00Z",
      pageUrl: "https://github.com/LetsGaming/liftr/releases/tag/v1.11.0",
      apkUrl: "https://github.com/LetsGaming/liftr/releases/download/v1.11.0/liftr-1.11.0.apk",
      apkDigest: "sha256:7b4b0742a2b535c9606dd82c0b6248795d16f23be0ced8e449ec7c392c1a01aa",
      apkSize: 6773895,
    });
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(String(url)).toBe("https://api.github.com/repos/LetsGaming/liftr/releases/latest");
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>)["User-Agent"]).toMatch(/^Liftr\//);

    now += 2 * 3600_000;
    await app.inject({ method: "GET", url: "/api/app-release" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("revalidates with the ETag after 3 hours", async () => {
    fetchMock.mockResolvedValueOnce(json(release, 200, { etag: 'W/"r1"' }));
    await app.inject({ method: "GET", url: "/api/app-release" });
    now += 3 * 3600_000 + 1;
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
    const res = await app.inject({ method: "GET", url: "/api/app-release" });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ tag: string }>().tag).toBe("v1.11.0");
    const init = fetchMock.mock.calls[1]![1] as RequestInit;
    expect((init.headers as Record<string, string>)["If-None-Match"]).toBe('W/"r1"');
    now += 2 * 3600_000;
    await app.inject({ method: "GET", url: "/api/app-release" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("serves the stale release on an error, a 403 or a 429", async () => {
    fetchMock.mockResolvedValueOnce(json(release));
    await app.inject({ method: "GET", url: "/api/app-release" });
    for (const failure of [
      () => Promise.reject(new Error("down")),
      () => Promise.resolve(new Response("limit", { status: 403 })),
      () => Promise.resolve(new Response("limit", { status: 429 })),
    ]) {
      now += 4 * 3600_000;
      fetchMock.mockImplementationOnce(failure);
      const res = await app.inject({ method: "GET", url: "/api/app-release" });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ tag: string }>().tag).toBe("v1.11.0");
    }
  });

  it("answers 404 when no release exists and 502 when nothing is known", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode).toBe(404);

    await app.close();
    app = await build();
    fetchMock.mockRejectedValueOnce(new Error("down"));
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode).toBe(502);
  });

  it("drops an APK link that does not point at the project's releases", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        ...release,
        assets: [{ name: "x.apk", browser_download_url: "https://evil.example/x.apk", digest: null }],
      }),
    );
    const res = await app.inject({ method: "GET", url: "/api/app-release" });
    expect(res.json<{ apkUrl: string | null; apkDigest: string | null }>()).toMatchObject({ apkUrl: null, apkDigest: null });
  });

  it("ignores a release whose tag is not a plain version", async () => {
    fetchMock.mockResolvedValueOnce(json({ ...release, tag_name: "../../etc" }));
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode).toBe(502);
  });

  it("rate limits per user", async () => {
    await app.close();
    app = await build({ releaseRateLimit: { max: 2, timeWindow: "1 minute" } });
    fetchMock.mockResolvedValue(json(release));
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });
});

describe("buildUserAgent", () => {
  it("names the app, version and contact", () => {
    expect(buildUserAgent("1.2.3", "ops@example.test")).toBe(
      "Liftr/1.2.3 (+https://github.com/LetsGaming/liftr; contact: ops@example.test)",
    );
  });

  it("defaults the contact to the project URL", () => {
    expect(buildUserAgent("1.2.3", undefined)).toBe(
      "Liftr/1.2.3 (+https://github.com/LetsGaming/liftr; contact: https://github.com/LetsGaming/liftr)",
    );
  });

  it("refuses a contact that could inject a header", () => {
    for (const bad of ["a@b.test\r\nX-Evil: 1", "ops\u0000@x", "é@x.test", "x".repeat(300)]) {
      expect(buildUserAgent("1.2.3", bad)).toContain("contact: https://github.com/LetsGaming/liftr)");
    }
  });
});

const RGBA_PNG_BIG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(120 * 1024, 7),
]);
const SAT_NRW = "/api/tiles/satellite/15/17017/10978";
const DAY = 24 * 3600_000;

describe("satellite fallback to EOX", () => {
  const nrwHost = (url: string | URL) => String(url).includes("wmts.nrw.de");

  it("treats any PNG from NRW as outside its coverage, whatever its size", async () => {
    fetchMock.mockImplementation(async (url: string | URL) =>
      nrwHost(url) ? imageResponse(RGBA_PNG_BIG) : imageResponse(JPEG, "image/jpeg"),
    );
    const t = await tokenFor();
    const res = await app.inject({ method: "GET", url: `${SAT_NRW}?t=${t}` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(JPEG)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a coverage fallback for about a day", async () => {
    fetchMock.mockImplementation(async (url: string | URL) =>
      nrwHost(url) ? imageResponse(RGBA_PNG_BIG) : imageResponse(JPEG, "image/jpeg"),
    );
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `${SAT_NRW}?t=${t}` });
    now += 23 * 3600_000;
    const t2 = await tokenFor();
    await app.inject({ method: "GET", url: `${SAT_NRW}?t=${t2}` });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    now += 2 * 3600_000;
    const t3 = await tokenFor();
    await app.inject({ method: "GET", url: `${SAT_NRW}?t=${t3}` });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["a 503", () => Promise.resolve(new Response("down", { status: 503 }))],
    ["a 429", () => Promise.resolve(new Response("limit", { status: 429 }))],
    ["a timeout", () => Promise.reject(new Error("timeout"))],
    ["an XML error document", () => Promise.resolve(imageResponse(Buffer.from("<?xml version='1.0'?><ServiceException/>"), "text/xml"))],
  ])("falls back to EOX when NRW answers with %s and tries NRW again after a few minutes", async (_label, failure) => {
    let nrwCalls = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (nrwHost(url)) {
        nrwCalls++;
        return nrwCalls === 1 ? failure() : imageResponse(JPEG, "image/jpeg");
      }
      return imageResponse(Buffer.concat([JPEG, Buffer.from([9])]), "image/jpeg");
    });
    const t = await tokenFor();
    const first = await app.inject({ method: "GET", url: `${SAT_NRW}?t=${t}` });
    expect(first.statusCode).toBe(200);
    expect(first.rawPayload.length).toBe(JPEG.length + 1);

    now += 11 * 60_000;
    const t2 = await tokenFor();
    const again = await app.inject({ method: "GET", url: `${SAT_NRW}?t=${t2}` });
    expect(again.rawPayload.equals(JPEG)).toBe(true);
    expect(nrwCalls).toBe(2);
  });
});

describe("limits on uncached upstream fetches", () => {
  it("caps cache-miss fetches per user, but still serves cached tiles", async () => {
    await app.close();
    app = await build({ fetchBudget: { perUser: 3, global: 100 } });
    const a = await insertTestUser(db);
    const b = await insertTestUser(db);
    const ta = await tokenFor(a.id);
    const tb = await tokenFor(b.id);
    for (let x = 0; x < 3; x++) {
      expect((await app.inject({ method: "GET", url: `/api/tiles/osm/4/${x}/1?t=${ta}` })).statusCode).toBe(200);
    }
    const over = await app.inject({ method: "GET", url: `/api/tiles/osm/4/3/1?t=${ta}` });
    expect(over.statusCode).toBe(503);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    expect(over.headers["cache-control"]).toBe("no-store");

    const cached = await app.inject({ method: "GET", url: `/api/tiles/osm/4/0/1?t=${ta}` });
    expect(cached.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/tiles/osm/4/3/1?t=${tb}` })).statusCode).toBe(200);

    now += 61_000;
    const t2 = await tokenFor(a.id);
    expect((await app.inject({ method: "GET", url: `/api/tiles/osm/4/3/1?t=${t2}` })).statusCode).toBe(200);
  });

  it("caps all upstream fetches together", async () => {
    await app.close();
    app = await build({ fetchBudget: { perUser: 100, global: 2, floor: 0 } });
    const a = await insertTestUser(db);
    const b = await insertTestUser(db);
    const ta = await tokenFor(a.id);
    const tb = await tokenFor(b.id);
    expect((await app.inject({ method: "GET", url: `/api/tiles/osm/4/0/1?t=${ta}` })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/tiles/osm/4/1/1?t=${tb}` })).statusCode).toBe(200);
    const over = await app.inject({ method: "GET", url: `/api/tiles/osm/4/2/1?t=${ta}` });
    expect(over.statusCode).toBe(503);
  });

  it("serves the stale tile instead of failing when the budget is spent", async () => {
    await app.close();
    app = await build({ fetchBudget: { perUser: 1, global: 100 } });
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `/api/tiles/osm/4/0/1?t=${t}` });
    now += 8 * DAY;
    const t2 = await tokenFor();
    fetchMock.mockClear();
    const res = await app.inject({ method: "GET", url: `/api/tiles/osm/4/0/1?t=${t2}` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(PNG)).toBe(true);
    const other = await app.inject({ method: "GET", url: `/api/tiles/osm/4/5/1?t=${t2}` });
    expect(other.statusCode).toBe(503);
  });

  it("stops waiting for the upstream queue after a limit and answers 503 with Retry-After", async () => {
    await app.close();
    app = await build({ maxUpstreamConcurrency: 1, queueWaitMs: 50 });
    fetchMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 400));
      return imageResponse(PNG);
    });
    const t = await tokenFor();
    const [first, second] = await Promise.all([
      app.inject({ method: "GET", url: `/api/tiles/osm/4/0/1?t=${t}` }),
      app.inject({ method: "GET", url: `/api/tiles/osm/4/1/1?t=${t}` }),
    ]);
    const codes = [first.statusCode, second.statusCode].sort();
    expect(codes).toEqual([200, 503]);
    const refused = first.statusCode === 503 ? first : second;
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("tile replies that are not tiles", () => {
  it("are never cached by the browser", async () => {
    const t = await tokenFor();
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 404 }));
    const notFound = await app.inject({ method: "GET", url: `/api/tiles/osm/3/4/2?t=${t}` });
    fetchMock.mockRejectedValueOnce(new Error("down"));
    const bad = await app.inject({ method: "GET", url: `/api/tiles/osm/3/5/2?t=${t}` });
    const invalid = await app.inject({ method: "GET", url: `/api/tiles/osm/3/9/2?t=${t}` });
    const unauthorized = await app.inject({ method: "GET", url: "/api/tiles/osm/3/4/2" });
    for (const res of [notFound, bad, invalid, unauthorized]) {
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    const ok = await app.inject({ method: "GET", url: `/api/tiles/osm/3/6/2?t=${t}` });
    expect(ok.headers["cache-control"]).toMatch(/^private/);
  });
});

describe("the token in logs", () => {
  it("redacts the token from a url", () => {
    expect(redactedUrl("/api/tiles/osm/1/0/0?t=abc.def.ghi")).toBe("/api/tiles/osm/1/0/0?t=redacted");
    expect(redactedUrl("/api/tiles/osm/1/0/0?x=1&t=abc&y=2")).toBe("/api/tiles/osm/1/0/0?x=1&t=redacted&y=2");
    expect(redactedUrl("/api/runs?x=1")).toBe("/api/runs?x=1");
  });

  it("never reaches the log when a tile request fails validation", async () => {
    const lines: string[] = [];
    const logged = configureApp(Fastify({ logger: { level: "warn", stream: { write: (l: string) => void lines.push(l) } } }));
    await logged.register(rateLimit, { global: false });
    logged.addHook("onRequest", async (request) => {
      request.userId = OWNER_USER_ID;
      request.role = "owner";
    });
    registerExternalProxyRoutes(logged, db, {
      cacheDir,
      userAgent: "Liftr/test",
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => now,
    });
    await logged.ready();
    const tok = (await logged.inject({ method: "GET", url: "/api/tiles/token" })).json<{ token: string }>().token;
    const res = await logged.inject({ method: "GET", url: `/api/tiles/osm/x/0/0?t=${tok}` });
    expect(res.statusCode).toBe(400);
    expect(lines.join("")).toContain("request validation failed");
    expect(lines.join("")).not.toContain(tok);
    await logged.close();
  });
});

describe("the tile cache folder", () => {
  it("removes old partial files when it clears space", async () => {
    await app.close();
    app = await build({ cacheMaxBytes: 3000, evictIntervalMs: 0 });
    const { mkdirSync, writeFileSync, utimesSync } = await import("node:fs");
    mkdirSync(path.join(cacheDir, "osm/3"), { recursive: true });
    const old = path.join(cacheDir, "osm/3/9_9.tile.123.abc.part");
    const fresh = path.join(cacheDir, "osm/3/8_8.tile.123.def.part");
    writeFileSync(old, "x");
    writeFileSync(fresh, "x");
    utimesSync(old, (now - 3 * 3600_000) / 1000, (now - 3 * 3600_000) / 1000);
    utimesSync(fresh, now / 1000, now / 1000);
    const t = await tokenFor();
    for (let x = 0; x < 3; x++) {
      now += 1000;
      await app.inject({ method: "GET", url: `/api/tiles/osm/3/${x}/2?t=${t}` });
    }
    await until(() => !existsSync(old));
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("counts a replaced tile once, so a refreshed tile does not trigger clean-up", async () => {
    await app.close();
    app = await build({ cacheMaxBytes: 2500, evictIntervalMs: 0 });
    const t = await tokenFor();
    for (let i = 0; i < 4; i++) {
      now += 8 * DAY;
      const tk = await tokenFor();
      await app.inject({ method: "GET", url: `/api/tiles/osm/3/1/2?t=${tk}` });
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(path.join(cacheDir, "osm/3/1_2.tile"))).toBe(true);
    expect(t).toBeTruthy();
  });
});

describe("saturation of our own queue", () => {
  it("does not count as a fault of NRW: no skip window and no short lifetime", async () => {
    await app.close();
    app = await build({ maxUpstreamConcurrency: 1, queueWaitMs: 30 });
    const NRW_JPEG = Buffer.concat([JPEG, Buffer.from([1])]);
    const EOX_JPEG = Buffer.concat([JPEG, Buffer.from([2, 2])]);
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (String(url).includes("wmts.nrw.de")) {
        await new Promise((r) => setTimeout(r, 250));
        return imageResponse(NRW_JPEG, "image/jpeg");
      }
      return imageResponse(EOX_JPEG, "image/jpeg");
    });
    const t = await tokenFor();
    const [a, b] = await Promise.all([
      app.inject({ method: "GET", url: `/api/tiles/satellite/15/17017/10978?t=${t}` }),
      app.inject({ method: "GET", url: `/api/tiles/satellite/15/17018/10978?t=${t}` }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 503]);

    fetchMock.mockClear();
    const c = await app.inject({ method: "GET", url: `/api/tiles/satellite/15/17019/10978?t=${t}` });
    expect(c.statusCode).toBe(200);
    expect(c.rawPayload.equals(NRW_JPEG)).toBe(true);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("wmts.nrw.de");

    now += 30 * 60_000;
    const t2 = await tokenFor();
    fetchMock.mockClear();
    await app.inject({ method: "GET", url: `/api/tiles/satellite/15/17019/10978?t=${t2}` });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a global budget that three users cannot spend alone", () => {
  it("keeps a floor of fetches for every user", async () => {
    await app.close();
    app = await build({ fetchBudget: { perUser: 100, global: 2, floor: 1 } });
    const a = await insertTestUser(db);
    const b = await insertTestUser(db);
    const ta = await tokenFor(a.id);
    const tb = await tokenFor(b.id);
    const get = (tk: string, x: number) => app.inject({ method: "GET", url: `/api/tiles/osm/4/${x}/1?t=${tk}` });
    expect((await get(ta, 0)).statusCode).toBe(200);
    expect((await get(ta, 1)).statusCode).toBe(200);
    // the global budget of 2 is spent, a's floor of 1 too
    expect((await get(ta, 2)).statusCode).toBe(503);
    // b has not used its floor yet
    expect((await get(tb, 3)).statusCode).toBe(200);
    expect((await get(tb, 4)).statusCode).toBe(503);
  });
});

describe("redaction by route and by pattern", () => {
  it("removes every t parameter, also encoded, from any url", () => {
    expect(redactedUrl("/api/tiles/osm/1/0/0?t=a&x=1&t=b")).toBe("/api/tiles/osm/1/0/0?t=redacted&x=1&t=redacted");
    expect(redactedUrl("/api/%74iles/osm/1/0/0?%74=abc&T=def")).toBe("/api/%74iles/osm/1/0/0?t=redacted&t=redacted");
    expect(redactedUrl("/other?x=1&t=a%2Eb")).toBe("/other?x=1&t=redacted");
  });

  it("drops the whole query of a request that matched the tile route", () => {
    const req = { url: "/api/%74iles/osm/1/0/0?token-in-odd-form=abc", routeOptions: { url: TILE_ROUTE_URL } };
    expect(loggedUrl(req as never)).toBe("/api/%74iles/osm/1/0/0");
    const other = { url: "/api/runs?t=abc", routeOptions: { url: "/api/runs" } };
    expect(loggedUrl(other as never)).toBe("/api/runs?t=redacted");
  });

  it("keeps the token out of the log for an encoded tile path", async () => {
    const lines: string[] = [];
    const logged = configureApp(Fastify({ logger: { level: "warn", stream: { write: (l: string) => void lines.push(l) } } }));
    await logged.register(rateLimit, { global: false });
    logged.addHook("onRequest", async (request) => {
      request.userId = OWNER_USER_ID;
      request.role = "owner";
    });
    registerExternalProxyRoutes(logged, db, { cacheDir, userAgent: "Liftr/test", fetchImpl: fetchMock as unknown as typeof fetch, now: () => now });
    await logged.ready();
    const tok = (await logged.inject({ method: "GET", url: "/api/tiles/token" })).json<{ token: string }>().token;
    const res = await logged.inject({ method: "GET", url: `/api/%74iles/osm/x/0/0?t=${tok}` });
    expect(res.statusCode).toBe(400);
    expect(lines.join("")).toContain("request validation failed");
    expect(lines.join("")).not.toContain(tok);
    await logged.close();
  });
});

describe("satellite imagery of the German states", () => {
  const tileOf = (lat: number, lng: number, z: number) => {
    const n = 2 ** z;
    const r = (lat * Math.PI) / 180;
    return {
      x: Math.floor(((lng + 180) / 360) * n),
      y: Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n),
    };
  };
  const satUrl = (lat: number, lng: number, z = 17) => {
    const t = tileOf(lat, lng, z);
    return `/api/tiles/satellite/${z}/${t.x}/${t.y}`;
  };
  const EOX_JPEG = Buffer.concat([JPEG, Buffer.from([9])]);
  const STATE_JPEG = Buffer.concat([JPEG, Buffer.from([5])]);
  const isEox = (url: string | URL) => String(url).includes("tiles.maps.eox.at");
  const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));
  const tileFiles = () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else found.push(full);
      }
    };
    if (existsSync(cacheDir)) walk(cacheDir);
    return found.filter((f) => f.endsWith(".tile"));
  };

  it("asks the state of the tile and sends the state's own request", async () => {
    fetchMock.mockImplementation(async (url: string | URL) =>
      isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : imageResponse(STATE_JPEG, "image/jpeg"),
    );
    const t = await tokenFor();
    const hamburg = await app.inject({ method: "GET", url: `${satUrl(53.5511, 9.9937)}?t=${t}` });
    const mv = await app.inject({ method: "GET", url: `${satUrl(53.6355, 11.4012)}?t=${t}` });
    const by = await app.inject({ method: "GET", url: `${satUrl(48.1374, 11.5755)}?t=${t}` });
    for (const res of [hamburg, mv, by]) expect(res.rawPayload.equals(STATE_JPEG)).toBe(true);
    const [hh, mvUrl, byUrl] = urls().map((u) => new URL(u));
    expect(hh!.host).toBe("geodienste.hamburg.de");
    expect(hh!.searchParams.get("TIME")).toBe("2026");
    expect(hh!.searchParams.get("FORMAT")).toBe("image/jpeg");
    expect(mvUrl!.pathname).toBe("/dienste/adv_dop");
    expect(mvUrl!.searchParams.get("LAYERS")).toBe("mv_dop");
    expect(byUrl!.host).toBe("wmtsod1.bayernwolke.de");
    expect(urls().some(isEox)).toBe(false);
  });

  it("uses EOX below zoom 15 and abroad, and does not ask a switched-off state", async () => {
    fetchMock.mockImplementation(async () => imageResponse(EOX_JPEG, "image/jpeg"));
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `${satUrl(53.5511, 9.9937, 14)}?t=${t}` });
    await app.inject({ method: "GET", url: `${satUrl(48.8566, 2.3522)}?t=${t}` });
    await app.inject({ method: "GET", url: `${satUrl(52.1205, 11.6276)}?t=${t}` });
    expect(urls()).toHaveLength(3);
    expect(urls().every(isEox)).toBe(true);
  });

  it("border tile falls back to the neighbour then to EOX", async () => {
    const edge = satUrl(53.6805, 10.0);
    const partial = makePng({ alpha: (x) => (x < 32 ? 0 : 255) });
    const full = makePng();
    const answer = (host: string, body: Buffer) => async (url: string | URL) =>
      String(url).includes(host) ? imageResponse(body) : isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : imageResponse(partial);

    // the tile centre lies in Schleswig-Holstein: its answer is partly empty, Hamburg's is complete
    fetchMock.mockImplementation(answer("geodienste.hamburg.de", full));
    const t = await tokenFor();
    const viaNeighbour = await app.inject({ method: "GET", url: `${edge}?t=${t}` });
    expect(viaNeighbour.statusCode).toBe(200);
    expect(viaNeighbour.rawPayload.equals(full)).toBe(true);
    expect(urls().map((u) => new URL(u).host)).toEqual(["dienste.gdi-sh.de", "geodienste.hamburg.de"]);
    expect(new URL(urls()[0]!).searchParams.get("FORMAT")).toBe("image/png");
    expect(new URL(urls()[0]!).searchParams.get("TRANSPARENT")).toBe("TRUE");

    // both are incomplete: EOX answers
    fetchMock.mockReset();
    fetchMock.mockImplementation(answer("nowhere.test", partial));
    const t2 = await tokenFor();
    const other = satUrl(53.6805, 10.0, 16);
    const viaEox = await app.inject({ method: "GET", url: `${other}?t=${t2}` });
    expect(viaEox.statusCode).toBe(200);
    expect(viaEox.rawPayload.equals(EOX_JPEG)).toBe(true);
    expect(urls().map((u) => new URL(u).host)).toEqual(["dienste.gdi-sh.de", "geodienste.hamburg.de", "tiles.maps.eox.at"]);
  });

  it("a border tile that is settled is not asked again for about a day", async () => {
    const partial = makePng({ alpha: (x) => (x < 32 ? 0 : 255) });
    fetchMock.mockImplementation(async (url: string | URL) =>
      isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : imageResponse(partial),
    );
    const edge = satUrl(53.6805, 10.0);
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `${edge}?t=${t}` });
    const calls = fetchMock.mock.calls.length;
    now += 23 * 3600_000;
    const t2 = await tokenFor();
    const again = await app.inject({ method: "GET", url: `${edge}?t=${t2}` });
    expect(again.rawPayload.equals(EOX_JPEG)).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(calls);
    now += 2 * 3600_000;
    const t3 = await tokenFor();
    await app.inject({ method: "GET", url: `${edge}?t=${t3}` });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
  });

  it.each([
    ["a WMS exception document", () => imageResponse(Buffer.from("<?xml version='1.0'?><ServiceExceptionReport/>"), "application/vnd.ogc.se_xml")],
    ["an HTML error page labelled as an image", () => imageResponse(Buffer.from("<html>error</html>"), "image/jpeg")],
    ["a tiny blank JPEG", () => imageResponse(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 1)]), "image/jpeg")],
    ["a fully transparent PNG", () => imageResponse(makePng({ alpha: () => 0 }))],
    ["a tiny transparent PNG", () => imageResponse(EMPTY_PNG)],
  ])("an exception page or blank image is never cached as a tile (%s)", async (_label, bad) => {
    fetchMock.mockImplementation(async (url: string | URL) => (isEox(url) ? new Response("down", { status: 503 }) : bad()));
    const t = await tokenFor();
    const res = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.732)}?t=${t}` });
    expect(res.statusCode).toBe(502);
    expect(tileFiles()).toEqual([]);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("a blank answer from the state is replaced by EOX, and the EOX tile is what gets cached", async () => {
    fetchMock.mockImplementation(async (url: string | URL) =>
      isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : imageResponse(Buffer.from("<ServiceException/>"), "text/xml"),
    );
    const t = await tokenFor();
    const res = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.732)}?t=${t}` });
    expect(res.rawPayload.equals(EOX_JPEG)).toBe(true);
    expect(tileFiles()).toHaveLength(1);
  });

  it("a failing state is skipped for a minute and asked again after the stand-in expires", async () => {
    let stateCalls = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (isEox(url)) return imageResponse(EOX_JPEG, "image/jpeg");
      stateCalls++;
      return stateCalls === 1 ? new Response("down", { status: 503 }) : imageResponse(STATE_JPEG, "image/jpeg");
    });
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.732)}?t=${t}` });
    const second = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.7345)}?t=${t}` });
    expect(second.rawPayload.equals(EOX_JPEG)).toBe(true);
    expect(stateCalls).toBe(1);
    now += 11 * 60_000;
    const t2 = await tokenFor();
    const later = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.732)}?t=${t2}` });
    expect(later.rawPayload.equals(STATE_JPEG)).toBe(true);
  });

  it("per-provider cap: one state is asked a few times a minute, then EOX answers", async () => {
    await app.close();
    app = await build({ stateLimits: { concurrency: 3, perMinute: 2 } });
    fetchMock.mockImplementation(async (url: string | URL) =>
      isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : imageResponse(STATE_JPEG, "image/jpeg"),
    );
    const t = await tokenFor();
    const results = [];
    for (const lng of [9.72, 9.73, 9.74]) {
      results.push(await app.inject({ method: "GET", url: `${satUrl(52.3759, lng)}?t=${t}` }));
    }
    expect(results.map((r) => r.rawPayload.equals(STATE_JPEG))).toEqual([true, true, false]);
    expect(urls().filter((u) => u.includes("lgln.niedersachsen.de"))).toHaveLength(2);
    // another state has its own cap
    const other = await app.inject({ method: "GET", url: `${satUrl(48.1374, 11.5755)}?t=${t}` });
    expect(other.rawPayload.equals(STATE_JPEG)).toBe(true);
  });

  it("per-provider cap: one state gets only a few requests at once", async () => {
    await app.close();
    app = await build({ stateLimits: { concurrency: 1, perMinute: 100 }, queueWaitMs: 100 });
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (isEox(url)) return imageResponse(EOX_JPEG, "image/jpeg");
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 40));
      active--;
      return imageResponse(STATE_JPEG, "image/jpeg");
    });
    const t = await tokenFor();
    await Promise.all([9.72, 9.73, 9.74].map((lng) => app.inject({ method: "GET", url: `${satUrl(52.3759, lng)}?t=${t}` })));
    expect(peak).toBe(1);
  });

  it.each([
    ["a tiny blank JPEG", () => imageResponse(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 1)]), "image/jpeg")],
    ["a fully transparent PNG", () => imageResponse(makePng({ alpha: () => 0 }))],
    ["a broken PNG", () => imageResponse(Buffer.concat([PNG, Buffer.alloc(3000, 2)]))],
  ])("keeps the EOX stand-in for %s for about a day, not for a week", async (_label, blank) => {
    fetchMock.mockImplementation(async (url: string | URL) => (isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : blank()));
    const hannover = satUrl(52.3759, 9.732);
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `${hannover}?t=${t}` });
    const calls = fetchMock.mock.calls.length;
    now += 23 * 3600_000;
    await app.inject({ method: "GET", url: `${hannover}?t=${await tokenFor()}` });
    expect(fetchMock.mock.calls.length).toBe(calls);
    now += 2 * 3600_000;
    await app.inject({ method: "GET", url: `${hannover}?t=${await tokenFor()}` });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
  });

  it("one exception document does not skip the state for the next tile", async () => {
    let stateCalls = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (isEox(url)) return imageResponse(EOX_JPEG, "image/jpeg");
      stateCalls++;
      return stateCalls === 1
        ? imageResponse(Buffer.from("<ServiceExceptionReport/>"), "application/vnd.ogc.se_xml")
        : imageResponse(STATE_JPEG, "image/jpeg");
    });
    const t = await tokenFor();
    const first = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.732)}?t=${t}` });
    expect(first.rawPayload.equals(EOX_JPEG)).toBe(true);
    const second = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.7345)}?t=${t}` });
    expect(second.rawPayload.equals(STATE_JPEG)).toBe(true);
    expect(stateCalls).toBe(2);
    // the stand-in of the bad tile is short lived
    now += 11 * 60_000;
    const again = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.732)}?t=${await tokenFor()}` });
    expect(again.rawPayload.equals(STATE_JPEG)).toBe(true);
  });

  it("an oversized answer from the state is a bad tile, not a reason to skip the state", async () => {
    let stateCalls = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (isEox(url)) return imageResponse(EOX_JPEG, "image/jpeg");
      stateCalls++;
      return stateCalls === 1 ? imageResponse(Buffer.concat([JPEG, Buffer.alloc(300 * 1024, 1)]), "image/jpeg") : imageResponse(STATE_JPEG, "image/jpeg");
    });
    const t = await tokenFor();
    await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.732)}?t=${t}` });
    const second = await app.inject({ method: "GET", url: `${satUrl(52.3759, 9.7345)}?t=${t}` });
    expect(second.rawPayload.equals(STATE_JPEG)).toBe(true);
  });

  it("a saturated state queue sends the tile to EOX instead of answering 503", async () => {
    await app.close();
    app = await build({ stateLimits: { concurrency: 1, perMinute: 100 }, queueWaitMs: 50 });
    fetchMock.mockImplementation(async (url: string | URL) => {
      if (isEox(url)) return imageResponse(EOX_JPEG, "image/jpeg");
      await new Promise((r) => setTimeout(r, 300));
      return imageResponse(STATE_JPEG, "image/jpeg");
    });
    const t = await tokenFor();
    const all = await Promise.all([9.72, 9.73, 9.74].map((lng) => app.inject({ method: "GET", url: `${satUrl(52.3759, lng)}?t=${t}` })));
    expect(all.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(all.filter((r) => r.rawPayload.equals(EOX_JPEG)).length).toBeGreaterThanOrEqual(1);
  });

  it("a border tile with an opaque fill is partial and is not used", async () => {
    const filled = makePng({ colorType: 2, solid: (x) => x < 24 });
    const good = makePng({ colorType: 2 });
    fetchMock.mockImplementation(async (url: string | URL) =>
      String(url).includes("geodienste.hamburg.de") ? imageResponse(good) : isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : imageResponse(filled),
    );
    const t = await tokenFor();
    const res = await app.inject({ method: "GET", url: `${satUrl(53.6805, 10.0)}?t=${t}` });
    expect(res.rawPayload.equals(good)).toBe(true);
  });

  it("Bayern, which fills ground outside its state with white, is not asked for a border tile", async () => {
    fetchMock.mockImplementation(async (url: string | URL) =>
      isEox(url) ? imageResponse(EOX_JPEG, "image/jpeg") : imageResponse(STATE_JPEG, "image/jpeg"),
    );
    const t = await tokenFor();
    // Neu-Ulm on the Danube at z16: the tile centre is in Bayern, the river is the state border
    const edge = await app.inject({ method: "GET", url: `${satUrl(48.4, 9.9985, 16)}?t=${t}` });
    expect(edge.rawPayload.equals(EOX_JPEG)).toBe(true);
    expect(urls().some((u) => u.includes("bayernwolke"))).toBe(false);
    const inside = await app.inject({ method: "GET", url: `${satUrl(48.1374, 11.5755, 16)}?t=${t}` });
    expect(inside.rawPayload.equals(STATE_JPEG)).toBe(true);
  });

  it("every enabled state service is on the host allow-list, and no switched-off one is asked", async () => {
    const { ALLOWED_UPSTREAM_HOSTS } = await import("~server/lib/upstreamFetch.js");
    const { STATE_IMAGERY, STATE_IDS } = await import("@liftr/shared");
    for (const id of STATE_IDS) {
      const e = STATE_IMAGERY[id];
      const url = e.kind === "wms" ? e.url : e.template;
      expect(url.startsWith("https://"), id).toBe(true);
      if (e.enabled) expect(ALLOWED_UPSTREAM_HOSTS.has(new URL(url).hostname), id).toBe(true);
    }
    expect(STATE_IDS.filter((id) => !STATE_IMAGERY[id].enabled).sort()).toEqual(["BW", "ST"]);
  });
});

describe("GET /api/app-release dev override", () => {
  const fake = {
    tag: "v9.9.9",
    notes: "fake",
    publishedAt: null,
    pageUrl: "https://github.com/LetsGaming/liftr/releases/tag/v9.9.9",
    apkUrl: "http://localhost:4455/liftr-9.9.9.apk",
    apkDigest: "sha256:" + "a".repeat(64),
    apkSize: 1234,
  };
  let file: string;
  beforeEach(() => {
    file = path.join(cacheDir, "fake-release.json");
    writeFileSync(file, JSON.stringify(fake));
  });

  it("serves the named file outside production and never asks GitHub", async () => {
    await app.close();
    app = await build({ devReleaseFile: file, nodeEnv: "development" });
    const res = await app.inject({ method: "GET", url: "/api/app-release" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(fake);
    expect(fetchMock).not.toHaveBeenCalled();
    writeFileSync(file, JSON.stringify({ ...fake, apkDigest: null }));
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).json().apkDigest).toBeNull();
  });

  it.each(["production", undefined, "", "staging", "Development"])("fails closed: ignored when NODE_ENV is %s", async (nodeEnv) => {
    await app.close();
    fetchMock.mockResolvedValue(new Response("{}", { status: 404 }));
    app = await build({ devReleaseFile: file, nodeEnv });
    const res = await app.inject({ method: "GET", url: "/api/app-release" });
    expect(res.statusCode).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is honoured when NODE_ENV is test", async () => {
    await app.close();
    app = await build({ devReleaseFile: file, nodeEnv: "test" });
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode).toBe(200);
  });

  it("is off when no file is named", async () => {
    await app.close();
    fetchMock.mockResolvedValue(new Response("{}", { status: 404 }));
    app = await build({ nodeEnv: "development" });
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers 502 for a missing or malformed file", async () => {
    await app.close();
    app = await build({ devReleaseFile: path.join(cacheDir, "nope.json"), nodeEnv: "development" });
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode).toBe(502);
    writeFileSync(file, "{not json");
    await app.close();
    app = await build({ devReleaseFile: file, nodeEnv: "development" });
    expect((await app.inject({ method: "GET", url: "/api/app-release" })).statusCode).toBe(502);
  });
});
