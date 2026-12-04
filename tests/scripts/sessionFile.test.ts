import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionFile, sessionPaths, updateSessionFile, writeSessionFile } from "../../scripts/lib/sessionFile.mjs";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "liftr-session-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("session files", () => {
  it("keeps each id's data and logs apart", () => {
    expect(sessionPaths("repo", "a")).toEqual({
      dataDir: path.join("repo", "data", "agent-a"),
      logDir: path.join("repo", "logs", "agent-a"),
      sessionFile: path.join("repo", "data", "agent-a", "dev-session.json"),
    });
  });

  it("reads null when there is no session", () => {
    expect(readSessionFile(path.join(dir, "dev-session.json"))).toBeNull();
  });

  it("treats a corrupt file as no session and says so", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = path.join(dir, "dev-session.json");
    for (const content of ["", "{ half", "null", "[1]"]) {
      writeFileSync(file, content);
      expect(readSessionFile(file)).toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it("merges what a half-started session records", () => {
    const file = path.join(dir, "dev-session.json");
    updateSessionFile(file, { backendPid: 1 });
    updateSessionFile(file, { vitePid: 2 });
    updateSessionFile(file, { android: { serial: "emulator-5554" } });
    expect(readSessionFile(file)).toEqual({ backendPid: 1, vitePid: 2, android: { serial: "emulator-5554" } });

    writeSessionFile(file, { id: "a" });
    expect(readSessionFile(file)).toEqual({ id: "a" });
  });
});
