import { spawn, type ChildProcess } from "node:child_process";
import { RUN_LIMITS } from "@liftr/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunParseError, ServerBusyError } from "~server/lib/errors.js";
import { PARSE_LIMITS, parseRunFile, startParseChild } from "~server/lib/parseRunFile.js";
import { emptyRecordsFit, slowFit } from "../helpers/fitFile.js";

const { forks } = vi.hoisted(() => ({
  forks: [] as { child: ChildProcess; options: { env?: NodeJS.ProcessEnv; execArgv?: string[] } }[],
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const fork = (...args: Parameters<typeof actual.fork>) => {
    const child = actual.fork(...args);
    forks.push({ child, options: args[2] as (typeof forks)[number]["options"] });
    return child;
  };
  return { ...actual, fork, default: { ...actual, fork } };
});

const trkpt = '<trkpt lat="52.5" lon="13.4"><ele>34</ele><time>2026-01-01T10:00:00Z</time></trkpt>';
const gpx = (points: string) => Buffer.from(`<gpx><trk><trkseg>${points}</trkseg></trk></gpx>`);
const tooComplex = new RunParseError("file_too_complex");
const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Each of these is one huge piece of text, which the XML parser builds character by character. */
const fileSize = RUN_LIMITS.importFileMaxMiB * 1024 * 1024;
const longTextFiles = {
  "one long text": () => Buffer.from(`<gpx><name>${"x".repeat(fileSize - 30)}</name></gpx>`),
  "a long run of entities": () => Buffer.from(`<gpx><name>${"&amp;".repeat(Math.floor((fileSize - 30) / 5))}</name></gpx>`),
  "unclosed tags before whitespace": () => Buffer.from(`<gpx><trk><trkseg>${trkpt}`.padEnd(fileSize, " ")),
};

describe("parseRunFile", () => {
  beforeEach(() => {
    forks.length = 0;
  });

  it("returns the points that the child parsed", async () => {
    const points = await parseRunFile("gpx", gpx(trkpt));

    expect(points).toEqual([{ t: Date.parse("2026-01-01T10:00:00Z"), lat: 52.5, lon: 13.4, ele: 34 }]);
  });

  it("passes the parser's own message on", async () => {
    await expect(parseRunFile("fit", Buffer.from("no fit file"))).rejects.toEqual(new RunParseError("not a valid FIT file"));
  });

  it("caps the child's heap and keeps the server's environment from it", async () => {
    vi.stubEnv("LIFTR_ORS_API_KEY", "secret");
    vi.stubEnv("NODE_OPTIONS", "--max-old-space-size=4096");
    try {
      await parseRunFile("gpx", gpx(trkpt));
    } finally {
      vi.unstubAllEnvs();
    }

    const { env, execArgv } = forks[0]!.options;
    expect(execArgv).toContain(`--max-old-space-size=${PARSE_LIMITS.maxOldSpaceMb}`);
    expect(Object.keys(env!).filter((key) => !["SystemRoot", "TEMP", "TMP", "TMPDIR"].includes(key))).toEqual([]);
  });

  it("parses a file at the point cap within the default limits", async () => {
    const points = await parseRunFile("gpx", gpx(trkpt.repeat(RUN_LIMITS.pointsMax)));

    expect(points).toHaveLength(RUN_LIMITS.pointsMax);
  }, 60_000);

  it.each(Object.entries(longTextFiles))(
    "survives %s",
    async (_name, file) => {
      await expect(parseRunFile("gpx", file())).rejects.toEqual(tooComplex);
      await expect(parseRunFile("gpx", gpx(trkpt))).resolves.toHaveLength(1);
    },
    60_000,
  );

  it("rejects a file that needs more memory than the limit, and stays responsive", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      const limits = { ...PARSE_LIMITS, maxOldSpaceMb: 64 };
      await expect(parseRunFile("fit", emptyRecordsFit(3_000_000), limits)).rejects.toEqual(tooComplex);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(3);
  }, 60_000);

  it("rejects a file that needs more time than the limit and leaves no process behind", async () => {
    const limits = { ...PARSE_LIMITS, timeoutMs: 1000 };

    await expect(parseRunFile("fit", slowFit(2_000_000), limits)).rejects.toEqual(tooComplex);

    expect(isAlive(forks[0]!.child.pid!)).toBe(false);
  }, 60_000);

  // Windows ends a child with its parent by itself; Linux does not. A stand-in for the server makes the
  // child's own watch testable on both.
  it("ends the child when the server process is gone", async () => {
    const server = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    const child = startParseChild(PARSE_LIMITS, server.pid);
    try {
      const ended = new Promise((resolve) => child.once("exit", resolve));
      await new Promise((resolve) => child.send({ format: "fit", bytes: slowFit(2_000_000) }, resolve));
      // Long enough for the child to be inside the parser, where it handles no events.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(isAlive(child.pid!)).toBe(true);

      server.kill("SIGKILL");

      await expect(Promise.race([ended.then(() => "ended"), new Promise((r) => setTimeout(r, 4000, "running"))])).resolves.toBe(
        "ended",
      );
    } finally {
      server.kill("SIGKILL");
      child.kill("SIGKILL");
    }
  }, 60_000);

  it("refuses a file when too many wait, and accepts one again afterwards", async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => parseRunFile("gpx", gpx(trkpt))));

    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(3);
    for (const result of refused) expect(result.reason).toBeInstanceOf(ServerBusyError);
    await expect(parseRunFile("gpx", gpx(trkpt))).resolves.toHaveLength(1);
  }, 60_000);
});
