import { describe, expect, it } from "vitest";
import { isSessionEmulatorCommand, parsePsLine, startedAsRecorded } from "../../scripts/lib/processIdentity.mjs";

const session = { avdName: "liftr-a", consolePort: 5556 };

describe("isSessionEmulatorCommand", () => {
  it("accepts this session's launcher and its qemu child", () => {
    expect(isSessionEmulatorCommand("C:\\Android\\emulator\\emulator.exe -avd liftr-a -port 5556 -no-snapshot", session)).toBe(true);
    expect(isSessionEmulatorCommand("/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64 -avd liftr-a -port 5556", session)).toBe(true);
  });

  it("rejects another AVD, another port and another program", () => {
    expect(isSessionEmulatorCommand("emulator -avd liftr-ab -port 5556", session)).toBe(false);
    expect(isSessionEmulatorCommand("emulator -avd other -port 5556", session)).toBe(false);
    expect(isSessionEmulatorCommand("emulator -avd liftr-a -port 55560", session)).toBe(false);
    expect(isSessionEmulatorCommand("emulator -avd liftr-a", session)).toBe(false);
    expect(isSessionEmulatorCommand("notepad.exe -avd liftr-a -port 5556", session)).toBe(false);
    expect(isSessionEmulatorCommand("C:\\Android\\emulator/emulator  -kill 18500 -sleep 20", session)).toBe(false);
    expect(isSessionEmulatorCommand(null, session)).toBe(false);
  });
});

describe("startedAsRecorded", () => {
  const at = Date.parse("2026-12-04T10:00:00.000Z");

  it("accepts a process that started when the session spawned it", () => {
    expect(startedAsRecorded(at + 900, { spawnedAt: "2026-12-04T10:00:00.000Z" })).toBe(true);
  });

  it("rejects a later or earlier process under the same PID", () => {
    expect(startedAsRecorded(at + 60_000, { spawnedAt: "2026-12-04T10:00:00.000Z" })).toBe(false);
    expect(startedAsRecorded(at - 60_000, { spawnedAt: "2026-12-04T10:00:00.000Z" })).toBe(false);
  });

  it("falls back to the session's start time for a session file without spawn times", () => {
    const sessionStartedAt = "2026-12-04T10:05:00.000Z";
    expect(startedAsRecorded(at, { sessionStartedAt })).toBe(true);
    expect(startedAsRecorded(at + 10 * 60_000, { sessionStartedAt })).toBe(false);
    expect(startedAsRecorded(at - 2 * 3_600_000, { sessionStartedAt })).toBe(false);
  });

  it("proves nothing without a recorded or a process start time", () => {
    expect(startedAsRecorded(at, {})).toBe(false);
    expect(startedAsRecorded(Number.NaN, { spawnedAt: "2026-12-04T10:00:00.000Z" })).toBe(false);
  });
});

describe("parsePsLine", () => {
  const now = Date.parse("2026-12-04T10:00:00.000Z");

  it("reads the elapsed time and the command line", () => {
    expect(parsePsLine("      01:05 emulator -avd liftr-a\n", now)).toEqual({ startedMs: now - 65_000, commandLine: "emulator -avd liftr-a" });
    expect(parsePsLine("2-03:00:01 node x\n", now)?.startedMs).toBe(now - (2 * 86_400 + 3 * 3600 + 1) * 1000);
  });

  it("returns null for no process", () => {
    expect(parsePsLine("", now)).toBeNull();
  });
});
