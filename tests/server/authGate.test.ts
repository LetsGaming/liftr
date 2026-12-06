import http from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OWNER_USER_ID } from "@liftr/db";
import { registerAuthGate } from "~server/auth.js";
import { createSession } from "~server/repositories/authRepository.js";
import { generateSessionToken, hashSessionToken } from "~server/lib/sessionTokens.js";
import { createTestDb } from "./helpers/testDb.js";

// A real socket: app.inject() normalizes the request target, so it cannot send these forms.
describe("auth gate", () => {
  let app: FastifyInstance;
  let port: number;
  const token = generateSessionToken();

  beforeAll(async () => {
    const db = createTestDb();
    await createSession(db, OWNER_USER_ID, hashSessionToken(token));
    app = Fastify({ logger: false });
    registerAuthGate(app, db);
    app.get("/api/private", async () => ({ ok: true }));
    app.get("/api/private/:id", async () => ({ ok: true }));
    app.get("/api/health", async () => ({ ok: true }));
    app.get("/api/tiles/token", async () => ({ ok: true }));
    app.get("/api/tiles/:provider/:z/:x/:y", async () => ({ ok: true }));
    app.get("/*", async () => "static");
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await app.close();
  });

  const status = (path: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      http
        .request({ host: "127.0.0.1", port, path, headers }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        })
        .on("error", reject)
        .end();
    });

  it.each([
    "/api/private",
    "/api/private?x=1",
    "/api/private/1",
    "/%61pi/private",
    "/%61%70%69/private",
    "http://example.test/api/private",
  ])("rejects %s without a session", async (path) => {
    expect(await status(path)).toBe(401);
  });

  it("lets a valid session through", async () => {
    expect(await status("/api/private", { authorization: `Bearer ${token}` })).toBe(200);
  });

  it("leaves only the tile route open, which checks its own signed token", async () => {
    expect(await status("/api/tiles/osm/1/0/0")).toBe(200);
    expect(await status("/api/tiles/token")).toBe(401);
    expect(await status("/api/tiles/token", { authorization: `Bearer ${token}` })).toBe(200);
  });

  it.each(["/api/health", "/api/health?probe=1", "/index.html"])("serves %s without a session", async (path) => {
    expect(await status(path)).toBe(200);
  });
});
