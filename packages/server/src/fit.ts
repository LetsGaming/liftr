/**
 * FIT parser. Uses `fit-file-parser` (MIT) rather than a hand-rolled binary decoder: FIT's
 * definition-message/base-type/developer-field machinery is real complexity that a maintained decoder
 * already gets right. Extracts the full per-record trackpoint array, same as gpx.ts, for the same
 * reason: replay needs every point, not just the file's own summary.
 */
import FitParser, { type ParsedFit } from "fit-file-parser";
import type { RunPoint } from "@liftr/shared";
import { finiteOrNull } from "./lib/finite.js";
import { addTrackPoint } from "./lib/trackPoints.js";

// force: false checks both CRCs (the default skips them and returns partial data). strict: true
// rejects incomplete records and trailing bytes. Position comes back in degrees.
const PARSER_OPTIONS = { force: false, strict: true, lengthUnit: "m", speedUnit: "m/s", mode: "list" } as const;

const NOT_FIT = "not a valid FIT file";
const BAD_CRC = "FIT file failed CRC integrity check";
const NOT_FIT_MESSAGES = new Set(["File to small to be a FIT file", "Incorrect header size", "Missing '.FIT' in header"]);
// A cut-off file is also reported as a failed integrity check, as the previous decoder did.
const BAD_CRC_MESSAGES = new Set([
  "Header CRC mismatch",
  "File CRC mismatch",
  "File CRC missing",
  "File data exceeds input length",
  "Unexpected bytes after FIT file",
]);

function validationError(message: string): Error {
  if (NOT_FIT_MESSAGES.has(message)) return new Error(NOT_FIT);
  if (BAD_CRC_MESSAGES.has(message)) return new Error(BAD_CRC);
  return new Error(`FIT decode error: ${message}`);
}

function decode(buffer: Buffer): ParsedFit {
  let data: ParsedFit | undefined;
  let failure: string | undefined;
  try {
    // The callback runs before parse returns.
    new FitParser(PARSER_OPTIONS).parse(buffer as Buffer<ArrayBuffer>, (error, parsed) => {
      failure = error;
      data = parsed;
    });
  } catch (err) {
    throw new Error(`FIT decode error: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (failure !== undefined) throw validationError(failure);
  if (!data) throw new Error(NOT_FIT);
  return data;
}

const HEADER_MIN_BYTES = 12;
const CRC_BYTES = 2;

/** A device can write several FIT files back to back. The parser reads one file per call and its
 *  strict mode rejects the rest, so each file is cut out by its own header first. */
function splitChainedFiles(buffer: Buffer): Buffer[] {
  const files: Buffer[] = [];
  let offset = 0;
  while (buffer.length - offset >= HEADER_MIN_BYTES) {
    const size = buffer[offset]! + buffer.readUInt32LE(offset + 4) + CRC_BYTES;
    files.push(buffer.subarray(offset, offset + size));
    offset += size;
  }
  // Too short for a header: the parser reports it.
  if (offset < buffer.length || files.length === 0) files.push(buffer.subarray(offset));
  return files;
}

export function parseFit(buffer: Buffer): RunPoint[] {
  const records = splitChainedFiles(buffer).flatMap((file) => decode(file).records ?? []);
  const points: RunPoint[] = [];

  for (const r of records) {
    // Records before GPS lock (or on an indoor trainer) carry no position, the same "skip
    // incomplete points" rule gpx.ts applies to trackpoints missing lat/lon.
    const lat = finiteOrNull(r.position_lat);
    const lon = finiteOrNull(r.position_long);
    if (lat == null || lon == null || !r.timestamp) continue;
    const t = new Date(r.timestamp).getTime();
    if (!Number.isFinite(t)) continue;

    addTrackPoint(points, {
      t,
      lat,
      lon,
      ele: finiteOrNull(r.enhanced_altitude ?? r.altitude) ?? undefined,
      hr: finiteOrNull(r.heart_rate) ?? undefined,
      cadence: finiteOrNull(r.cadence) ?? undefined,
    });
  }

  if (points.length === 0) throw new Error("no GPS-tagged records found in FIT file");
  return points.sort((a, b) => a.t - b.t);
}
