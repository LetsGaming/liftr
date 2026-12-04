/**
 * Parses an uploaded GPX or FIT file in a child process. A small file can describe millions of
 * objects, need one huge allocation or keep a parser busy for a very long time, and the size limit
 * cannot tell that in advance. The child has its own heap limit and a deadline, so such a file costs
 * one request instead of the server. A worker thread is not enough: a large allocation in it can
 * abort the whole process.
 */
import { fork, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RunPoint } from "@liftr/shared";
import { RunParseError, ServerBusyError } from "./errors.js";
import { createLimiter } from "./limiter.js";

export type RunFileFormat = "gpx" | "fit";
export interface ParseJob {
  format: RunFileFormat;
  bytes: Uint8Array;
}
export type ParseResult = { points: RunPoint[] } | { error: string };

export const PARSE_LIMITS = {
  /** The server and the child share the container's 512 MB (docker-compose.yml). A file at the point
   *  cap needs about 128 MB of heap, and a child at this cap stays under 400 MB in total. */
  maxOldSpaceMb: 160,
  timeoutMs: 30_000,
};
export type ParseLimits = typeof PARSE_LIMITS;
const FILE_TOO_COMPLEX = "file_too_complex";
/** How V8 ends a process whose heap is full, where the platform reports no signal. */
const ABORT_EXIT_CODE = 134;

const MAX_CONCURRENT_PARSES = 1;
/** Each waiting request holds its whole file in memory. */
const MAX_QUEUED_PARSES = 4;
const limitParses = createLimiter(
  MAX_CONCURRENT_PARSES,
  MAX_QUEUED_PARSES,
  () => new ServerBusyError("too many run files in progress"),
);

/** What Node and the TypeScript loader need. The server's secrets stay behind. */
function childEnv(): NodeJS.ProcessEnv {
  const names = ["SystemRoot", "TEMP", "TMP", "TMPDIR"];
  return Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
}

/** `serverPid` is the process whose end the child must not outlive. */
export function startParseChild(limits: ParseLimits, serverPid = process.pid): ChildProcess {
  // From source (tsx, Vitest) the child needs its own TypeScript loader.
  const fromSource = import.meta.url.endsWith(".ts");
  const loader = fromSource
    ? ["--conditions=development", "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href]
    : [];
  const entry = new URL(fromSource ? "./parseRunChild.ts" : "./parseRunChild.js", import.meta.url);
  return fork(fileURLToPath(entry), [String(serverPid)], {
    execArgv: [`--max-old-space-size=${limits.maxOldSpaceMb}`, ...loader],
    env: childEnv(),
    serialization: "advanced",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
}

/** The TypeScript loader sends its own messages over the same channel. */
function isParseResult(message: unknown): message is ParseResult {
  return typeof message === "object" && message !== null && ("points" in message || "error" in message);
}

function runChild(job: ParseJob, limits: ParseLimits): Promise<RunPoint[]> {
  return new Promise((resolve, reject) => {
    const child = startParseChild(limits);
    let result: ParseResult | undefined;
    let timedOut = false;
    let stderrTail = "";
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, limits.timeoutMs);

    child.stderr!.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    child.on("message", (message) => {
      if (isParseResult(message)) result = message;
    });
    child.on("error", (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    // "close" and not "exit": the child's last message can arrive after it has ended.
    child.on("close", (code, signal) => {
      clearTimeout(deadline);
      if (result && "points" in result) return resolve(result.points);
      if (result) return reject(new RunParseError(result.error));
      // A signal is our deadline, V8 out of heap or the kernel's out-of-memory killer.
      if (timedOut || signal !== null || code === ABORT_EXIT_CODE) return reject(new RunParseError(FILE_TOO_COMPLEX));
      reject(new Error(`the parse process exited with code ${code}: ${stderrTail}`));
    });
    // A child that ends before it has the file reports through "close".
    child.send(job, () => {});
  });
}

export function parseRunFile(format: RunFileFormat, bytes: Buffer, limits = PARSE_LIMITS): Promise<RunPoint[]> {
  return limitParses(() => runChild({ format, bytes }, limits));
}
