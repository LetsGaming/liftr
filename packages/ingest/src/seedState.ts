/**
 * Seed orchestration for bootstrap.ts. Each step has its own completion check, so a start that
 * follows an interrupted one runs only what is missing, and one that follows an upgrade applies the
 * new catalog. Everything written here stays in the database and in `imagesDir`: the production
 * container's filesystem is read-only elsewhere.
 */
import { appMeta, exercises, runStandards, SEED_PENDING_KEY, standards, type LiftrDb } from "@liftr/db";
import { eq } from "drizzle-orm";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CatalogEntry } from "./catalogSchema.js";
import { isCatalogCurrent, isWgerPending, markCatalogPending, recordCatalogState, updateCatalog } from "./catalogUpdate.js";
import { loadCatalog, resolveCatalog, type ResolvedCatalog } from "./ingestCatalog.js";
import { ingestImages } from "./ingestImages.js";
import { ingestMuscleAssets } from "./ingestMuscleAssets.js";
import { ingestRunStandards } from "./ingestRunStandards.js";
import { ingestStandards, resolveThresholds, SEXES } from "./ingestStandards.js";

export type SeedStep = "catalog" | "standards" | "equipment" | "runStandards" | "images" | "muscles";

/** The server starts after the photo step, and the container health check does not wait long. */
const IMAGES_TIME_LIMIT_MS = 45_000;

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
  if (!catalogPending && isWgerPending(db)) pending.push("equipment");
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

/** A catalog whose slug a custom exercise holds is not installed, so it needs no photo. */
export async function withoutCustomSlugs(db: LiftrDb, entries: CatalogEntry[]): Promise<CatalogEntry[]> {
  const rows = await db.select({ slug: exercises.slug }).from(exercises).where(eq(exercises.isCustom, true));
  const custom = new Set(rows.map((r) => r.slug));
  return entries.filter((entry) => !custom.has(entry.slug));
}

/** An install that already has a catalog keeps it and still starts when the update fails: the
 *  transaction rolled back, and the next start tries again. */
async function applyCatalog(db: LiftrDb, entries: CatalogEntry[], imagesDir: string, steps: NetworkSteps) {
  const hadCatalog = (await catalogExercises(db).limit(1)).length > 0;
  try {
    const resolved = await steps.resolveCatalog(entries);
    // A new exercise has no photos yet. Before the commit, so that no failure can lose this.
    const installed = new Set((await db.select({ slug: exercises.slug }).from(exercises)).map((e) => e.slug));
    if (entries.some((e) => !installed.has(e.slug))) await rm(path.join(imagesDir, MARKERS.images), { force: true });
    updateCatalog(db, entries, resolved);
  } catch (err) {
    if (!hadCatalog) throw err;
    console.error("bootstrap: catalog update failed, keeping the old catalog until the next start.", err);
  }
}

/** Writes the catalog again only once wger answers. */
async function retryEquipment(db: LiftrDb, entries: CatalogEntry[], steps: NetworkSteps) {
  try {
    const resolved = await steps.resolveCatalog(entries);
    if (resolved.wgerIndex) updateCatalog(db, entries, resolved);
  } catch (err) {
    console.error("bootstrap: equipment update failed, will retry at the next start.", err);
  }
}

/** Every catalog entry has its equipment as a rule, and then those sources have nothing to add. */
const resolveForStart = (entries: CatalogEntry[]) =>
  resolveCatalog(entries, entries.every((e) => e.equipment) ? [] : undefined);

/** Diagnostics shows this. A failure to store it must not fail the start. */
async function recordPendingSteps(db: LiftrDb, entries: CatalogEntry[], imagesDir: string) {
  const value = (await pendingSeedSteps(db, entries, imagesDir)).join(",");
  db.insert(appMeta)
    .values({ key: SEED_PENDING_KEY, value })
    .onConflictDoUpdate({ target: appMeta.key, set: { value } })
    .run();
}

export async function runBootstrap(options: BootstrapOptions): Promise<void> {
  try {
    await seedMissingSteps(options);
  } finally {
    try {
      await recordPendingSteps(options.db, await loadCatalog(options.catalogPath), options.imagesDir);
    } catch (err) {
      console.error("bootstrap: could not record the pending seed steps.", err);
    }
  }
}

async function seedMissingSteps({ db, catalogPath, imagesDir, network }: BootstrapOptions): Promise<void> {
  const steps: NetworkSteps = {
    resolveCatalog: resolveForStart,
    ingestImages: (list, dir) => ingestImages(list, dir, { timeLimitMs: IMAGES_TIME_LIMIT_MS }),
    ingestMuscleAssets,
    ...network,
  };
  const entries = await loadCatalog(catalogPath);
  let pending = await pendingSeedSteps(db, entries, imagesDir);
  if (pending.length === 0) {
    recordCatalogState(db, entries);
    console.log("bootstrap: nothing to seed, skipping.");
    return;
  }

  if (pending.includes("catalog") || pending.includes("standards") || pending.includes("equipment")) markCatalogPending(db);
  console.log(`bootstrap: seeding ${pending.join(", ")}...`);
  if (pending.includes("catalog")) {
    await applyCatalog(db, entries, imagesDir, steps);
    // The update can add images work. It wrote the standards itself, or it left the database as it
    // was, so no catalog step runs again here.
    const done: SeedStep[] = ["catalog", "standards", "equipment"];
    pending = (await pendingSeedSteps(db, entries, imagesDir)).filter((s) => !done.includes(s));
  }
  if (pending.includes("standards")) await ingestStandards(db, await entriesLackingStandards(db, entries));
  if (pending.includes("equipment")) await retryEquipment(db, entries, steps);
  if (pending.includes("runStandards")) await ingestRunStandards(db);
  if (pending.includes("images")) {
    const wanted = await withoutCustomSlugs(db, entries);
    await runDownload("images", imagesDir, () => steps.ingestImages(wanted, imagesDir));
  }
  if (pending.includes("muscles")) await runDownload("muscles", imagesDir, () => steps.ingestMuscleAssets(imagesDir));
  recordCatalogState(db, entries);
  console.log("bootstrap: done.");
}
