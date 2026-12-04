import { parentPort, workerData } from "node:worker_threads";
import { parseFit } from "../fit.js";
import { parseGpx } from "../gpx.js";
import type { ParseJob, ParseResult } from "./parseRunFile.js";

function parse({ format, bytes }: ParseJob): ParseResult {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    return { points: format === "gpx" ? parseGpx(buffer.toString("utf-8")) : parseFit(buffer) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

parentPort!.postMessage(parse(workerData as ParseJob));
