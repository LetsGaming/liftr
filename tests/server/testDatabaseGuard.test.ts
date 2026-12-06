import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

  it("points this run and the server module at the temporary database", async () => {
    const { env } = await import("~server/env.js");
    expect(path.resolve(env.dbPath)).toBe(path.resolve(process.env.LIFTR_DB_PATH!));
    expect(() => assertTestDatabase(env.dbPath, repoRoot)).not.toThrow();
    const relative = path.relative(path.join(repoRoot, "data"), path.resolve(env.dbPath));
    expect(relative.startsWith("..")).toBe(true);
  });
});
