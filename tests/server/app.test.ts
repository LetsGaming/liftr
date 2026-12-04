import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import staticFiles from "@fastify/static";
import { errorLogs } from "@liftr/db";
import { configureApp, corsOrigin, MULTIPART_LIMITS, NATIVE_APP_ORIGINS } from "~server/app.js";
import { registerAuthGate } from "~server/auth.js";
import { env } from "~server/env.js";
import { dbErrorReporter } from "~server/lib/errorReporters.js";
import { reportError } from "~server/lib/errorReporting.js";
import { registerRunRoutes } from "~server/routes/runs.js";
import { createTestApp } from "./helpers/testApp.js";
import { createTestDb } from "./helpers/testDb.js";

describe("cors origin", () => {
  it("reflects any origin when LIFTR_ALLOWED_ORIGINS is unset", () => {
    expect(corsOrigin(null)).toBe(true);
  });

  it("always allows the native app's WebView origins alongside a configured allow-list", () => {
    const result = corsOrigin(["https://liftr.example.com"]);
    expect(result).toEqual(["https://liftr.example.com", ...NATIVE_APP_ORIGINS]);
  });
});

describe("security headers", () => {
  it("sets X-Content-Type-Options and X-Frame-Options on every response", async () => {
    const app = configureApp(Fastify({ logger: false }));
    await app.register(helmet);
    app.get("/test", async () => ({ ok: true }));
    await app.ready();

    const res = await app.inject({ method: "GET", url: "/test" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBeDefined();
  });

  // Helmet defaults Cross-Origin-Resource-Policy to "same-origin", which would block the
  // native/Capacitor client from loading exercise-catalog images served from this same API (see
  // app.ts's helmet registration comment). Must be explicitly overridden to "cross-origin".
  it("sets Cross-Origin-Resource-Policy to cross-origin, not helmet's same-origin default", async () => {
    const app = configureApp(Fastify({ logger: false }));
    await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } });
    app.get("/test", async () => ({ ok: true }));
    await app.ready();

    const res = await app.inject({ method: "GET", url: "/test" });
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
  });
});

describe("validation error responses", () => {
  it("collapses a repeated array-item issue (e.g. a stringified 'ele' on every route point) into a single count", async () => {
    const { app } = await createTestApp();
    registerRunRoutes(app, createTestDb());
    await app.ready();

    const points = Array.from({ length: 50 }, (_, i) => ({ t: "2026-09-21T14:23:52.477Z", lat: 52.5, lon: 13.4, ele: `${i}` }));
    const res = await app.inject({
      method: "POST",
      url: "/api/runs/healthconnect",
      payload: { platformId: "hc-1", workoutType: "WALKING", points },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.detail).toContain("(x50)");
    expect(body.detail.length).toBeLessThan(500);
  });
});

describe("public routes", () => {
  function appWithAuthHook() {
    const db = createTestDb();
    const app = configureApp(Fastify({ logger: false }));
    registerAuthGate(app, db);
    app.get("/api/health", async () => ({ ok: true, service: "liftr", version: env.version }));
    app.get("/api/workouts", async () => ({ workouts: [] }));
    return app;
  }

  it("serves /api/health with no Authorization header, since health checks (Docker, CI) need this", async () => {
    const app = appWithAuthHook();
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, service: "liftr", version: env.version });
  });

  it("still requires auth on an ordinary /api/* route", async () => {
    const app = appWithAuthHook();
    const res = await app.inject({ method: "GET", url: "/api/workouts" });
    expect(res.statusCode).toBe(401);
  });
});

describe("/api/health version", () => {
  it("matches packages/server/package.json's version, kept in sync by scripts/bump-version.mjs", async () => {
    const pkgVersion = await import("../../packages/server/package.json", { with: { type: "json" } }).then(
      (m) => m.default.version,
    );
    expect(env.version).toBe(pkgVersion);
  });
});

/** `app.inject` and `fetch` normalise the path, so only a raw request line sends it unchanged. */
function rawGet(port: number, target: string): Promise<{ status: number | undefined; body: unknown }> {
  return new Promise((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: target }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on("error", reject);
  });
}

describe("client errors", () => {
  async function appWithErrorLog() {
    const db = createTestDb();
    const reports: Promise<void>[] = [];
    const app = configureApp(Fastify({ logger: false }), {
      onUnexpectedError: (error, request) => {
        const context = { method: request.method, url: request.url, statusCode: 500 };
        reports.push(reportError([dbErrorReporter(db)], error, context, () => {}));
      },
    });
    const errorLogRows = async () => {
      await Promise.all(reports);
      return db.select().from(errorLogs);
    };
    return { app, errorLogRows };
  }

  it("a malformed path returns its 4xx status and writes no error log row", async () => {
    const { app, errorLogRows } = await appWithErrorLog();
    const root = mkdtempSync(path.join(tmpdir(), "liftr-static-"));
    try {
      await app.register(staticFiles, { root, prefix: "/" });
      await app.listen({ port: 0, host: "127.0.0.1" });
      const { port } = app.server.address() as AddressInfo;
      for (const target of ["//api/workouts", "/z/.."]) {
        expect(await rawGet(port, target), target).toEqual({ status: 403, body: { error: "bad_request" } });
      }
      expect(await errorLogRows()).toEqual([]);
    } finally {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("logs a client error as a warning with its code and message", async () => {
    const lines: string[] = [];
    const app = configureApp(Fastify({ logger: { level: "warn", stream: { write: (line: string) => void lines.push(line) } } }));
    app.post("/echo", async (req) => req.body);
    await app.inject({ method: "POST", url: "/echo", payload: "{", headers: { "content-type": "application/json" } });

    const entries = lines.map((line) => JSON.parse(line));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 40, code: "FST_ERR_CTP_INVALID_JSON_BODY", statusCode: 400 });
    expect(entries[0].message).toBeTruthy();
  });

  it("still reports an unexpected error as a 500", async () => {
    const { app, errorLogRows } = await appWithErrorLog();
    app.get("/boom", async () => {
      throw new Error("boom");
    });
    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(500);
    expect(await errorLogRows()).toHaveLength(1);
  });

  describe("upload limits", () => {
    const boundary = "----liftrLimitBoundary";
    const field = (name: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\nx\r\n`;
    const file = (content: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="run.gpx"\r\n\r\n${content}\r\n`;

    async function upload(parts: string[]) {
      const onUnexpectedError = vi.fn();
      const app = configureApp(Fastify({ logger: false }), { onUnexpectedError });
      await app.register(multipart, { limits: MULTIPART_LIMITS });
      app.post("/upload", async (req) => {
        const part = await req.file();
        return { size: (await part!.toBuffer()).length };
      });
      const res = await app.inject({
        method: "POST",
        url: "/upload",
        payload: parts.join("") + `--${boundary}--\r\n`,
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      });
      expect(onUnexpectedError).not.toHaveBeenCalled();
      return res;
    }

    it("accepts a file of 10 MiB", async () => {
      const res = await upload([file("a".repeat(10 * 1024 * 1024))]);
      expect(res.json()).toEqual({ size: 10 * 1024 * 1024 });
    });

    it("rejects a file over 10 MiB with 413", async () => {
      const res = await upload([file("a".repeat(10 * 1024 * 1024 + 1))]);
      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({ error: "payload_too_large" });
    });

    it("rejects more than 10 fields and no file with 413", async () => {
      const res = await upload(Array.from({ length: 11 }, (_, i) => field(`f${i}`)));
      expect(res.statusCode).toBe(413);
    });

    it("reads only the first of two files", async () => {
      const res = await upload([file("a"), file("bb")]);
      expect(res.json()).toEqual({ size: 1 });
    });

    it("limits a field to 1024 bytes", () => {
      expect(MULTIPART_LIMITS.fieldSize).toBe(1024);
    });

    it("answers a request that is not multipart with 406", async () => {
      const app = configureApp(Fastify({ logger: false }));
      await app.register(multipart, { limits: MULTIPART_LIMITS });
      app.post("/upload", async (req) => ({ file: await req.file() }));
      const res = await app.inject({ method: "POST", url: "/upload", payload: {} });

      expect(res.statusCode).toBe(406);
    });
  });
});
