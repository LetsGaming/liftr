import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import staticFiles from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configureApp } from "~server/app.js";
import { registerAuthGate } from "~server/auth.js";
import { createTestDb } from "./helpers/testDb.js";

// A real socket: app.inject() normalizes the request target, so it cannot send these forms.
describe("caching of answers", () => {
  let app: FastifyInstance;
  let port: number;
  const root = mkdtempSync(path.join(tmpdir(), "liftr-no-store-"));

  beforeAll(async () => {
    mkdirSync(path.join(root, "images"));
    writeFileSync(path.join(root, "images", "a.txt"), "image");
    writeFileSync(path.join(root, "index.html"), "<!doctype html>");
    app = configureApp(Fastify({ logger: false }));
    await app.register(staticFiles, { root: path.join(root, "images"), prefix: "/images/", decorateReply: false });
    await app.register(staticFiles, { root, prefix: "/", decorateReply: true });
    registerAuthGate(app, createTestDb());
    app.get("/api/health", async () => ({ ok: true }));
    app.get("/api/private", async () => ({ ok: true }));
    app.get("/api/auth/status", async (_req, reply) => reply.header("Cache-Control", "public, max-age=300").send({ ok: true }));
    app.get("/api/auth/login", async () => {
      throw new Error("boom");
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  const get = (target: string) =>
    new Promise<{ status: number; cacheControl: string | undefined }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: target }, (res) => {
          res.resume();
          resolve({ status: res.statusCode!, cacheControl: res.headers["cache-control"] });
        })
        .on("error", reject);
    });

  it.each([
    ["/api/health", 200],
    ["/%61pi/health", 200],
    ["http://example.test/api/health", 200],
    ["/api/auth/status", 200],
    ["/api/private", 401],
    ["/api/auth/login", 500],
  ])("forbids storing the answer of %s", async (target, status) => {
    expect(await get(target)).toEqual({ status, cacheControl: "no-store" });
  });

  it.each(["/images/a.txt", "/index.html"])("leaves the caching of %s as it is", async (target) => {
    expect(await get(target)).toEqual({ status: 200, cacheControl: "public, max-age=0" });
  });
});
