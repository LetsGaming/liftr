/** Entry point of the process that parses one run file for parseRunFile.ts, which started it. */
import { writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { parseFit } from "../fit.js";
import { parseGpx } from "../gpx.js";
import type { ParseJob, ParseResult } from "./parseRunFile.js";

// Makes the Linux kernel end this process, not the server, when the container runs out of memory.
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not Linux.
}

// A parser that blocks the main thread cannot notice that the server is gone. This thread can.
new Worker(
  `const { workerData: server } = require("node:worker_threads");
  setInterval(() => {
    try {
      process.kill(server, 0);
    } catch {
      process.kill(process.pid, "SIGKILL");
    }
  }, 500);`,
  { eval: true, workerData: Number(process.argv[2]) },
).unref();

function parse({ format, bytes }: ParseJob): ParseResult {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    return { points: format === "gpx" ? parseGpx(buffer.toString("utf-8")) : parseFit(buffer) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

process.once("message", (job) => {
  process.send!(parse(job as ParseJob), undefined, {}, () => process.disconnect!());
});
