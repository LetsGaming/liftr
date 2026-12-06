/**
 * `pnpm ingest --images`. Downloads free-exercise-db (Unlicense) start/end photos
 * for every curated exercise that declares a freeExerciseDbId, and mirrors them into
 * data/images/<slug>/. This is the one ingest step that touches the network: it must never
 * run outside this CLI (the "ingest once" rule) and the server must never hotlink these
 * URLs at request time.
 *
 * Fallback path: a handful of entries have no free-exercise-db photo at all but do have a wger
 * photo (`wgerImageId`): CC-BY-SA 4.0, single frame only, mirrored to start.jpg via the same
 * "ingest once, never hotlink" rule. Checked only when freeExerciseDbId is unset, so a slug
 * never mixes frames from two different sources.
 *
 * A file that is already there is not downloaded again; delete it to fetch it anew.
 *
 * NOTE: images are saved as-downloaded (jpg/png). WebP re-encoding at two widths needs an
 * image library (e.g. sharp): deferred to keep this step dependency-light while the local
 * native-build toolchain is still being set up; swap in a resize pass later without touching
 * the rest of the pipeline.
 */
import { statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CatalogEntry } from "./catalogSchema.js";
import { fetchWithTimeout } from "./lib/fetchWithTimeout.js";

const FREE_EXERCISE_DB_RAW =
  "https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/exercises";
const WGER_API = "https://wger.de/api/v2";
const WGER_MEDIA_HOST = "wger.de";
const MAX_WGER_IMAGE_BYTES = 5 * 1024 * 1024;

/** "transient" is worth a retry later, "missing" is not. */
type FetchFailure = "missing" | "transient";

const failureFor = (status: number): FetchFailure => (status === 429 || status >= 500 ? "transient" : "missing");

const isMirrored = (file: string) => (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0;

/** A url that wger's JSON names for a photo: https, the wger host, no credentials. */
function isWgerMediaUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === WGER_MEDIA_HOST && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** `strict` is for a url that came from an answer of the network: no redirect, at most 5 MB, and a
 *  failed request counts as transient. Other network errors are thrown, not returned. The file
 *  appears under its name only when complete. */
async function downloadTo(
  url: string,
  destPath: string,
  signal?: AbortSignal,
  strict = false,
): Promise<"ok" | FetchFailure> {
  let res: Response;
  try {
    res = await fetchWithTimeout(url, strict ? { signal, redirect: "error" } : { signal });
  } catch (err) {
    if (strict && !signal?.aborted) return "transient";
    throw err;
  }
  if (!res.ok) return failureFor(res.status);
  if (strict && Number(res.headers?.get("content-length") ?? "0") > MAX_WGER_IMAGE_BYTES) return "missing";
  const buf = Buffer.from(await res.arrayBuffer());
  if (strict && buf.length > MAX_WGER_IMAGE_BYTES) return "missing";
  const part = `${destPath}.part`;
  try {
    await writeFile(part, buf);
    await rename(part, destPath);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
  return "ok";
}

/** Like downloadTo, but a file that is there counts as done and running out of time as transient. */
async function mirror(
  url: string,
  destPath: string,
  signal?: AbortSignal,
  strict = false,
): Promise<"ok" | FetchFailure> {
  if (isMirrored(destPath)) return "ok";
  try {
    return await downloadTo(url, destPath, signal, strict);
  } catch (err) {
    if (!signal?.aborted) throw err;
    return "transient";
  }
}

interface WgerImageListResponse {
  results: { image: string }[];
}

/** Looks up the main photo URL for a wger exercise id via the exerciseimage list endpoint
 *  (`?exercise=<id>` filter: confirmed against the live API, see the sourcing research doc).
 *  Reports a failure (offline, id has no image) rather than throwing: same
 *  "don't abort the whole ingest over one flaky upstream" rule the equipment resolvers follow. */
async function fetchWgerImageUrl(
  wgerImageId: number,
  signal?: AbortSignal,
): Promise<{ url: string } | { failure: FetchFailure }> {
  try {
    const res = await fetchWithTimeout(`${WGER_API}/exerciseimage/?exercise=${wgerImageId}&format=json`, { signal });
    if (!res.ok) return { failure: failureFor(res.status) };
    const data = (await res.json()) as WgerImageListResponse;
    const url = data.results[0]?.image;
    return url && isWgerMediaUrl(url) ? { url } : { failure: "missing" };
  } catch {
    return { failure: "transient" };
  }
}

/** Returns the number of transient download failures. With `timeLimitMs`, stops when the time is up
 *  and counts what is left as transient. */
export async function ingestImages(
  entries: CatalogEntry[],
  imagesDir: string,
  { timeLimitMs }: { timeLimitMs?: number } = {},
): Promise<number> {
  const signal = timeLimitMs === undefined ? undefined : AbortSignal.timeout(timeLimitMs);
  let transient = 0;
  let ok = 0;
  let wgerOk = 0;
  let skipped = 0;

  for (const entry of entries) {
    if (signal?.aborted) {
      console.warn("images: time limit reached, the rest follows at a later start");
      transient++;
      break;
    }

    if (entry.freeExerciseDbId) {
      const dir = path.join(imagesDir, entry.slug);
      await mkdir(dir, { recursive: true });

      // free-exercise-db convention: <id>/0.jpg (start), <id>/1.jpg (end): no "images/" subpath
      // (verified against the actual repo structure; an earlier version of this guessed wrong).
      const startOk = await mirror(
        `${FREE_EXERCISE_DB_RAW}/${entry.freeExerciseDbId}/0.jpg`,
        path.join(dir, "start.jpg"),
        signal,
      );
      const endOk = await mirror(
        `${FREE_EXERCISE_DB_RAW}/${entry.freeExerciseDbId}/1.jpg`,
        path.join(dir, "end.jpg"),
        signal,
      );
      transient += [startOk, endOk].filter((result) => result === "transient").length;
      if (startOk === "ok" && endOk === "ok") ok++;
      else console.warn(`  ! missing image(s) for "${entry.slug}" (freeExerciseDbId=${entry.freeExerciseDbId})`);
      continue;
    }

    if (entry.wgerImageId) {
      const dir = path.join(imagesDir, entry.slug);
      await mkdir(dir, { recursive: true });

      const dest = path.join(dir, "start.jpg");
      if (isMirrored(dest)) {
        wgerOk++;
        continue;
      }

      const lookup = await fetchWgerImageUrl(entry.wgerImageId, signal);
      const result = "url" in lookup ? await mirror(lookup.url, dest, signal, true) : lookup.failure;
      if (result === "transient") transient++;
      if (result === "ok") {
        wgerOk++;
      } else {
        console.warn(`  ! no wger image found for "${entry.slug}" (wgerImageId=${entry.wgerImageId})`);
      }
      continue;
    }

    skipped++;
  }

  console.log(
    `images: mirrored ${ok} (free-exercise-db) + ${wgerOk} (wger), skipped ${skipped} (no source id) of ${entries.length}`,
  );
  return transient;
}
