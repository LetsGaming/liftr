import type { LiftrDb } from "@liftr/db";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { csvRow } from "../csv.js";
import { GPX_FOOTER, gpxHeader, gpxPoints } from "../lib/gpxWriter.js";
import {
  countExportGpxRuns,
  exportBodyweightPages,
  exportCustomExercises,
  exportPlannedRoutes,
  exportPrPages,
  exportRankEventPages,
  exportRanks,
  exportRoutines,
  exportRunIdsWithPoints,
  exportRunPages,
  exportRunPointPages,
  exportRunPrPages,
  exportRunRankEventPages,
  exportRunRanks,
  exportSetPages,
  exportSettings,
  exportStreaks,
  exportWorkoutExercisePages,
  exportWorkoutPages,
} from "../repositories/exportRepository.js";
import { ZIP_MAX_ENTRIES, zipStream, type ZipStreamEntry } from "../zip.js";

/**
 * Data export: one ZIP of one user's training data, in plain formats that any tool can read
 * (JSON, GPX, CSV). It is an export, not a backup: the app cannot restore from it. The README
 * inside the ZIP describes every file.
 *
 * The ZIP is streamed. Memory use is bounded by one page of rows or one page of GPS points
 * (see `exportRepository.ts`), not by the size of the history. Limits of the plain ZIP format
 * (no ZIP64): at most 65535 files (one GPX file per run that has a track) and 4 GiB in total.
 * Passing one aborts the stream, so the download fails instead of ending in a file that looks
 * complete.
 */
export const EXPORT_FORMAT_VERSION = 1;

const README = `# Liftr export

This ZIP holds the training data of one Liftr account. It is an export, not a backup: Liftr
cannot restore from it. Every file is plain text.

formatVersion: ${EXPORT_FORMAT_VERSION} (see format.json). The version changes when a file is
renamed or a field changes its meaning. New fields can appear without a new version.

Dates and times are ISO 8601 in UTC. Distances are in meters, weights in kilograms, durations
and paces in seconds. Exercises are named by their slug, which is the same in every Liftr
installation. A row id is only meaningful inside this file.

## Files

- format.json: the format version and the time of the export.
- data/workouts.json, data/workout-exercises.json, data/sets.json: logged workouts, the
  exercises in each workout, and every set.
- data/runs.json: one row per run, walk or other cardio activity (summary values).
- runs/<date>-<run id>.gpx: the GPS track of each run that has one, with elevation, heart rate
  and cadence where recorded. Standard GPX 1.1.
- data/routines.json: routines with their exercises, set targets and training cycle.
- data/planned-routes.json: planned routes with their waypoints and full route geometry.
- data/custom-exercises.json: the exercises you created.
- data/settings.json: profile, owned equipment and gym setup.
- data/bodyweight.json: body weight entries.
- data/ranks.json, data/run-ranks.json: your current ranks as stored, with the best rank
  reached.
- data/prs.json, data/run-prs.json: personal records as stored.
- data/rank-events.json, data/run-rank-events.json: every rank-up.
- data/streaks.json: the days that count for your streak.
- workouts.csv, sets.csv, runs.csv, bodyweight.csv: the first four tables as CSV for a
  spreadsheet.

## Order

Rows come in this order:

- workouts.csv, data/workouts.json: newest first (startedAt)
- runs.csv, data/runs.json: newest first (startedAt)
- bodyweight.csv, data/bodyweight.json: newest first (date)
- sets.csv, data/sets.json: oldest first (loggedAt)
- data/streaks.json: oldest first (date)
- data/workout-exercises.json, data/prs.json, data/run-prs.json, data/rank-events.json, data/run-rank-events.json: by id (id)

The other files have no meaningful order. "By id" is a stable order, not a date order: sort by the
date field of the row when you need one.

## Consistency

The tables are read one after another while the server keeps running. A change that you save
while the export runs can show in one file and not in another, so the files can differ by one
change. Export again when you need an exact copy of one moment.

## What is not here

Your password, login sessions, invite codes, other people's data, and the exercise catalog that
every installation already has.
`;

type Json = unknown;

async function* jsonText(value: Json): AsyncGenerator<Buffer> {
  yield Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf-8");
}

async function* jsonArrayFromPages(pages: Iterable<Json[]>): AsyncGenerator<Buffer> {
  yield Buffer.from("[", "utf-8");
  let first = true;
  for (const page of pages) {
    const text = page.map((row) => JSON.stringify(row)).join(",\n");
    yield Buffer.from((first ? "\n" : ",\n") + text, "utf-8");
    first = false;
    await yieldToEventLoop();
  }
  yield Buffer.from(first ? "]\n" : "\n]\n", "utf-8");
}

async function* jsonArrayFromRows(rows: Iterable<Json>): AsyncGenerator<Buffer> {
  yield Buffer.from("[", "utf-8");
  let first = true;
  for (const row of rows) {
    yield Buffer.from((first ? "\n" : ",\n") + JSON.stringify(row), "utf-8");
    first = false;
    await yieldToEventLoop();
  }
  yield Buffer.from(first ? "]\n" : "\n]\n", "utf-8");
}

async function* csvFromPages<Row>(
  headers: string[],
  pages: Iterable<Row[]>,
  toValues: (row: Row) => (string | number | boolean | null | undefined)[],
): AsyncGenerator<Buffer> {
  yield Buffer.from(csvRow(headers), "utf-8");
  for (const page of pages) {
    yield Buffer.from(page.map((row) => csvRow(toValues(row))).join(""), "utf-8");
    await yieldToEventLoop();
  }
}

async function* gpxFor(db: LiftrDb, run: { id: string; startedAt: Date; name: string | null; activityType: string }): AsyncGenerator<Buffer> {
  yield Buffer.from(gpxHeader(run.name, run.startedAt, run.activityType), "utf-8");
  for (const page of exportRunPointPages(db, run.id)) {
    yield Buffer.from(gpxPoints(page), "utf-8");
    await yieldToEventLoop();
  }
  yield Buffer.from(GPX_FOOTER, "utf-8");
}

function iso(date: Date | null): string {
  return date ? date.toISOString() : "";
}

async function* exportEntries(db: LiftrDb, userId: string): AsyncGenerator<ZipStreamEntry> {
  yield { name: "README.md", chunks: [Buffer.from(README, "utf-8")] };
  yield {
    name: "format.json",
    chunks: jsonText({ formatVersion: EXPORT_FORMAT_VERSION, app: "liftr", exportedAt: new Date().toISOString() }),
  };

  yield {
    name: "workouts.csv",
    chunks: csvFromPages(
      ["id", "routineId", "startedAt", "endedAt", "pausedSeconds", "notes"],
      exportWorkoutPages(db, userId),
      (w) => [w.id, w.routineId, iso(w.startedAt), iso(w.endedAt), w.pausedSeconds, w.notes],
    ),
  };
  yield {
    name: "sets.csv",
    chunks: csvFromPages(
      ["id", "workoutId", "exerciseSlug", "setIndex", "weightKg", "reps", "rpe", "isWarmup", "notes", "loggedAt"],
      exportSetPages(db, userId),
      (s) => [s.id, s.workoutId, s.exerciseSlug, s.setIndex, s.weightKg, s.reps, s.rpe, s.isWarmup, s.notes, iso(s.loggedAt)],
    ),
  };
  yield {
    name: "runs.csv",
    chunks: csvFromPages(
      ["id", "source", "activityType", "name", "startedAt", "distanceM", "durationS", "avgPaceSPerKm", "avgHr", "elevationGainM"],
      exportRunPages(db, userId),
      (r) => [r.id, r.source, r.activityType, r.name, iso(r.startedAt), r.distanceM, r.durationS, r.avgPaceSPerKm, r.avgHr, r.elevationGainM],
    ),
  };
  yield {
    name: "bodyweight.csv",
    chunks: csvFromPages(["id", "date", "weightKg"], exportBodyweightPages(db, userId), (b) => [b.id, b.date, b.weightKg]),
  };

  yield { name: "data/workouts.json", chunks: jsonArrayFromPages(exportWorkoutPages(db, userId)) };
  yield { name: "data/workout-exercises.json", chunks: jsonArrayFromPages(exportWorkoutExercisePages(db, userId)) };
  yield { name: "data/sets.json", chunks: jsonArrayFromPages(exportSetPages(db, userId)) };
  yield { name: "data/runs.json", chunks: jsonArrayFromPages(exportRunPages(db, userId)) };
  yield { name: "data/bodyweight.json", chunks: jsonArrayFromPages(exportBodyweightPages(db, userId)) };
  yield { name: "data/routines.json", chunks: jsonText(exportRoutines(db, userId)) };
  yield { name: "data/planned-routes.json", chunks: jsonArrayFromRows(exportPlannedRoutes(db, userId)) };
  yield { name: "data/custom-exercises.json", chunks: jsonText(exportCustomExercises(db, userId)) };
  yield { name: "data/settings.json", chunks: jsonText(exportSettings(db, userId)) };
  yield { name: "data/ranks.json", chunks: jsonText(exportRanks(db, userId)) };
  yield { name: "data/run-ranks.json", chunks: jsonText(exportRunRanks(db, userId)) };
  yield { name: "data/prs.json", chunks: jsonArrayFromPages(exportPrPages(db, userId)) };
  yield { name: "data/run-prs.json", chunks: jsonArrayFromPages(exportRunPrPages(db, userId)) };
  yield { name: "data/rank-events.json", chunks: jsonArrayFromPages(exportRankEventPages(db, userId)) };
  yield { name: "data/run-rank-events.json", chunks: jsonArrayFromPages(exportRunRankEventPages(db, userId)) };
  yield { name: "data/streaks.json", chunks: jsonText(exportStreaks(db, userId)) };

  for (const run of exportRunIdsWithPoints(db, userId)) {
    yield { name: `runs/${run.startedAt.toISOString().slice(0, 10)}-${run.id}.gpx`, chunks: gpxFor(db, run) };
  }
}

/** The number of fixed files in the archive, before the GPX files. */
const FIXED_ENTRY_COUNT = 40;

/** True when the archive cannot hold this user's history (one GPX file per run with a track, and a
 *  plain ZIP has at most 65535 files). Checked before the first byte, so a user gets a clear
 *  error and not a download that stops half way. */
export function exportExceedsZipLimits(db: LiftrDb, userId: string): boolean {
  return countExportGpxRuns(db, userId) + FIXED_ENTRY_COUNT > ZIP_MAX_ENTRIES;
}

export function exportZipStream(db: LiftrDb, userId: string): AsyncGenerator<Buffer> {
  return zipStream(exportEntries(db, userId));
}

/** The whole archive in memory: for tests and small callers. The route streams instead. */
export async function buildExportZip(db: LiftrDb, userId: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of exportZipStream(db, userId)) chunks.push(chunk);
  return Buffer.concat(chunks);
}
