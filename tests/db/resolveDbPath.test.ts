import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDbPath } from "@liftr/db";

afterEach(() => vi.unstubAllEnvs());

describe("resolveDbPath under the test runner", () => {
  it("the runner points every test at a temporary database", () => {
    const configured = process.env.LIFTR_DB_PATH!;
    expect(path.resolve(configured).startsWith(path.resolve(tmpdir()))).toBe(true);
    expect(resolveDbPath("/repo")).toEqual({ path: configured, usedDefault: false });
  });

  it("refuses to fall back to the shared database", () => {
    vi.stubEnv("LIFTR_DB_PATH", "");
    expect(() => resolveDbPath("/repo")).toThrow(/LIFTR_DB_PATH/);
  });
});
