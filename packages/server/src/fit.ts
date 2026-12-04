/**
 * FIT parser. Uses the official `@garmin/fitsdk` rather than hand-rolling a binary decoder:
 * FIT's definition-message/base-type/developer-field machinery is real complexity that an
 * official, actively-maintained SDK already gets right. Extracts the full per-record trackpoint
 * array, same as gpx.ts, for the same reason: replay needs every point, not just the file's own
 * summary.
 */
import { Decoder, Stream } from "@garmin/fitsdk";
import type { RunPoint } from "@liftr/shared";
import { finiteOrNull } from "./lib/finite.js";
import { addTrackPoint } from "./lib/trackPoints.js";

const SEMICIRCLE_TO_DEG = 180 / 2 ** 31;

interface FitRecordMesg {
  timestamp?: string;
  positionLat?: number;
  positionLong?: number;
  altitude?: number;
  enhancedAltitude?: number;
  heartRate?: number;
  cadence?: number;
}

export function parseFit(buffer: Buffer): RunPoint[] {
  const decoder = new Decoder(Stream.fromBuffer(buffer));
  if (!decoder.isFIT()) throw new Error("not a valid FIT file");
  if (!decoder.checkIntegrity()) throw new Error("FIT file failed CRC integrity check");

  const { messages, errors } = decoder.read();
  if (errors.length > 0) throw new Error(`FIT decode error: ${errors[0]}`);

  const records = (messages.recordMesgs ?? []) as FitRecordMesg[];
  const points: RunPoint[] = [];

  for (const r of records) {
    // Records before GPS lock (or on an indoor trainer) carry no position, the same "skip
    // incomplete points" rule gpx.ts applies to trackpoints missing lat/lon.
    const lat = finiteOrNull(r.positionLat);
    const lon = finiteOrNull(r.positionLong);
    if (lat == null || lon == null || !r.timestamp) continue;
    const t = new Date(r.timestamp).getTime();
    if (!Number.isFinite(t)) continue;

    addTrackPoint(points, {
      t,
      lat: lat * SEMICIRCLE_TO_DEG,
      lon: lon * SEMICIRCLE_TO_DEG,
      ele: finiteOrNull(r.enhancedAltitude ?? r.altitude) ?? undefined,
      hr: finiteOrNull(r.heartRate) ?? undefined,
      cadence: finiteOrNull(r.cadence) ?? undefined,
    });
  }

  if (points.length === 0) throw new Error("no GPS-tagged records found in FIT file");
  return points.sort((a, b) => a.t - b.t);
}
