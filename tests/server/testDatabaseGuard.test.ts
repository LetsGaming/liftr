import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "@liftr/db";
import { describe, expect, it } from "vitest";
import { assertTestDatabase } from "../setupTestDatabaseGuard.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("test database guard", () => {
  it("accepts a file under the OS temp directory", () => {
    expect(() => assertTestDatabase(path.join(tmpdir(), "liftr-vitest-1", "liftr.db"), repoRoot)).not.toThrow();
  });

  it.each([
    ["the default database", path.join(repoRoot, "data", "liftr.db")],
    ["any file in the repo data folder", path.join(repoRoot, "data", "agent-x", "liftr.db")],
    ["a path outside the temp directory", path.join(repoRoot, "somewhere.db")],
    ["an unset path", ""],
  ])("rejects %s", (_name, dbPath) => {
    expect(() => assertTestDatabase(dbPath, repoRoot)).toThrow();
  });

  it("rejects an images folder in the repo data folder or outside the temp directory", () => {
    const ok = path.join(tmpdir(), "liftr-vitest-1", "liftr.db");
    expect(() => assertTestDatabase(ok, repoRoot, path.join(repoRoot, "data", "images"))).toThrow();
    expect(() => assertTestDatabase(ok, repoRoot, path.join(repoRoot, "images"))).toThrow();
    expect(() => assertTestDatabase(ok, repoRoot, path.join(tmpdir(), "images"))).not.toThrow();
    expect(() => assertTestDatabase(ok, repoRoot, undefined)).not.toThrow();
  });

  it("refuses to open a database file outside the temp directory, even when the path goes straight to createDb", () => {
    expect(() => createDb(path.join(repoRoot, "data", "liftr.db"))).toThrow(/temporary/);
    expect(() => createDb(path.join(repoRoot, "data", "agent-x", "liftr.db"))).toThrow(/temporary/);
  });

  it("points this run and the server module at the temporary database", async () => {
    const { env } = await import("~server/env.js");
    expect(path.resolve(env.dbPath)).toBe(path.resolve(process.env.LIFTR_DB_PATH!));
    expect(() => assertTestDatabase(env.dbPath, repoRoot)).not.toThrow();
    const relative = path.relative(path.join(repoRoot, "data"), path.resolve(env.dbPath));
    expect(relative.startsWith("..")).toBe(true);
  });
});
