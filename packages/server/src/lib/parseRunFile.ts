/**
 * Parses an uploaded GPX or FIT file in a worker thread. A small file can describe millions of
 * objects or keep a parser busy for a very long time, and the size limit cannot tell that in
 * advance. The worker has its own heap limit and a deadline, so such a file costs one request
 * instead of the server.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";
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
  /** The container has 512 MB in total (docker-compose.yml). */
  maxOldGenerationSizeMb: 256,
  timeoutMs: 30_000,
};
export const FILE_TOO_COMPLEX = "file_too_complex";

const MAX_CONCURRENT_PARSES = 1;
/** Each waiting request holds its whole file in memory. */
const MAX_QUEUED_PARSES = 4;
const limitParses = createLimiter(
  MAX_CONCURRENT_PARSES,
  MAX_QUEUED_PARSES,
  () => new ServerBusyError("too many run files in progress"),
);

function startWorker(options: WorkerOptions): Worker {
  if (!import.meta.url.endsWith(".ts")) return new Worker(new URL("./parseRunWorker.js", import.meta.url), options);
  // From source (tsx, Vitest) the worker needs its own TypeScript loader.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return new Worker(new URL("./parseRunWorker.ts", import.meta.url), {
    ...options,
    execArgv: ["--conditions=development", "--import", tsx],
  });
}

function runWorker(job: ParseJob, limits: typeof PARSE_LIMITS): Promise<RunPoint[]> {
  return new Promise((resolve, reject) => {
    const worker = startWorker({
      workerData: job,
      resourceLimits: { maxOldGenerationSizeMb: limits.maxOldGenerationSizeMb },
    });
    let settle = () => reject(new Error("the parse worker stopped without a result"));
    const deadline = setTimeout(() => {
      settle = () => reject(new RunParseError(FILE_TOO_COMPLEX));
      void worker.terminate();
    }, limits.timeoutMs);

    worker.on("message", (result: ParseResult) => {
      clearTimeout(deadline);
      settle = () => ("points" in result ? resolve(result.points) : reject(new RunParseError(result.error)));
    });
    worker.on("error", (err: NodeJS.ErrnoException) => {
      settle = () => reject(err.code === "ERR_WORKER_OUT_OF_MEMORY" ? new RunParseError(FILE_TOO_COMPLEX) : err);
    });
    // Settling only now keeps the slot until the worker's memory is free again.
    worker.on("exit", () => {
      clearTimeout(deadline);
      settle();
    });
  });
}

export function parseRunFile(format: RunFileFormat, bytes: Buffer, limits = PARSE_LIMITS): Promise<RunPoint[]> {
  return limitParses(() => runWorker({ format, bytes }, limits));
}
