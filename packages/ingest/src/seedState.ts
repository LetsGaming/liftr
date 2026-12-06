/**
 * Seed orchestration for bootstrap.ts. Each step has its own completion check, so a start that
 * follows an interrupted one runs only what is missing, and one that follows an upgrade applies the
 * new catalog. Everything written here stays in the database and in `imagesDir`: the production
 * container's filesystem is read-only elsewhere.
 */
import { exercises, runStandards, standards, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CatalogEntry } from "./catalogSchema.js";
import { isCatalogCurrent, updateCatalog } from "./catalogUpdate.js";
import { loadCatalog, resolveCatalog, type ResolvedCatalog } from "./ingestCatalog.js";
import { ingestImages } from "./ingestImages.js";
import { ingestMuscleAssets } from "./ingestMuscleAssets.js";
import { ingestRunStandards } from "./ingestRunStandards.js";
import { ingestStandards, resolveThresholds, SEXES } from "./ingestStandards.js";

export type SeedStep = "catalog" | "standards" | "runStandards" | "images" | "muscles";

const MARKERS = { images: ".seeded-images", muscles: ".seeded-muscles" } as const;

export interface NetworkSteps {
  resolveCatalog: (entries: CatalogEntry[]) => Promise<ResolvedCatalog>;
  /** Resolves to the number of transient download failures. */
  ingestImages: (entries: CatalogEntry[], imagesDir: string) => Promise<number>;
  ingestMuscleAssets: (imagesDir: string) => Promise<void>;
}

export interface BootstrapOptions {
  db: LiftrDb;
  catalogPath: string;
  imagesDir: string;
  network?: Partial<NetworkSteps>;
}

const catalogExercises = (db: LiftrDb) =>
  db.select({ slug: exercises.slug }).from(exercises).where(eq(exercises.isCustom, false));

/** Catalog entries that exist in `exercises` and miss the standards of at least one sex. Only these
 *  may be passed to ingestStandards, which replaces the rows of every entry it receives. */
async function entriesLackingStandards(db: LiftrDb, entries: CatalogEntry[]): Promise<CatalogEntry[]> {
  const existing = new Set((await catalogExercises(db)).map((e) => e.slug));
  const rows = await db
    .selectDistinct({ slug: exercises.slug, sex: standards.sex })
    .from(standards)
    .innerJoin(exercises, eq(standards.exerciseId, exercises.id));
  const seeded = new Set(rows.map((r) => `${r.slug}|${r.sex}`));
  return entries.filter(
    (entry) =>
      existing.has(entry.slug) &&
      SEXES.some((sex) => resolveThresholds(entry, sex) !== null && !seeded.has(`${entry.slug}|${sex}`)),
  );
}

export async function pendingSeedSteps(db: LiftrDb, entries: CatalogEntry[], imagesDir: string): Promise<SeedStep[]> {
  const pending: SeedStep[] = [];
  const catalogPending = !isCatalogCurrent(db, entries) || (await catalogExercises(db).limit(1)).length === 0;
  if (catalogPending) pending.push("catalog");
  if (catalogPending || (await entriesLackingStandards(db, entries)).length > 0) pending.push("standards");
  // Only an empty table: server boot resyncs outdated rows itself and recomputes cardio ranks
  // only when its own sync changed something.
  if ((await db.select().from(runStandards).limit(1)).length === 0) pending.push("runStandards");
  if (!existsSync(path.join(imagesDir, MARKERS.images))) pending.push("images");
  if (!existsSync(path.join(imagesDir, MARKERS.muscles))) pending.push("muscles");
  return pending;
}

async function writeMarker(imagesDir: string, name: string) {
  await mkdir(imagesDir, { recursive: true });
  await writeFile(path.join(imagesDir, name), "");
}

/** A failed download must not stop the server from starting; without a marker it runs again. */
async function runDownload(step: keyof typeof MARKERS, imagesDir: string, download: () => Promise<number | void>) {
  try {
    const transientFailures = await download();
    if (transientFailures) {
      console.error(`bootstrap: ${step} had ${transientFailures} transient failure(s), will retry at the next start.`);
      return;
    }
    await writeMarker(imagesDir, MARKERS[step]);
  } catch (err) {
    console.error(`bootstrap: ${step} failed, will retry at the next start.`, err);
  }
}

/** An install that already has a catalog keeps it and still starts when the update fails: the
 *  transaction rolled back, and the next start tries again. */
async function applyCatalog(db: LiftrDb, entries: CatalogEntry[], imagesDir: string, steps: NetworkSteps) {
  const hadCatalog = (await catalogExercises(db).limit(1)).length > 0;
  try {
    const { created } = updateCatalog(db, entries, await steps.resolveCatalog(entries));
    // A new exercise has no photos yet.
    if (hadCatalog && created > 0) await rm(path.join(imagesDir, MARKERS.images), { force: true });
  } catch (err) {
    if (!hadCatalog) throw err;
    console.error("bootstrap: catalog update failed, keeping the old catalog until the next start.", err);
  }
}

export async function runBootstrap({ db, catalogPath, imagesDir, network }: BootstrapOptions): Promise<void> {
  const steps: NetworkSteps = { resolveCatalog, ingestImages, ingestMuscleAssets, ...network };
  const entries = await loadCatalog(catalogPath);
  let pending = await pendingSeedSteps(db, entries, imagesDir);
  if (pending.length === 0) {
    console.log("bootstrap: nothing to seed, skipping.");
    return;
  }

  console.log(`bootstrap: seeding ${pending.join(", ")}...`);
  if (pending.includes("catalog")) {
    await applyCatalog(db, entries, imagesDir, steps);
    // The update can add images work. It wrote the standards itself, or it left the database as it
    // was, so neither step runs again here.
    pending = (await pendingSeedSteps(db, entries, imagesDir)).filter((s) => s !== "catalog" && s !== "standards");
  } else if (pending.includes("standards")) {
    await ingestStandards(db, await entriesLackingStandards(db, entries));
  }
  if (pending.includes("runStandards")) await ingestRunStandards(db);
  if (pending.includes("images")) await runDownload("images", imagesDir, () => steps.ingestImages(entries, imagesDir));
  if (pending.includes("muscles")) await runDownload("muscles", imagesDir, () => steps.ingestMuscleAssets(imagesDir));
  console.log("bootstrap: done.");
}
