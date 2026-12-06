import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LiftrDb } from "@liftr/db";
import { appMeta, exercises, OWNER_USER_ID, runStandards, standards } from "@liftr/db";
import { configureApp } from "~server/app.js";
import { registerDiagnosticsRoutes } from "~server/routes/diagnostics.js";
import { insertErrorLog } from "~server/repositories/errorLogRepository.js";
import { createTestDb } from "../helpers/testDb.js";

let db: LiftrDb;
let imagesDir: string;

function buildApp(db: LiftrDb, role: "owner" | "member" = "owner") {
  const app = configureApp(Fastify({ logger: false }));
  app.addHook("onRequest", async (request) => {
    request.userId = OWNER_USER_ID;
    request.role = role;
  });
  registerDiagnosticsRoutes(app, db, imagesDir);
  return app;
}

beforeEach(() => {
  db = createTestDb();
  imagesDir = mkdtempSync(path.join(tmpdir(), "liftr-diag-"));
});

afterEach(() => {
  rmSync(imagesDir, { recursive: true, force: true });
});

async function seedHealthyInstall() {
  const [exercise] = await db
    .insert(exercises)
    .values({ slug: "back-squat", movementPattern: "squat" })
    .returning({ id: exercises.id });
  for (const sex of ["male", "female"] as const) {
    await db
      .insert(standards)
      .values({ exerciseId: exercise!.id, sex, metric: "load_ratio", tier: "initiate", division: 3, threshold: 0.5, trust: "real" });
    await db
      .insert(runStandards)
      .values({ category: "5k", sex, tier: "initiate", division: 3, threshold: 2, trust: "real" });
  }
  writeFileSync(path.join(imagesDir, ".seeded-images"), "");
  writeFileSync(path.join(imagesDir, ".seeded-muscles"), "");
  await db.insert(appMeta).values([
    { key: "catalogCurrent", value: "1" },
    { key: "rulesVersion", value: "2" },
    { key: "seedPending", value: "" },
  ]);
}

describe("GET /api/diagnostics/errors", () => {
  it("lists recorded errors, newest first", async () => {
    await insertErrorLog(db, { method: "GET", url: "/api/first", statusCode: 500, message: "boom 1" });
    await insertErrorLog(db, { method: "POST", url: "/api/second", statusCode: 500, message: "boom 2" });
    const app = buildApp(db);
    const res = await app.inject({ method: "GET", url: "/api/diagnostics/errors" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(2);
    expect(body[0].message).toBe("boom 2");
    expect(body[1].message).toBe("boom 1");
  });

  it("403s for a non-owner", async () => {
    const app = buildApp(db, "member");
    const res = await app.inject({ method: "GET", url: "/api/diagnostics/errors" });
    expect(res.statusCode).toBe(403);
  });
});

describe("GET /api/diagnostics/health", () => {
  it("lists missing standards and images", async () => {
    await seedHealthyInstall();
    await db.delete(standards);
    rmSync(path.join(imagesDir, ".seeded-images"));
    const res = await buildApp(db).inject({ method: "GET", url: "/api/diagnostics/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().pendingSeedSteps).toEqual(["standards", "images"]);
  });

  it("lists standards that exist for one sex only", async () => {
    await seedHealthyInstall();
    await db.delete(standards).where(eq(standards.sex, "female"));
    await db.delete(runStandards).where(eq(runStandards.sex, "female"));
    const res = await buildApp(db).inject({ method: "GET", url: "/api/diagnostics/health" });
    expect(res.json().pendingSeedSteps).toEqual(["standards", "runStandards"]);
  });

  it("adds the steps that the last start left pending", async () => {
    await seedHealthyInstall();
    await db.update(appMeta).set({ value: "standards,equipment,images" }).where(eq(appMeta.key, "seedPending"));
    const res = await buildApp(db).inject({ method: "GET", url: "/api/diagnostics/health" });
    expect(res.json().pendingSeedSteps).toEqual(["standards", "equipment", "images"]);
  });

  it("lists every step on an empty install", async () => {
    const res = await buildApp(db).inject({ method: "GET", url: "/api/diagnostics/health" });
    expect(res.json()).toEqual({
      pendingSeedSteps: ["catalog", "standards", "runStandards", "images", "muscles"],
      catalog: "unknown",
      recalculation: "pending",
    });
  });

  it("shows nothing pending on a healthy install", async () => {
    await seedHealthyInstall();
    const res = await buildApp(db).inject({ method: "GET", url: "/api/diagnostics/health" });
    expect(res.json()).toEqual({ pendingSeedSteps: [], catalog: "current", recalculation: "done" });
  });

  it("reports an outdated catalog and a pending recalculation", async () => {
    await seedHealthyInstall();
    await db.update(appMeta).set({ value: "0" }).where(eq(appMeta.key, "catalogCurrent"));
    await db.delete(appMeta).where(eq(appMeta.key, "rulesVersion"));
    const res = await buildApp(db).inject({ method: "GET", url: "/api/diagnostics/health" });
    expect(res.json()).toMatchObject({ catalog: "outdated", recalculation: "pending" });
  });

  it("403s for a non-owner", async () => {
    const res = await buildApp(db, "member").inject({ method: "GET", url: "/api/diagnostics/health" });
    expect(res.statusCode).toBe(403);
  });
});
